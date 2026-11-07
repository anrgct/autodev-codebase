/**
 * PlanPatch —— 最小 patch 语言（设计 §6.2 / D5；阶段 3 增加 setPolicy）
 *
 * 阶段 1-2 支持四种操作：
 *   remove      删除非 pinned 节点
 *   replace     用契约兼容节点替换目标
 *   insertAfter 在目标后插入契约兼容节点
 *   setParams   修改并重新校验步骤参数
 *
 * 阶段 3（P3-D4/CR-S07）：
 *   setPolicy   覆盖 Region 策略（Loop：maxIterations/终止阈值/预算；
 *               FanOut：concurrency）。目标为 Region 路径（如 "multi-hop"）；
 *               值合法性在 patch 后编译时校验（副作用前报错）。
 *
 * Patch 不支持条件表达式、变量、脚本和任意连边（设计 §6.2 末段）。
 * 场景 A（关闭重排）= remove('hit.rerank')，场景 B（替换查询预处理）= replace('query.template', ...)。
 */
import { Schema } from "effect";

export const RemovePatch = Schema.Struct({
  op: Schema.Literal("remove"),
  /** 要删除的节点 id（Plan 内路径） */
  node: Schema.String,
});
export type RemovePatch = Schema.Schema.Type<typeof RemovePatch>;

export const ReplacePatch = Schema.Struct({
  op: Schema.Literal("replace"),
  /** 要替换的节点 id */
  node: Schema.String,
  /** 替换为的 step kind（StepRegistry 中查） */
  with: Schema.String,
  /** 新节点的参数（经 Schema 校验） */
  params: Schema.optional(Schema.Unknown),
});
export type ReplacePatch = Schema.Schema.Type<typeof ReplacePatch>;

export const InsertAfterPatch = Schema.Struct({
  op: Schema.Literal("insertAfter"),
  /** 锚点节点 id（在其后插入） */
  node: Schema.String,
  /** 插入的 step kind */
  step: Schema.String,
  /** 新节点的 id（默认用 step kind） */
  id: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
});
export type InsertAfterPatch = Schema.Schema.Type<typeof InsertAfterPatch>;

export const SetParamsPatch = Schema.Struct({
  op: Schema.Literal("setParams"),
  node: Schema.String,
  params: Schema.Unknown,
});
export type SetParamsPatch = Schema.Schema.Type<typeof SetParamsPatch>;

/** Region 策略覆盖项（P3-D4/CR-S07；未指定的项保持原值） */
export const RegionPolicy = Schema.Struct({
  /** Loop：迭代硬上限（hopLimit） */
  maxIterations: Schema.optional(Schema.Number),
  /** Loop：轮间增益阈值（gainBelow） */
  gainThreshold: Schema.optional(Schema.Number),
  /** Loop：命中数阈值（enoughHits） */
  enoughHitsThreshold: Schema.optional(Schema.Number),
  /** Loop：Region 本地迭代预算 */
  budgetIterations: Schema.optional(Schema.Number),
  /** FanOut：声明并发（生效 = min(声明, runMax)，P3-D7） */
  concurrency: Schema.optional(Schema.Number),
});
export type RegionPolicy = Schema.Schema.Type<typeof RegionPolicy>;

export const SetPolicyPatch = Schema.Struct({
  op: Schema.Literal("setPolicy"),
  /** 目标 Region 路径（如 "multi-hop" / "variants"） */
  node: Schema.String,
  policy: RegionPolicy,
});
export type SetPolicyPatch = Schema.Schema.Type<typeof SetPolicyPatch>;

export const PlanPatch = Schema.Union(
  RemovePatch,
  ReplacePatch,
  InsertAfterPatch,
  SetParamsPatch,
  SetPolicyPatch,
);
export type PlanPatch = Schema.Schema.Type<typeof PlanPatch>;
