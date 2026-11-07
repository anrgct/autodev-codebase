/**
 * PlanCompiler —— 纯编译（设计 §6.4 / D12；阶段 3 扩展 Region 递归编译）
 *
 * Pure compile 不加载模型、不访问网络，完成结构、Schema、pinned、路径、契约
 * 和角色绑定校验。所有错误以 ContractViolation(phase: "compile") 抛出，
 * 在任何模型加载或外部请求之前报告。
 *
 * 编译步骤（设计 §6.4）：
 *   1. 应用 patch（结构变换，含层级路径）
 *   2. 解析节点（步骤或 Region）+ 参数 Schema 校验 + facts 声明一致性
 *   3. 相邻契约兼容性校验（D12）+ reads 可达性 + 同键重复发布（P3-D3）
 *   4. 角色 → Profile → Backend 解析（可选，需提供 profileTable/backendRegistry）
 *   5. 生成 CompiledPlan + 指纹
 *
 * Region（阶段 3）：compileRegionNode 递归编译（校验细节见 compiler/region.ts）；
 * SubPlan 递归检测用编译栈（planStack）——同一编译会话内计划引用成环 → 编译期错误。
 *
 * 动态 Descriptor 探测（远程维度等）是 prepare 阶段，不在 pure compile。
 */
import { Schema } from "effect";
import { ContractViolation } from "../../probes/schema-proto";
import { isCompatible, contractLabel, type ContractRef } from "../../contracts/contract";
import { isStreamContractId } from "../../contracts/stream";
import { isValidProjection } from "../../contracts/runfacts";
import { applyPatches } from "../patch/apply";
import type { PlanPatch } from "../patch/schema";
import type { Plan } from "../plan/plan";
import type { Sequence } from "../plan/sequence";
import { isRegionNode, type RegionNode } from "../plan/region";
import type { AnyStepDeclaration } from "../step/api";
import type { StepNode, ContractLabel } from "../step/node";
import type { StepRegistry } from "../step/registry";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";
import type { CompiledPlan, CompiledStep, CompiledUnit, CompileContext } from "./types";
import { compileRegionNode } from "./region";
import { DEFAULT_MAX_REGION_DEPTH } from "./types";

// 类型再导出（阶段 1-2 消费方从 compiler.ts 导入）
export type { CompiledPlan, CompiledStep, CompiledUnit, CompiledStepRef, CompiledRegion, CompileContext, PlanLookup } from "./types";
export { DEFAULT_MAX_REGION_DEPTH } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// 编译上下文
// ─────────────────────────────────────────────────────────────────────────────
export interface CompileOptions {
  /** 编译会话的 plan 栈（SubPlan 递归检测用；顶层调用不传） */
  readonly planStack?: ReadonlyArray<string>;
  /** 起始 Region 深度（SubPlan 递归编译时由父级传入；顶层缺省 1） */
  readonly baseDepth?: number;
  /** 初始已发布 facts 键（SubPlan imports 种子；顶层调用不传） */
  readonly initialPublished?: ReadonlyArray<string>;
}

// ─────────────────────────────────────────────────────────────────────────────
// compilePlan：主入口
// ─────────────────────────────────────────────────────────────────────────────
export function compilePlan(
  plan: Plan<any, any>,
  ctx: CompileContext,
  patches: ReadonlyArray<PlanPatch> = [],
  options: CompileOptions = {},
): CompiledPlan {
  const stack = options.planStack ?? [plan.id];
  // SubPlan 递归检测：编译栈中重复出现同一 planId → 成环
  if (stack.indexOf(plan.id) !== stack.lastIndexOf(plan.id)) {
    throw new ContractViolation({
      message: `SubPlan recursion detected: plan "${plan.id}" is already being compiled (stack: ${stack.join(" -> ")})`,
      phase: "compile",
      contractId: plan.id,
    });
  }
  // 嵌套深度（§4.4）：SubPlan 引用层计入 Region 深度（即使子计划无 Region）
  const maxDepth = ctx.maxRegionDepth ?? DEFAULT_MAX_REGION_DEPTH;
  const startDepth = options.baseDepth ?? 1;
  if (startDepth > maxDepth) {
    throw new ContractViolation({
      message: `region nesting depth ${startDepth} exceeds limit ${maxDepth} (plan "${plan.id}" via SubPlan chain)`,
      phase: "compile",
      contractId: plan.id,
    });
  }

  // 1. 应用 patch（含层级路径：multi-hop:body/query.rewrite 等）
  const patchedBody = patches.length > 0 ? applyPatches(plan.body, patches, ctx.registry) : plan.body;

  // 2. 解析节点（步骤或 Region 递归）+ facts 可达性（Region 编译时用已发布集：
  //    顶层步骤的 publishes 随扫描增长，Region 视为不发布）
  const units = compileUnitsWith(
    patchedBody,
    ctx,
    new Set(options.initialPublished ?? []),
    options.baseDepth ?? 1,
    stack,
  );
  // 2b. 编译期 clamp：步骤 params.concurrency 收敛到 runMax（P3-D7 ①：
  //     params 与 policy 都是数据，clamp 是纯函数，副作用前可诊断）
  const runMax = ctx.policy?.maxConcurrency;
  const clamps: { target: string; declared: number; effective: number }[] = [];
  const clampedUnits =
    runMax !== undefined
      ? units.map((u) => {
          if (!("decl" in u)) return u;
          const p = u.decodedParams as { concurrency?: unknown } | null;
          if (
            p !== null &&
            typeof p === "object" &&
            typeof p["concurrency"] === "number" &&
            p["concurrency"] > runMax
          ) {
            const declared = p["concurrency"];
            clamps.push({ target: u.node.id, declared, effective: runMax });
            return { ...u, decodedParams: { ...p, concurrency: runMax } };
          }
          return u;
        })
      : units;

  // 3. 顶层 facts 可达性 + 相邻契约（D12）——SubPlan 编译时 initialPublished
  //    （imports）作为种子集，子内步骤可读这些键（P3-D3）
  assertFactsReachability(clampedUnits, options.initialPublished ?? []);
  assertSequenceContracts(plan, clampedUnits);

  // 4. 角色 → Profile → Backend 解析（可选；递归含 Region 内部）
  if (ctx.profileTable && ctx.backendRegistry) {
    assertRoleBindings(clampedUnits, ctx);
  }

  // 5. fingerprint（递归结构）
  const fingerprint = computeFingerprint(plan.id, clampedUnits, patches);

  return {
    plan: { ...plan, body: patchedBody },
    compiledSteps: clampedUnits,
    patches,
    fingerprint,
    clamps: clamps.length > 0 ? clamps : undefined,
  };
}

/** 供 compileRegionNode 回调：编译子计划（带递归栈） */
function compileSubPlanFor(
  planId: string,
  patches: ReadonlyArray<PlanPatch>,
  ctx: CompileContext,
  stack: ReadonlyArray<string>,
  depth: number,
  imports: ReadonlyArray<string>,
): CompiledPlan {
  const referenced = ctx.plans!(planId);
  if (!referenced) {
    throw new ContractViolation({
      message: `subPlan references unregistered plan "${planId}"`,
      phase: "compile",
      contractId: planId,
    });
  }
  return compilePlan(referenced, ctx, patches, {
    planStack: [...stack, planId],
    baseDepth: depth,
    initialPublished: imports,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Sequence → CompiledUnit 树（Region 递归）
// ─────────────────────────────────────────────────────────────────────────────

function compileUnitsWith(
  seq: Sequence,
  ctx: CompileContext,
  outerPublished: ReadonlySet<string>,
  depth: number,
  stack: ReadonlyArray<string>,
): ReadonlyArray<CompiledUnit> {
  // 顶层序列：published 集随步骤发布增长（Region 编译时能看到先行步骤的事实）。
  // Region 内部（body/branch）传入快照集——Region 内禁 publishes，集不再增长（P3-D3）。
  const published = new Set(outerPublished);
  return seq.nodes.map((node) => {
    if (isRegionNode(node)) {
      return compileRegionNode(node, ctx, published, depth, {
        compileUnits: (s, c, pub, d) => compileUnitsWith(s, c, pub, d, stack),
        compilePlan: (id, p, c, d, im) => compileSubPlanFor(id, p, c, stack, d, im),
      });
    }
    const unit = compileStepNode(node as StepNode, ctx);
    for (const p of unit.node.publishes) published.add(p.key);
    return unit;
  });
}

function compileStepNode(node: StepNode, ctx: CompileContext): CompiledStep {
  const decl = ctx.registry.resolve(node);
  const rawParams = node.params ?? decl.params.default;
  const decodedParams = decodeParams(decl, rawParams);
  assertLabelEqual(node.input, decl.input, node.id, "input");
  assertLabelEqual(node.output, decl.output, node.id, "output");
  assertModeConsistent(node, decl);
  assertFactsConsistent(node, decl);
  return { node, decl, decodedParams };
}

// ─────────────────────────────────────────────────────────────────────────────
// 校验工具
// ─────────────────────────────────────────────────────────────────────────────

function decodeParams(decl: AnyStepDeclaration, raw: unknown): unknown {
  try {
    return Schema.decodeUnknownSync(decl.params.schema)(raw);
  } catch (e) {
    throw new ContractViolation({
      message: `params decode failed for step "${decl.kind}": ${(e as Error).message}`,
      phase: "compile",
      contractId: decl.kind,
    });
  }
}

function assertLabelEqual(
  nodeLabel: ContractLabel,
  declLabel: ContractRef,
  nodeId: string,
  side: "input" | "output",
): void {
  if (nodeLabel.contractId !== declLabel.contractId || nodeLabel.version !== declLabel.version) {
    throw new ContractViolation({
      message: `node "${nodeId}" ${side} label ${contractLabel(nodeLabel)} != declaration ${contractLabel(declLabel)}`,
      phase: "compile",
      contractId: nodeLabel.contractId,
    });
  }
}

/**
 * mode 一致性与 pipe 形状校验（阶段 2，设计 §4.3.1/D18）：
 *   - node.mode 必须与声明 mode（缺省 "step"）一致；
 *   - pipe 声明两端契约必须是流种类（`.stream` 后缀）；
 *   - step 声明两端不能是流种类（流↔单值转换经 collect/fromIterable 节点表达，
 *     它们本身是 mode="step"、一端为流契约的声明，不受此约束）。
 */
function assertModeConsistent(node: StepNode, decl: AnyStepDeclaration): void {
  const declMode = decl.mode ?? "step";
  if (node.mode !== declMode) {
    throw new ContractViolation({
      message: `node "${node.id}" mode "${node.mode}" != declaration mode "${declMode}"`,
      phase: "compile",
      contractId: node.kind,
    });
  }
  if (declMode === "pipe") {
    if (!isStreamContractId(node.input.contractId) || !isStreamContractId(node.output.contractId)) {
      throw new ContractViolation({
        message: `pipe node "${node.id}" must have stream contracts on both ends ` +
          `(input ${contractLabel(node.input)}, output ${contractLabel(node.output)})`,
        phase: "compile",
        contractId: node.kind,
      });
    }
  } else {
    // step 声明两端不能同时为流：流→流必须用 pipe（否则 Fold 会将其当作
    // 单值步骤执行，lease 退化为 per-step 作用域，违反 P2-D1）。
    // 单端为流是合法的（源头/终结/转换节点）。
    if (isStreamContractId(node.input.contractId) && isStreamContractId(node.output.contractId)) {
      throw new ContractViolation({
        message: `step node "${node.id}" has stream contracts on both ends ` +
          `(input ${contractLabel(node.input)}, output ${contractLabel(node.output)}); ` +
          `declare it as a pipe`,
        phase: "compile",
        contractId: node.kind,
      });
    }
  }
}

/**
 * facts 声明一致性：node.reads/publishes 必须与声明一致（builder/patch 均从声明投影，
 * 防手工构造节点绕过）；流式步骤禁止 publishes（流元素语义无单点输出可投影）。
 */
function assertFactsConsistent(node: StepNode, decl: AnyStepDeclaration): void {
  const declReads = decl.reads ?? [];
  const nodeReads = node.reads;
  if (
    nodeReads.length !== declReads.length ||
    !nodeReads.every((k, i) => k === declReads[i])
  ) {
    throw new ContractViolation({
      message: `node "${node.id}" reads [${nodeReads}] != declaration reads [${declReads}]`,
      phase: "compile",
      contractId: node.id,
    });
  }
  const declPublishes = decl.publishes ?? [];
  const nodePublishes = node.publishes;
  if (nodePublishes.length !== declPublishes.length) {
    throw new ContractViolation({
      message: `node "${node.id}" publishes count != declaration publishes count`,
      phase: "compile",
      contractId: node.id,
    });
  }
  if (declPublishes.length > 0 && (decl.mode ?? "step") === "pipe") {
    throw new ContractViolation({
      message: `pipe node "${node.id}" must not declare publishes (stream semantics, P3-D3)`,
      phase: "compile",
      contractId: node.id,
    });
  }
  for (const p of declPublishes) {
    if (!isValidProjection(p.projection)) {
      throw new ContractViolation({
        message: `node "${node.id}" publishes invalid projection "${p.projection}" (expect "$." or "$.a.b.0")`,
        phase: "compile",
        contractId: node.id,
      });
    }
  }
}

/**
 * reads 可达性 + 同键重复发布（P3-D3，设计 §5.5）——顶层线性扫描。
 * Region 不发布事实；Region 内部规则（禁 publishes、reads 限外层已发布）
 * 在 compileRegionNode 校验。
 */
function assertFactsReachability(
  units: ReadonlyArray<CompiledUnit>,
  initialPublished: ReadonlyArray<string> = [],
): void {
  const publishedBy = new Map<string, string>(); // key -> publisher nodeId
  for (const key of initialPublished) publishedBy.set(key, "(subPlan.imports)");
  for (const u of units) {
    if ("decl" in u) {
      for (const p of u.node.publishes) {
        const existing = publishedBy.get(p.key);
        if (existing !== undefined) {
          throw new ContractViolation({
            message: `duplicate fact publish for key "${p.key}": node "${u.node.id}" vs earlier node "${existing}"`,
            phase: "compile",
            contractId: p.key,
          });
        }
        publishedBy.set(p.key, u.node.id);
      }
      for (const key of u.node.reads) {
        if (!publishedBy.has(key)) {
          throw new ContractViolation({
            message: `node "${u.node.id}" reads unpublished fact "${key}" (no publisher before this node)`,
            phase: "compile",
            contractId: key,
          });
        }
      }
    }
  }
}

/** 相邻契约兼容性（D12）——Region 经其 input/output 标签参与链校验 */
function assertSequenceContracts(plan: Plan, units: ReadonlyArray<CompiledUnit>): void {
  const labels = units.map((u) => ({
    id: u.node.id,
    input: u.node.input as ContractRef,
    output: u.node.output as ContractRef,
  }));
  if (labels.length === 0) {
    if (!isCompatible(plan.input, plan.output)) {
      throw new ContractViolation({
        message: `empty plan: input ${contractLabel(plan.input)} incompatible with output ${contractLabel(plan.output)}`,
        phase: "compile",
      });
    }
    return;
  }
  if (!isCompatible(plan.input, labels[0].input)) {
    throw new ContractViolation({
      message: `plan input ${contractLabel(plan.input)} incompatible with first node input ${contractLabel(labels[0].input)}`,
      phase: "compile",
      contractId: labels[0].id,
    });
  }
  for (let i = 0; i < labels.length - 1; i++) {
    if (!isCompatible(labels[i].output, labels[i + 1].input)) {
      throw new ContractViolation({
        message: `node "${labels[i].id}" output ${contractLabel(labels[i].output)} incompatible with next node "${labels[i + 1].id}" input ${contractLabel(labels[i + 1].input)}`,
        phase: "compile",
        contractId: labels[i + 1].input.contractId,
      });
    }
  }
  const last = labels[labels.length - 1];
  if (!isCompatible(last.output, plan.output)) {
    throw new ContractViolation({
      message: `last node "${last.id}" output ${contractLabel(last.output)} incompatible with plan output ${contractLabel(plan.output)}`,
      phase: "compile",
      contractId: last.id,
    });
  }
}

/** 角色绑定解析（递归含 Region 内部步骤） */
function assertRoleBindings(units: ReadonlyArray<CompiledUnit>, ctx: CompileContext): void {
  const pt = ctx.profileTable!;
  const br = ctx.backendRegistry!;
  const visit = (us: ReadonlyArray<CompiledUnit>, sub?: { node: RegionNode }): void => {
    for (const u of us) {
      if ("decl" in u) {
        for (const role of u.node.requires) {
          const where = sub ? ` (region "${sub.node.id}")` : "";
          const profile = pt.tryResolve(role);
          if (!profile) {
            throw new ContractViolation({
              message: `no profile bound for role "${role}" (required by node "${u.node.id}"${where})`,
              phase: "compile",
              contractId: role,
            });
          }
          if (!br.has(profile.backend)) {
            throw new ContractViolation({
              message: `backend "${profile.backend}" not registered (role "${role}", node "${u.node.id}"${where})`,
              phase: "compile",
              contractId: profile.backend,
            });
          }
        }
      } else {
        // Region：递归其 body/branch
        if (u.body) visit(u.body, { node: u.node });
        if (u.subPlan) visit(u.subPlan.compiledSteps, { node: u.node });
        // init/expand/reduce 的角色
        for (const ref of [u.init, u.expand, u.reduce]) {
          if (ref) {
            for (const role of ref.decl.requires) {
              if (!pt.tryResolve(role)) {
                throw new ContractViolation({
                  message: `no profile bound for role "${role}" (required by ${ref.ref.kind} in region "${u.node.id}")`,
                  phase: "compile",
                  contractId: role,
                });
              }
              const profile = pt.tryResolve(role)!;
              if (!br.has(profile.backend)) {
                throw new ContractViolation({
                  message: `backend "${profile.backend}" not registered (role "${role}", region "${u.node.id}")`,
                  phase: "compile",
                  contractId: profile.backend,
                });
              }
            }
          }
        }
      }
    }
  };
  visit(units);
}

/** 指纹（递归结构签名） */
function computeFingerprint(
  planId: string,
  units: ReadonlyArray<CompiledUnit>,
  patches: ReadonlyArray<PlanPatch>,
): string {
  const sig = (us: ReadonlyArray<CompiledUnit>): string =>
    us
      .map((u) => {
        if ("decl" in u) return u.node.kind;
        const inner = u.body ? sig(u.body) : "";
        const sub = u.subPlan ? `sub(${u.subPlan.fingerprint})` : "";
        return `${u.node.type}{${inner}${sub}}`;
      })
      .join(",");
  const patchSig = patches.map((p) => p.op).join(",");
  return `${planId}|${sig(units)}|patches:${patches.length}|${patchSig}`;
}
