/**
 * Region 编译 —— Loop / FanOut / SubPlan 的校验与编译（设计 §4.4-4.7 / P3-D2 / P3-D3 / P3-D4）
 *
 * compileRegionNode 产出 CompiledRegion：
 *   Loop：init 引用解析 + focus lens 生成与契约校验 + 终止规则/预算/project 校验
 *         + body 编译（嵌套 Region 允许，深度受限）
 *   FanOut：expand/Reduce 引用解析 + arrayOf 契约校验 + branch 相邻契约链校验
 *   SubPlan：Plan 查找 + I/O 精确相等 + 递归检测（编译栈）+ 透传 patch 递归编译
 *
 * facts 规则（P3-D3）：
 *   - Region body/branch 内禁止 publishes（Loop 多轮/FanOut 并发与
 *     "同键重复发布是编译期错误"冲突；轮间/分支间通信走 State 主值通道）；
 *   - body/branch 内步骤只允许 reads 进入 Region 前已发布的事实。
 *
 * 嵌套深度（§4.4）：Region（含 SubPlan 引用层）默认 ≤4；超限编译期报错。
 */
import { Schema } from "effect";
import { ContractViolation } from "../../probes/schema-proto";
import { contractLabel, isCompatible, type ContractRef } from "../../contracts/contract";
import { BRANCH_RESULT } from "../../contracts/branch";
import type { PlanPatch } from "../patch/schema";
import type { Sequence } from "../plan/sequence";
import type {
  FanOutRegion,
  LoopRegion,
  RegionNode,
  StepRefSpec,
  SubPlanRegion,
} from "../plan/region";
import type { AnyStepDeclaration } from "../step/api";
import type { StepNode } from "../step/node";
import type { CompiledPlan, CompiledRegion, CompiledStepRef, CompiledUnit, CompileContext } from "./types";
import { DEFAULT_MAX_REGION_DEPTH } from "./types";
import { compileFocusLenses } from "./focus";

// ─────────────────────────────────────────────────────────────────────────────
// 编译回调（compiler.ts 注入，避免运行时循环依赖）
// ─────────────────────────────────────────────────────────────────────────────

/** 编译一组 Sequence 节点为 CompiledUnit 树（含嵌套 Region 与 facts 规则） */
export type CompileUnitsFn = (
  seq: Sequence,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
) => ReadonlyArray<CompiledUnit>;

/** 编译子计划（SubPlan 用；递归栈 + 深度累计 + imports 种子集） */
export type CompilePlanFn = (
  planId: string,
  patches: ReadonlyArray<PlanPatch>,
  ctx: CompileContext,
  depth: number,
  imports: ReadonlyArray<string>,
) => CompiledPlan;

// ─────────────────────────────────────────────────────────────────────────────
// 主入口
// ─────────────────────────────────────────────────────────────────────────────

export function compileRegionNode(
  node: RegionNode,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
  fns: { compileUnits: CompileUnitsFn; compilePlan: CompilePlanFn },
): CompiledRegion {
  const maxDepth = ctx.maxRegionDepth ?? DEFAULT_MAX_REGION_DEPTH;
  if (depth > maxDepth) {
    throw new ContractViolation({
      message: `region nesting depth ${depth} exceeds limit ${maxDepth} (region "${node.id}")`,
      phase: "compile",
      contractId: node.id,
    });
  }
  switch (node.type) {
    case "loop":
      return compileLoop(node, ctx, outerPublished, depth, fns);
    case "fanOut":
      return compileFanOut(node, ctx, outerPublished, depth, fns);
    case "subPlan":
      return compileSubPlan(node, ctx, outerPublished, depth, fns);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 共享校验
// ─────────────────────────────────────────────────────────────────────────────

/** 解析 Region 内步骤引用（kind 查注册表 + 参数 Schema 校验） */
function resolveStepRef(
  ref: StepRefSpec,
  ctx: CompileContext,
  regionId: string,
  slot: string,
): CompiledStepRef {
  const decl = ctx.registry.get(ref.kind);
  if (!decl) {
    throw new ContractViolation({
      message: `unknown step kind "${ref.kind}" in ${slot} of region "${regionId}"`,
      phase: "compile",
      contractId: ref.kind,
    });
  }
  let decodedParams: unknown;
  try {
    decodedParams = Schema.decodeUnknownSync(decl.params.schema)(ref.params ?? decl.params.default);
  } catch (e) {
    throw new ContractViolation({
      message: `${slot} params decode failed for "${ref.kind}" (region "${regionId}"): ${(e as Error).message}`,
      phase: "compile",
      contractId: ref.kind,
    });
  }
  return { ref, decl, decodedParams };
}

function assertRefContract(
  ref: CompiledStepRef,
  side: "input" | "output",
  expected: ContractRef,
  regionId: string,
  slot: string,
): void {
  const actual = side === "input" ? ref.decl.input : ref.decl.output;
  if (actual.contractId !== expected.contractId || actual.version !== expected.version) {
    throw new ContractViolation({
      message: `${slot} of region "${regionId}" expects ${side} ${contractLabel(expected)} but step "${ref.ref.kind}" declares ${contractLabel(actual)} (D12 exact equality)`,
      phase: "compile",
      contractId: expected.contractId,
    });
  }
}

/**
 * body/branch 内 facts 规则（P3-D3）：
 *   reads 仅允许进入 Region 前已发布的事实；publishes 在 body/branch 内不生效
 *   （inert）——复用的步骤声明可能带 publishes（如 query.embed 发布 query.vector@1，
 *   CR-S12/D19 要求循环体复用与 search.default 同款实现），但其发布只在线性
 *   上下文有意义；Region 内轮间/分支间通信走 State 主值通道。
 *   编译器保证：body 内的 publishes 不进入顶层可达性集（外部 reads 它会报
 *   "reads unpublished"，不会运行期 undefined）。
 */
function assertRegionFactsRules(
  units: ReadonlyArray<CompiledUnit>,
  outerPublished: ReadonlySet<string>,
  regionId: string,
): void {
  for (const u of units) {
    if ("decl" in u && u.decl) {
      const node = u.node as StepNode;
      for (const key of node.reads) {
        if (!outerPublished.has(key)) {
          throw new ContractViolation({
            message: `node "${node.id}" inside region "${regionId}" reads fact "${key}" not published before the region (body/branch 只能读 Region 外已发布事实，P3-D3)`,
            phase: "compile",
            contractId: key,
          });
        }
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// LoopRegion
// ─────────────────────────────────────────────────────────────────────────────

function compileLoop(
  region: LoopRegion,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
  fns: { compileUnits: CompileUnitsFn; compilePlan: CompilePlanFn },
): CompiledRegion {
  // 1. init：I → State
  const init = resolveStepRef(region.init, ctx, region.id, "init");
  assertRefContract(init, "input", region.input, region.id, "init");
  assertRefContract(init, "output", region.state, region.id, "init");
  for (const key of init.decl.reads ?? []) {
    if (!outerPublished.has(key)) {
      throw new ContractViolation({
        message: `init of loop "${region.id}" reads fact "${key}" not published before the region`,
        phase: "compile",
        contractId: key,
      });
    }
  }

  // 2. body 编译（嵌套 Region 允许；facts 规则作用于直接子层）
  if (region.body.nodes.length === 0) {
    throw new ContractViolation({
      message: `loop "${region.id}" body must not be empty`,
      phase: "compile",
      contractId: region.id,
    });
  }
  const body = fns.compileUnits(region.body, ctx, outerPublished, depth + 1);
  assertRegionFactsRules(body, outerPublished, region.id);

  // 3. focus lens：契约精确相等 + write 冲突 + body 节点一一绑定
  //    body 单元（步骤或嵌套 Region）都以 input/output 契约参与 lens 校验
  const declsById = new Map<string, { input: ContractRef; output: ContractRef; kind: string }>();
  for (const u of body) {
    declsById.set(u.node.id, {
      input: "decl" in u ? (u.decl.input as ContractRef) : (u.node as RegionNode).input,
      output: "decl" in u ? (u.decl.output as ContractRef) : (u.node as RegionNode).output,
      kind: "decl" in u ? u.decl.kind : (u.node as RegionNode).type,
    });
  }
  const lenses = compileFocusLenses(region as LoopRegion<unknown, unknown, unknown>, declsById as never);

  // 4. 终止规则（P3-D4）：必含一个 hopLimit（maxIterations > 0），至少一条规则
  const hopLimits = region.terminate.filter((r) => r.kind === "hopLimit");
  if (region.terminate.length === 0) {
    throw new ContractViolation({
      message: `loop "${region.id}" must declare at least one termination rule (P3-D4)`,
      phase: "compile",
      contractId: region.id,
    });
  }
  if (hopLimits.length !== 1) {
    throw new ContractViolation({
      message: `loop "${region.id}" must declare exactly one hopLimit rule (got ${hopLimits.length})`,
      phase: "compile",
      contractId: region.id,
    });
  }
  if (hopLimits[0].maxIterations <= 0) {
    throw new ContractViolation({
      message: `loop "${region.id}" hopLimit.maxIterations must be > 0`,
      phase: "compile",
      contractId: region.id,
    });
  }
  // enoughHits / gainBelow 观测路径必须是已声明字段
  for (const rule of region.terminate) {
    if (rule.kind === "enoughHits" || rule.kind === "gainBelow") {
      const field = rule.path.replace(/^\$\./, "");
      if (!region.fields.some((f) => f.key === field)) {
        throw new ContractViolation({
          message: `termination rule ${rule.kind} references unknown state field "${rule.path}" (loop "${region.id}")`,
          phase: "compile",
          contractId: region.id,
        });
      }
    }
  }
  // 预算声明：正整数
  if (region.budget) {
    for (const [k, v] of Object.entries(region.budget)) {
      if (v !== undefined && (!Number.isInteger(v) || v <= 0)) {
        throw new ContractViolation({
          message: `loop "${region.id}" budget.${k} must be a positive integer (got ${v})`,
          phase: "compile",
          contractId: region.id,
        });
      }
    }
  }

  // 5. project：字段契约 === Region 输出契约（或根 → State 契约）
  const projectField = region.project.read === "$." || region.project.read === "$"
    ? null
    : region.project.read.slice(2);
  const projectContract =
    projectField === null
      ? region.state
      : region.fields.find((f) => f.key === projectField)?.contract;
  if (!projectContract) {
    throw new ContractViolation({
      message: `loop "${region.id}" project path "${region.project.read}" references unknown state field`,
      phase: "compile",
      contractId: region.id,
    });
  }
  if (
    projectContract.contractId !== region.output.contractId ||
    projectContract.version !== region.output.version
  ) {
    throw new ContractViolation({
      message: `loop "${region.id}" project field is ${contractLabel(projectContract)} but region output is ${contractLabel(region.output)} (D12)`,
      phase: "compile",
      contractId: region.id,
    });
  }

  return { node: region, init, body, lenses };
}

// ─────────────────────────────────────────────────────────────────────────────
// FanOutRegion
// ─────────────────────────────────────────────────────────────────────────────

function compileFanOut(
  region: FanOutRegion,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
  fns: { compileUnits: CompileUnitsFn; compilePlan: CompilePlanFn },
): CompiledRegion {
  // 1. expand：I → arrayOf(item)
  const expand = resolveStepRef(region.expand, ctx, region.id, "expand");
  assertRefContract(expand, "input", region.input, region.id, "expand");
  const expectedExpandOut: ContractRef = {
    contractId: `${region.item.contractId}.array`,
    version: region.item.version,
  };
  assertRefContract(expand, "output", expectedExpandOut, region.id, "expand");
  assertRefReadsPublished(expand, outerPublished, region.id, "expand");

  // 2. branch：item → branchOutput（相邻契约链）
  if (region.branch.nodes.length === 0) {
    throw new ContractViolation({
      message: `fanOut "${region.id}" branch must not be empty`,
      phase: "compile",
      contractId: region.id,
    });
  }
  const branch = fns.compileUnits(region.branch, ctx, outerPublished, depth + 1);
  assertRegionFactsRules(branch, outerPublished, region.id);
  assertAdjacentChain(branch, region.item, region.branchOutput, region.id, "branch");

  // 3. reduce：branch.result@1 → O
  const reduce = resolveStepRef(region.reduce, ctx, region.id, "reduce");
  assertRefContract(
    reduce,
    "input",
    { contractId: BRANCH_RESULT.contractId, version: BRANCH_RESULT.version },
    region.id,
    "reduce",
  );
  assertRefContract(reduce, "output", region.output, region.id, "reduce");
  assertRefReadsPublished(reduce, outerPublished, region.id, "reduce");

  // 4. concurrency：正整数（生效值 = min(声明, runMax)，P3-D7 执行期 clamp）
  if (!Number.isInteger(region.concurrency) || region.concurrency <= 0) {
    throw new ContractViolation({
      message: `fanOut "${region.id}" concurrency must be a positive integer (got ${region.concurrency})`,
      phase: "compile",
      contractId: region.id,
    });
  }

  return { node: region, expand, body: branch, reduce };
}

/** 相邻契约链校验（FanOut branch 等线性子体） */
function assertAdjacentChain(
  units: ReadonlyArray<CompiledUnit>,
  expectedIn: ContractRef,
  expectedOut: ContractRef,
  regionId: string,
  what: string,
): void {
  const labels = units.map((u) => ({ input: u.node.input, output: u.node.output }));
  if (!isCompatible(expectedIn, labels[0].input)) {
    throw new ContractViolation({
      message: `${what} of region "${regionId}" expects input ${contractLabel(expectedIn)} but first node declares ${contractLabel(labels[0].input)}`,
      phase: "compile",
      contractId: regionId,
    });
  }
  for (let i = 0; i < labels.length - 1; i++) {
    if (!isCompatible(labels[i].output, labels[i + 1].input)) {
      throw new ContractViolation({
        message: `${what} of region "${regionId}": node ${i} output ${contractLabel(labels[i].output)} incompatible with next input ${contractLabel(labels[i + 1].input)}`,
        phase: "compile",
        contractId: labels[i + 1].input.contractId,
      });
    }
  }
  const last = labels[labels.length - 1];
  if (!isCompatible(last.output, expectedOut)) {
    throw new ContractViolation({
      message: `${what} of region "${regionId}" expects output ${contractLabel(expectedOut)} but last node declares ${contractLabel(last.output)}`,
      phase: "compile",
      contractId: regionId,
    });
  }
}

function assertRefReadsPublished(
  ref: CompiledStepRef,
  outerPublished: ReadonlySet<string>,
  regionId: string,
  slot: string,
): void {
  for (const key of ref.decl.reads ?? []) {
    if (!outerPublished.has(key)) {
      throw new ContractViolation({
        message: `${slot} of region "${regionId}" reads fact "${key}" not published before the region`,
        phase: "compile",
        contractId: key,
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SubPlanRegion
// ─────────────────────────────────────────────────────────────────────────────

function compileSubPlan(
  region: SubPlanRegion,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
  fns: { compileUnits: CompileUnitsFn; compilePlan: CompilePlanFn },
): CompiledRegion {
  if (!ctx.plans) {
    throw new ContractViolation({
      message: `subPlan "${region.id}" requires ctx.plans lookup (not provided)`,
      phase: "compile",
      contractId: region.id,
    });
  }
  const referenced = ctx.plans(region.plan);
  if (!referenced) {
    throw new ContractViolation({
      message: `subPlan "${region.id}" references unregistered plan "${region.plan}"`,
      phase: "compile",
      contractId: region.plan,
    });
  }
  // I/O 精确相等（D12）
  if (
    referenced.input.contractId !== region.input.contractId ||
    referenced.input.version !== region.input.version
  ) {
    throw new ContractViolation({
      message: `subPlan "${region.id}" declares input ${contractLabel(region.input)} but plan "${region.plan}" input is ${contractLabel(referenced.input)}`,
      phase: "compile",
      contractId: region.id,
    });
  }
  if (
    referenced.output.contractId !== region.output.contractId ||
    referenced.output.version !== region.output.version
  ) {
    throw new ContractViolation({
      message: `subPlan "${region.id}" declares output ${contractLabel(region.output)} but plan "${region.plan}" output is ${contractLabel(referenced.output)}`,
      phase: "compile",
      contractId: region.id,
    });
  }
  // imports：显式传入的键必须在 Region 前已发布（P3-D3）
  for (const key of region.imports ?? []) {
    if (!outerPublished.has(key)) {
      throw new ContractViolation({
        message: `subPlan "${region.id}" imports fact "${key}" not published before the region`,
        phase: "compile",
        contractId: key,
      });
    }
  }
  // 递归编译（编译栈递归检测；透传 patches，§4.7；深度 +1 继续累计，§4.4；
  // imports 作为子计划 facts 校验的种子集——子内步骤可读这些键，P3-D3）
  const subPlan = fns.compilePlan(region.plan, region.patches ?? [], ctx, depth + 1, region.imports ?? []);
  return { node: region, subPlan };
}
