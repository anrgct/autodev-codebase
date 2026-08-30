/**
 * VectorBatch —— 嵌入向量批次的统一契约（设计 §5.2）
 *
 * query.embed (QuerySpec → VectorBatch) 是搜索前置段的终点。
 * 查询侧 vectors.length === 1（单查询单向量）；保留 batch 形状为索引侧（阶段 2）预留。
 */
import { Schema } from "effect";
import { QuerySpec } from "./query";

export const VectorBatch = Schema.Struct({
  /** 嵌入向量（查询侧长度为 1） */
  vectors: Schema.Array(Schema.Array(Schema.Number)),
  /** 产生这批向量的源文本（查询侧为 QuerySpec.text，便于 RunReport 归因） */
  sourceQuery: Schema.String,
  /** 向量维度（查询侧冗余——对账用 vector.length；消费者：阶段 2 索引写路径写 store 元数据，设计 §5.2/§12.4） */
  dimension: Schema.Number,
  /**
   * 产生该向量的 Profile 身份指纹（设计 §5.2"维度与 Profile 指纹"）。
   * 消费者：阶段 4 sidecar 复用判定（§5.3 输入指纹匹配）。
   * 注意：当前值为 backendId，不是完整 Profile 指纹——待阶段 4 改为真实身份。
   */
  profileFingerprint: Schema.optional(Schema.String),
  /**
   * 关联查询（D17 stopgap：RunFacts 阶段 3 落地前，retrieve 需要它组织检索与 HitSet.query，
   * 设计 §5.5。RunFacts 接管后移除并 bump vector.batch@2）。索引侧（阶段 2）不携带。
   */
  query: Schema.optional(QuerySpec),
});
export type VectorBatch = Schema.Schema.Type<typeof VectorBatch>;

/** 单查询向量构造（query.embed 步骤用） */
export function makeQueryVector(
  vector: number[],
  sourceQuery: string,
  profileFingerprint: string | undefined,
  query: QuerySpec,
): VectorBatch {
  return {
    vectors: [vector],
    sourceQuery,
    dimension: vector.length,
    profileFingerprint,
    query,
  };
}
