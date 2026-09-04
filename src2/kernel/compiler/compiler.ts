/**
 * PlanCompiler —— 纯编译（设计 §6.4 / D12）
 *
 * Pure compile 不加载模型、不访问网络，完成结构、Schema、pinned、路径、契约
 * 和角色绑定校验。所有错误以 ContractViolation(phase: "compile") 抛出，
 * 在任何模型加载或外部请求之前报告。
 *
 * 编译步骤（设计 §6.4）：
 *   1. 应用 patch（结构变换）
 *   2. 解析节点 + 参数 Schema 校验 + reads 空校验（阶段 1）
 *   3. 相邻契约兼容性校验（D12：contractId+version 精确相等 + 迁移注册表）
 *   4. 角色 → Profile → Backend 解析（可选，需提供 profileTable/backendRegistry）
 *   5. 生成 CompiledPlan + 指纹
 *
 * 动态 Descriptor 探测（远程维度等）是 prepare 阶段，不在 pure compile。
 */
import { Schema } from "effect";
import { ContractViolation } from "../../probes/schema-proto";
import { isCompatible, contractLabel, type ContractRef } from "../../contracts/contract";
import { isStreamContractId } from "../../contracts/stream";
import { applyPatches } from "../patch/apply";
import type { PlanPatch } from "../patch/schema";
import type { Plan } from "../plan/plan";
import type { AnyStepDeclaration } from "../step/api";
import type { StepNode, ContractLabel } from "../step/node";
import type { StepRegistry } from "../step/registry";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";

// ─────────────────────────────────────────────────────────────────────────────
// CompiledPlan：编译产物（Fold 的输入）
// ─────────────────────────────────────────────────────────────────────────────
export interface CompiledStep {
  readonly node: StepNode;
  readonly decl: AnyStepDeclaration;
  /** 经 Schema decode 校验后的参数（步骤 run 接收它） */
  readonly decodedParams: unknown;
}

export interface CompiledPlan {
  /** 原始 Plan（body 已应用 patch） */
  readonly plan: Plan;
  readonly compiledSteps: ReadonlyArray<CompiledStep>;
  /** 生效的 patch（来源配置层，RunReport 记录） */
  readonly patches: ReadonlyArray<PlanPatch>;
  /** 编译产物的稳定指纹（缓存键 + RunReport） */
  readonly fingerprint: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 编译上下文
// ─────────────────────────────────────────────────────────────────────────────
export interface CompileContext {
  readonly registry: StepRegistry;
  /** 可选：提供时校验角色可解析 + backend 存在 */
  readonly profileTable?: ProfileTable;
  readonly backendRegistry?: BackendRegistry;
}

// ─────────────────────────────────────────────────────────────────────────────
// compilePlan：主入口
// ─────────────────────────────────────────────────────────────────────────────
export function compilePlan(
  plan: Plan<any, any>,
  ctx: CompileContext,
  patches: ReadonlyArray<PlanPatch> = [],
): CompiledPlan {
  // 1. 应用 patch
  const patchedBody = patches.length > 0 ? applyPatches(plan.body, patches, ctx.registry) : plan.body;

  // 2. 解析节点 + 参数 Schema + reads 空
  const compiledSteps = patchedBody.nodes.map((node) => {
    const decl = ctx.registry.resolve(node);
    // 参数 Schema 校验
    const rawParams = node.params ?? decl.params.default;
    const decodedParams = decodeParams(decl, rawParams);
    // 节点标签与声明标签一致（防止 patch 创建的节点契约漂移）
    assertLabelEqual(node.input, decl.input, node.id, "input");
    assertLabelEqual(node.output, decl.output, node.id, "output");
    // 节点 mode 与声明 mode 一致 + pipe 形状校验（阶段 2，设计 §4.3.1/D18）
    assertModeConsistent(node, decl);
    // reads 为空（阶段 1，设计 §5.5/D20）
    if (node.reads.length > 0) {
      throw new ContractViolation({
        message: `node.reads must be empty in phase 1 (node: ${node.id})`,
        phase: "compile",
        contractId: node.id,
      });
    }
    return { node, decl, decodedParams };
  });

  // 3. 相邻契约兼容性（D12）
  assertSequenceContracts(plan, compiledSteps);

  // 4. 角色 → Profile → Backend 解析（可选）
  if (ctx.profileTable && ctx.backendRegistry) {
    assertRoleBindings(compiledSteps, ctx);
  }

  // 5. fingerprint
  const fingerprint = computeFingerprint(plan.id, compiledSteps, patches);

  return {
    plan: { ...plan, body: patchedBody },
    compiledSteps,
    patches,
    fingerprint,
  };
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

function assertSequenceContracts(plan: Plan, steps: ReadonlyArray<CompiledStep>): void {
  if (steps.length === 0) {
    // 空序列：Plan.input 直接作为 Plan.output（或校验 input/output 兼容）
    if (!isCompatible(plan.input, plan.output)) {
      throw new ContractViolation({
        message: `empty plan: input ${contractLabel(plan.input)} incompatible with output ${contractLabel(plan.output)}`,
        phase: "compile",
      });
    }
    return;
  }
  // Plan.input → steps[0].input
  if (!isCompatible(plan.input, steps[0].node.input)) {
    throw new ContractViolation({
      message: `plan input ${contractLabel(plan.input)} incompatible with first node input ${contractLabel(steps[0].node.input)}`,
      phase: "compile",
      contractId: steps[0].node.id,
    });
  }
  // steps[i].output → steps[i+1].input
  for (let i = 0; i < steps.length - 1; i++) {
    const out = steps[i].node.output;
    const inp = steps[i + 1].node.input;
    if (!isCompatible(out, inp)) {
      throw new ContractViolation({
        message: `node "${steps[i].node.id}" output ${contractLabel(out)} incompatible with next node "${steps[i + 1].node.id}" input ${contractLabel(inp)}`,
        phase: "compile",
        contractId: inp.contractId,
      });
    }
  }
  // steps[last].output → Plan.output
  const last = steps[steps.length - 1];
  if (!isCompatible(last.node.output, plan.output)) {
    throw new ContractViolation({
      message: `last node "${last.node.id}" output ${contractLabel(last.node.output)} incompatible with plan output ${contractLabel(plan.output)}`,
      phase: "compile",
      contractId: last.node.id,
    });
  }
}

function assertRoleBindings(steps: ReadonlyArray<CompiledStep>, ctx: CompileContext): void {
  const pt = ctx.profileTable!;
  const br = ctx.backendRegistry!;
  for (const cs of steps) {
    for (const role of cs.node.requires) {
      const profile = pt.tryResolve(role);
      if (!profile) {
        throw new ContractViolation({
          message: `no profile bound for role "${role}" (required by node "${cs.node.id}")`,
          phase: "compile",
          contractId: role,
        });
      }
      if (!br.has(profile.backend)) {
        throw new ContractViolation({
          message: `backend "${profile.backend}" not registered (role "${role}", node "${cs.node.id}")`,
          phase: "compile",
          contractId: profile.backend,
        });
      }
    }
  }
}

function computeFingerprint(
  planId: string,
  steps: ReadonlyArray<CompiledStep>,
  patches: ReadonlyArray<PlanPatch>,
): string {
  // 简单稳定指纹：planId + 节点 kind 序列 + patch 数（阶段 1 够用；阶段 3 可增强）
  const nodeKinds = steps.map((s) => s.node.kind).join(",");
  const patchSig = patches.map((p) => p.op).join(",");
  return `${planId}|${nodeKinds}|patches:${patches.length}|${patchSig}`;
}
