/**
 * Patch 应用 —— 把 PlanPatch 序列应用到 Sequence（设计 §6.2 / §6.4 / §6.3 稳定寻址）
 *
 * applyPatches 是纯结构变换，只做路径定位、pinned 检查和 kind 查找；契约与 facts
 * 等语义校验在 PlanCompiler pure compile 阶段做（设计 §6.4：所有错误在运行副作用之前暴露）。
 *
 * 寻址语法见 `patch/path.ts`（`<regionId>:<slot>`），可达目标：
 *   - 顶层节点：`retrieve`
 *   - Region 内节点：`multi-hop:body/query.rewrite`、`variants:branch/retrieve`
 *   - Region 单步槽位（仅 setParams）：`multi-hop:init`、`variants:expand`、`variants:reduce`
 *   - Loop 终止规则（仅 remove）：`multi-hop:terminate/gainBelow`（hopLimit 不可删，P3-D4）
 *   - Region 本身（setPolicy；可下钻 body/branch 定位嵌套 Region）：`multi-hop`、
 *     `multi-hop:body/variants`
 *   - SubPlan 透传（setParams）：`call-to-search:subplan/query.parse`——剩余路径追加进
 *     Region.patches，子计划编译时应用（§4.7）
 *
 * 层级路径逐段收窄：变异函数拿到的是**叶子 id**（或叶子的规则 kind），不是完整路径
 * （曾把完整路径当 id 传递，导致 Region 内 remove/replace/insertAfter 恒报
 * "target node not found"）。
 *
 * 已知限制：Loop body 内 remove/replace/insertAfter 需同步调整 focus 绑定，而 patch
 * 不支持改 focus（focus 是 loop 声明数据，不是节点）；因此 body 内变更会在编译期以
 * "body node has no focus binding" / "focus binding references unknown body node" 被拒。
 * FanOut branch 无此约束。
 *
 * 错误以 ContractViolation(phase: "compile") 抛出，由 Surface 归并。
 */
import { ContractViolation } from "../../probes/schema-proto";
import type { PlanNode } from "../step/node";
import { makeStepNode } from "../step/node";
import type { Sequence } from "../plan/sequence";
import {
  isFanOutRegion,
  isLoopRegion,
  isRegionNode,
  isSubPlanRegion,
  type LoopRegion,
  type RegionNode,
  type SubPlanRegion,
  type TerminationRule,
} from "../plan/region";
import type { PlanPatch, RegionPolicy } from "./schema";
import {
  innerPathAfter,
  parsePlanPath,
  REGION_SLOT_LIST,
  type PathSeg,
  type PlanPath,
  type RegionSlot,
} from "./path";
import type { StepRegistry } from "../step/registry";
import type { AnyStepDeclaration } from "../step/api";

/** 应用一组 patch，返回新 Sequence（不可变，原 Sequence 不变） */
export function applyPatches(
  seq: Sequence,
  patches: ReadonlyArray<PlanPatch>,
  registry: StepRegistry,
): Sequence {
  let nodes: ReadonlyArray<PlanNode> = seq.nodes;
  for (const patch of patches) {
    nodes = applyOne(nodes, patch, registry);
  }
  return { nodes };
}

/** 节点列表内的变异（leafId = 叶子**节点** id；层级路径已在调用方逐段收窄） */
type NodeMutator = (arr: ReadonlyArray<PlanNode>, leafId: string) => ReadonlyArray<PlanNode>;

/**
 * 终止规则变异：规则是 Region 上的数据数组而非节点，只支持 remove；
 * hopLimit 是结构保证（循环必须有上界），在 patch 层直接拒绝删除（P3-D4）。
 */
type TerminationMutator = (
  rules: ReadonlyArray<TerminationRule>,
  ruleKind: string,
  fullPath: string,
) => ReadonlyArray<TerminationRule>;

function applyOne(
  nodes: ReadonlyArray<PlanNode>,
  patch: PlanPatch,
  registry: StepRegistry,
): ReadonlyArray<PlanNode> {
  const path = parsePlanPath(patch.node);
  switch (patch.op) {
    case "remove":
      return applyNodeOp(nodes, path, (arr, id) => applyRemove(arr, id), removeTerminationRule);
    case "replace":
      return applyNodeOp(nodes, path, (arr, id) =>
        applyReplace(arr, id, patch.with, patch.params, registry),
      );
    case "insertAfter":
      return applyNodeOp(nodes, path, (arr, id) =>
        applyInsertAfter(arr, id, patch.step, patch.id, patch.params, registry),
      );
    case "setParams":
      return applySetParamsPath(nodes, path, patch.params);
    case "setPolicy":
      return applySetPolicyPath(nodes, path, patch.policy);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// remove / replace / insertAfter：目标必须是节点（terminate 槽位的尾段是规则 kind）
// ─────────────────────────────────────────────────────────────────────────────

function applyNodeOp(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  mutate: NodeMutator,
  mutateTerminate?: TerminationMutator,
): ReadonlyArray<PlanNode> {
  if (path.hops.length === 0) {
    return nodeOpTarget(nodes, path.tail, path.raw, mutate);
  }
  return descendNodeOp(nodes, path, 0, mutate, mutateTerminate);
}

function descendNodeOp(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  i: number,
  mutate: NodeMutator,
  mutateTerminate?: TerminationMutator,
): ReadonlyArray<PlanNode> {
  const hop = path.hops[i];
  const idx = locate(nodes, hop.id, path.raw, "patch");
  const region = nodes[idx];
  if (!isRegionNode(region)) {
    invalidPath(path.raw, `path descends into step node "${hop.id}" (steps have no children)`);
  }
  if (hop.slot === "terminate") {
    // 终止规则是 Region 上的数据数组：`<region>:terminate/<ruleKind>`
    if (i !== path.hops.length - 1 || path.tail.slot !== undefined) {
      invalidPath(path.raw, `terminate addressing must be "<region>:terminate/<ruleKind>"`);
    }
    if (!mutateTerminate) {
      invalidPath(path.raw, `termination rules only support remove (P3-D4)`);
    }
    return replaceNode(nodes, idx, {
      ...(region as LoopRegion),
      terminate: mutateTerminate((region as LoopRegion).terminate, path.tail.id, path.raw),
    });
  }
  const child = descendInto(region, hop.slot, path.raw);
  const inner =
    i === path.hops.length - 1
      ? nodeOpTarget(child.nodes, path.tail, path.raw, mutate)
      : descendNodeOp(child.nodes, path, i + 1, mutate, mutateTerminate);
  return replaceNode(nodes, idx, withChildSequence(region, hop.slot, { nodes: inner }));
}

/** 尾段落在某个序列里：纯 id = 节点；带槽位 = 目标不是节点（给出明确原因） */
function nodeOpTarget(
  nodes: ReadonlyArray<PlanNode>,
  tail: PathSeg,
  fullPath: string,
  mutate: NodeMutator,
): ReadonlyArray<PlanNode> {
  if (tail.slot === undefined) return mutate(nodes, tail.id);
  if (tail.slot === "terminate") {
    invalidPath(fullPath, `terminate addressing must be "<region>:terminate/<ruleKind>" (rule kind required)`);
  }
  if (tail.slot === "body" || tail.slot === "branch") {
    invalidPath(fullPath, `path ends at a sequence (target a node)`);
  }
  invalidPath(fullPath, `${tail.slot} only supports setParams`);
}

// ─────────────────────────────────────────────────────────────────────────────
// setParams：步骤节点 / Region 单步槽位（init/expand/reduce）/ SubPlan 透传
// ─────────────────────────────────────────────────────────────────────────────

function applySetParamsPath(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  params: unknown,
): ReadonlyArray<PlanNode> {
  if (path.hops.length === 0) {
    return setParamsIn(nodes, path.tail, path.raw, params);
  }
  return descendSetParams(nodes, path, 0, params);
}

/** 在同一序列内应用尾段：纯 id = 步骤节点；带槽位 = Region 的单步槽位 */
function setParamsIn(
  nodes: ReadonlyArray<PlanNode>,
  tail: PathSeg,
  fullPath: string,
  params: unknown,
): ReadonlyArray<PlanNode> {
  const idx = locate(nodes, tail.id, fullPath, "patch");
  const target = nodes[idx];
  if (tail.slot === undefined) {
    if (isRegionNode(target)) {
      invalidPath(
        fullPath,
        `setParams on region "${tail.id}" needs a slot (${REGION_SLOT_LIST}) or a node inside it`,
      );
    }
    return replaceNode(nodes, idx, { ...target, params });
  }
  if (!isRegionNode(target)) {
    invalidPath(fullPath, `path descends into step node "${tail.id}"`);
  }
  return replaceNode(nodes, idx, withSlotParams(target, tail.slot, fullPath, params));
}

function descendSetParams(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  i: number,
  params: unknown,
): ReadonlyArray<PlanNode> {
  const hop = path.hops[i];
  const idx = locate(nodes, hop.id, path.raw, "patch");
  const region = nodes[idx];
  if (!isRegionNode(region)) {
    invalidPath(path.raw, `path descends into step node "${hop.id}" (steps have no children)`);
  }
  if (hop.slot === "subplan") {
    // 透传：剩余路径作为子计划 patch 追加（§4.7；子计划编译时应用）
    const inner = innerPathAfter(path, i);
    return replaceNode(nodes, idx, {
      ...(region as SubPlanRegion),
      patches: [...((region as SubPlanRegion).patches ?? []), { op: "setParams", node: inner, params }],
    });
  }
  const child = descendInto(region, hop.slot, path.raw);
  const inner =
    i === path.hops.length - 1
      ? setParamsIn(child.nodes, path.tail, path.raw, params)
      : descendSetParams(child.nodes, path, i + 1, params);
  return replaceNode(nodes, idx, withChildSequence(region, hop.slot, { nodes: inner }));
}

/** Region 单步槽位的参数覆盖（init / expand / reduce）；其余槽位给出明确错误 */
function withSlotParams(
  region: RegionNode,
  slot: RegionSlot,
  fullPath: string,
  params: unknown,
): RegionNode {
  if (isLoopRegion(region) && slot === "init") {
    return { ...region, init: { ...region.init, params } };
  }
  if (isFanOutRegion(region) && slot === "expand") {
    return { ...region, expand: { ...region.expand, params } };
  }
  if (isFanOutRegion(region) && slot === "reduce") {
    return { ...region, reduce: { ...region.reduce, params } };
  }
  if (slot === "subplan") {
    invalidPath(fullPath, `path ends at subplan (target a node inside)`);
  }
  if (slot === "terminate") {
    invalidPath(fullPath, `termination rules only support remove (P3-D4)`);
  }
  if (slot === "body" || slot === "branch") {
    invalidPath(fullPath, `path ends at a sequence (target a node)`);
  }
  invalidPath(fullPath, `region "${region.id}" (${region.type}) has no slot "${slot}"`);
}

// ─────────────────────────────────────────────────────────────────────────────
// setPolicy：目标是 Region 本身（可经 body/branch 下钻定位嵌套 Region）
// ─────────────────────────────────────────────────────────────────────────────

function applySetPolicyPath(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  policy: RegionPolicy,
): ReadonlyArray<PlanNode> {
  if (path.tail.slot !== undefined) {
    invalidPath(path.raw, `setPolicy target must be a region id (got slot "${path.tail.slot}")`);
  }
  return setPolicyAt(nodes, path, 0, policy);
}

function setPolicyAt(
  nodes: ReadonlyArray<PlanNode>,
  path: PlanPath,
  i: number,
  policy: RegionPolicy,
): ReadonlyArray<PlanNode> {
  if (i === path.hops.length) {
    const idx = locate(nodes, path.tail.id, path.raw, "setPolicy");
    const target = nodes[idx];
    if (!isRegionNode(target)) {
      throw new ContractViolation({
        message: `setPolicy target "${path.raw}" is a step node (regions only)`,
        phase: "compile",
        contractId: path.raw,
      });
    }
    return replaceNode(nodes, idx, applyRegionPolicy(target, policy, path.raw));
  }
  const hop = path.hops[i];
  const idx = locate(nodes, hop.id, path.raw, "setPolicy");
  const region = nodes[idx];
  if (!isRegionNode(region)) {
    invalidPath(path.raw, `path descends into step node "${hop.id}" (steps have no children)`);
  }
  const child = descendInto(region, hop.slot, path.raw);
  const inner = setPolicyAt(child.nodes, path, i + 1, policy);
  return replaceNode(nodes, idx, withChildSequence(region, hop.slot, { nodes: inner }));
}

/** 策略应用到 Region 数据（未指定的项保持原值） */
export function applyRegionPolicy(region: RegionNode, policy: RegionPolicy, path: string): RegionNode {
  if (isLoopRegion(region)) {
    const terminate = region.terminate.map((rule) => {
      if (rule.kind === "hopLimit" && policy.maxIterations !== undefined) {
        return { ...rule, maxIterations: policy.maxIterations };
      }
      if (rule.kind === "gainBelow" && policy.gainThreshold !== undefined) {
        return { ...rule, threshold: policy.gainThreshold };
      }
      if (rule.kind === "enoughHits" && policy.enoughHitsThreshold !== undefined) {
        return { ...rule, threshold: policy.enoughHitsThreshold };
      }
      return rule;
    });
    const budget =
      policy.budgetIterations !== undefined
        ? { ...(region.budget ?? {}), iterations: policy.budgetIterations }
        : region.budget;
    // Loop 不接受 concurrency 字段（FanOut 专属）——误用报错
    if (policy.concurrency !== undefined) {
      throw new ContractViolation({
        message: `setPolicy "concurrency" not applicable to loop "${path}" (FanOut only)`,
        phase: "compile",
        contractId: path,
      });
    }
    return { ...region, terminate, budget };
  }
  if (isFanOutRegion(region)) {
    const fanOutOnly = ["maxIterations", "gainThreshold", "enoughHitsThreshold", "budgetIterations"] as const;
    for (const k of fanOutOnly) {
      if (policy[k] !== undefined) {
        throw new ContractViolation({
          message: `setPolicy "${k}" not applicable to fanOut "${path}" (Loop only)`,
          phase: "compile",
          contractId: path,
        });
      }
    }
    return {
      ...region,
      concurrency: policy.concurrency !== undefined ? policy.concurrency : region.concurrency,
    };
  }
  // SubPlan：透传到子计划 patch（引用计划自身的 Region 策略在子编译时生效）
  if (policy.maxIterations !== undefined || policy.concurrency !== undefined) {
    // 无法在此定位子计划内 Region——需要子计划路径；暂不支持（阶段 4 跨领域需要时扩展）
    throw new ContractViolation({
      message: `setPolicy on subPlan "${path}" requires inner path (unsupported in phase 3)`,
      phase: "compile",
      contractId: path,
    });
  }
  return region;
}

// ─────────────────────────────────────────────────────────────────────────────
// 寻址工具
// ─────────────────────────────────────────────────────────────────────────────

/** 定位节点；未命中按 op 给出对应措辞（patch / setPolicy） */
function locate(
  nodes: ReadonlyArray<PlanNode>,
  id: string,
  fullPath: string,
  kind: "patch" | "setPolicy",
): number {
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx < 0) {
    throw new ContractViolation({
      message:
        kind === "setPolicy"
          ? `setPolicy target not found: ${fullPath}`
          : `patch target node not found: ${fullPath} (no node "${id}")`,
      phase: "compile",
      contractId: fullPath,
    });
  }
  return idx;
}

function replaceNode(
  nodes: ReadonlyArray<PlanNode>,
  idx: number,
  mutated: PlanNode,
): ReadonlyArray<PlanNode> {
  return nodes.map((n, i) => (i === idx ? mutated : n));
}

/** 取出 Region 的可下钻子序列：body（loop）/ branch（fanOut）；其余槽位不是序列 */
function descendInto(region: RegionNode, slot: RegionSlot, fullPath: string): Sequence {
  if (isLoopRegion(region) && slot === "body") return region.body;
  if (isFanOutRegion(region) && slot === "branch") return region.branch;
  if (slot === "subplan") {
    invalidPath(fullPath, `subplan inner patch only supports setParams (透传经 "…:subplan/<path>" 路径)`);
  }
  if (slot === "init" || slot === "expand" || slot === "reduce") {
    const label = isLoopRegion(region) ? "loop" : isFanOutRegion(region) ? "fanOut" : "subPlan";
    invalidPath(fullPath, `${label} ${slot} only supports setParams (it is a single-step slot, not a sequence)`);
  }
  invalidPath(fullPath, `region "${region.id}" (${region.type}) has no slot "${slot}"`);
}

function withChildSequence(region: RegionNode, slot: RegionSlot, seq: Sequence): RegionNode {
  if (isLoopRegion(region) && slot === "body") return { ...region, body: seq };
  if (isFanOutRegion(region) && slot === "branch") return { ...region, branch: seq };
  throw new Error(
    `unreachable: region "${region.id}" has no child sequence for slot "${slot}" (descendInto validates)`,
  );
}

/** 抛 ContractViolation（phase: compile，副作用前）；返回 never 便于类型收窄 */
function invalidPath(raw: string, detail: string): never {
  throw new ContractViolation({
    message: `patch path "${raw}" invalid: ${detail}`,
    phase: "compile",
    contractId: raw,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 平面操作（阶段 1 语义保持）
// ─────────────────────────────────────────────────────────────────────────────

function applyRemove(nodes: ReadonlyArray<PlanNode>, id: string): ReadonlyArray<PlanNode> {
  const idx = locate(nodes, id, id, "patch");
  ensureNotPinned(nodes[idx]);
  return nodes.filter((_, i) => i !== idx);
}

function applyReplace(
  nodes: ReadonlyArray<PlanNode>,
  id: string,
  withKind: string,
  params: unknown,
  registry: StepRegistry,
): ReadonlyArray<PlanNode> {
  const idx = locate(nodes, id, id, "patch");
  ensureNotPinned(nodes[idx]);
  const decl = requireDecl(registry, withKind);
  const newNode = nodeFromDecl(decl, id, params);
  return replaceNode(nodes, idx, newNode);
}

function applyInsertAfter(
  nodes: ReadonlyArray<PlanNode>,
  anchorId: string,
  stepKind: string,
  newId: string | undefined,
  params: unknown,
  registry: StepRegistry,
): ReadonlyArray<PlanNode> {
  const idx = locate(nodes, anchorId, anchorId, "patch");
  const decl = requireDecl(registry, stepKind);
  const newNode = nodeFromDecl(decl, newId ?? stepKind, params);
  return [...nodes.slice(0, idx + 1), newNode, ...nodes.slice(idx + 1)];
}

/** 移除一条终止规则（P3-D4）；hopLimit 是结构保证——循环必须有迭代上界 */
function removeTerminationRule(
  rules: ReadonlyArray<TerminationRule>,
  kind: string,
  fullPath: string,
): ReadonlyArray<TerminationRule> {
  const idx = rules.findIndex((r) => r.kind === kind);
  if (idx < 0) {
    throw new ContractViolation({
      message: `termination rule "${kind}" not found in "${fullPath}" (declared: ${rules.map((r) => r.kind).join(", ")})`,
      phase: "compile",
      contractId: fullPath,
    });
  }
  if (rules[idx].kind === "hopLimit") {
    throw new ContractViolation({
      message: `cannot remove the mandatory hopLimit rule ("${fullPath}", P3-D4: a loop needs an iteration bound)`,
      phase: "compile",
      contractId: fullPath,
    });
  }
  return rules.filter((_, i) => i !== idx);
}

function ensureNotPinned(node: { readonly id: string; readonly pinned?: boolean }): void {
  if (node.pinned) {
    throw new ContractViolation({
      message: `cannot modify pinned node: ${node.id}`,
      phase: "compile",
      contractId: node.id,
    });
  }
}

function requireDecl(registry: StepRegistry, kind: string): AnyStepDeclaration {
  const decl = registry.get(kind);
  if (!decl) {
    throw new ContractViolation({
      message: `unknown step kind in patch: ${kind}`,
      phase: "compile",
      contractId: kind,
    });
  }
  return decl;
}

function nodeFromDecl(decl: AnyStepDeclaration, id: string, params: unknown): PlanNode {
  return makeStepNode(
    id,
    {
      kind: decl.kind,
      mode: decl.mode,
      input: { contractId: decl.input.contractId, version: decl.input.version },
      output: { contractId: decl.output.contractId, version: decl.output.version },
      requires: decl.requires,
      onFailure: decl.onFailure,
      emits: decl.emits,
      defaultPinned: decl.defaultPinned,
      reads: decl.reads,
      publishes: decl.publishes,
    },
    { params: params ?? decl.params.default },
  );
}
