/**
 * Sequence —— 有序节点列表（设计 §4.2 / D2）
 *
 * 默认路径是线性步骤列表。相邻节点的输出契约必须与输入契约兼容（D12 精确相等）。
 * 类型安全 builder 在代码中累积真实的 I/O 泛型；序列化后的节点列表保留运行期
 * 契约标签，供 patch 后重新校验。
 *
 * 阶段 1 只有 StepNode；阶段 3 增加 RegionNode。
 */
import type { PlanNode, StepNode } from "../step/node";

export interface Sequence {
  readonly nodes: ReadonlyArray<PlanNode>;
}

export function makeSequence(nodes: ReadonlyArray<PlanNode>): Sequence {
  return { nodes };
}

/** 便利：只含 StepNode 的序列构造（阶段 1 主用） */
export function stepSequence(nodes: ReadonlyArray<StepNode>): Sequence {
  return { nodes };
}
