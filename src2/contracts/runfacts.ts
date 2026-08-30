/**
 * RunFacts —— 跨步骤只读事实表占位（设计 §5.5 / D17 / D20）
 *
 * Sequence 是单值左折叠，但后段步骤常需要前段的产物：
 *   - result.assemble 需要原始 QuerySpec
 *   - hit.spanScore 需要查询向量
 *
 * RunFacts 与主值分离，避免为传递上游产物而膨胀 HitSet。
 *
 * 阶段 1 空实现（设计 §5.5）：
 *   - facts 入参存在但恒为 EMPTY_FACTS
 *   - StepNode.reads 字段存在但必须为空数组
 *   - PlanCompiler 校验 reads 为空
 *
 * 发布与读取语义随 Region 在阶段 3 落地。提前占位是为了避免后续为跨步骤
 * 上下文改动所有已迁移步骤的签名（D20）。
 */

/** 阶段 1 事实表恒为空；阶段 3 扩展为带 Schema 的命名事实表 */
export type RunFacts = Readonly<Record<string, never>>;

/** 阶段 1 唯一的 facts 值（Fold 注入给每个 step） */
export const EMPTY_FACTS: RunFacts = {};
