/**
 * QuerySpec —— 搜索查询的统一契约（设计 §5.2 / §5.4）
 *
 * search.default 的前置段是 QuerySpec -> QuerySpec 同型变换：
 *   query.parse   (Surface 输入 → QuerySpec，text 初始 = raw)
 *   query.template (QuerySpec → QuerySpec，给 text 加 provider 前缀)
 *   query.embed   (QuerySpec → VectorBatch，同型段结束)
 *
 * 阶段 1 不含变体/hop 字段（留给阶段 3 LoopRegion / FanOutRegion）。
 */
import { Schema } from "effect";

export const QuerySpec = Schema.Struct({
  /** 用户原始输入（BM25 sparse 编码用它，见 sqlite-store _sparseCandidates） */
  raw: Schema.String,
  /** 经 template 处理后用于 embed 的查询文本（初始 = raw，query.template 填充前缀） */
  text: Schema.String,
  /** 路径过滤（glob 模式，支持 include 与 !exclude） */
  pathFilters: Schema.optional(Schema.Array(Schema.String)),
  /** 结果上限 */
  limit: Schema.optional(Schema.Number),
  /** 最小相似度阈值 */
  minScore: Schema.optional(Schema.Number),
});
export type QuerySpec = Schema.Schema.Type<typeof QuerySpec>;

/** Surface 输入 → 初始 QuerySpec（text = raw，由 query.template 后续填充） */
export function makeQuerySpec(input: {
  raw: string;
  pathFilters?: string[];
  limit?: number;
  minScore?: number;
}): QuerySpec {
  return {
    raw: input.raw,
    text: input.raw,
    pathFilters: input.pathFilters,
    limit: input.limit,
    minScore: input.minScore,
  };
}
