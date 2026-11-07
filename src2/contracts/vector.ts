/**
 * VectorBatch —— 嵌入向量批次的统一契约（设计 §5.2）
 *
 * query.embed (QuerySpec → VectorBatch) 是搜索前置段的终点。
 * 查询侧 vectors.length === 1（单查询单向量）；保留 batch 形状为索引侧（阶段 2）预留。
 *
 * @2（P3-D5 / D17 清偿）：移除内嵌 query 字段——上游 QuerySpec 改由 RunFacts
 * 传递（query.parse 发布 query.spec@1，消费者 reads）；契约是内存形状非磁盘格式，
 * 索引数据不受影响。
 */
import { Schema } from "effect";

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
});
export type VectorBatch = Schema.Schema.Type<typeof VectorBatch>;

/** 单查询向量构造（query.embed 步骤用） */
export function makeQueryVector(
  vector: number[],
  sourceQuery: string,
  profileFingerprint: string | undefined,
): VectorBatch {
  return {
    vectors: [vector],
    sourceQuery,
    dimension: vector.length,
    profileFingerprint,
  };
}
