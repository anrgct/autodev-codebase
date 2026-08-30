/**
 * PlanPatch —— 最小 patch 语言（设计 §6.2 / D5）
 *
 * 第一阶段支持四种操作：
 *   remove      删除非 pinned 节点
 *   replace     用契约兼容节点替换目标
 *   insertAfter 在目标后插入契约兼容节点
 *   setParams   修改并重新校验步骤参数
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

export const PlanPatch = Schema.Union(
  RemovePatch,
  ReplacePatch,
  InsertAfterPatch,
  SetParamsPatch,
);
export type PlanPatch = Schema.Schema.Type<typeof PlanPatch>;
