/**
 * Hit 与 HitSet —— 搜索同型主干的核心契约（设计 §5.2 / §5.4）
 *
 * 搜索的可配置后处理主干统一为 HitSet -> HitSet：
 *   retrieve.hybrid → HitSet
 *   hit.rerank      (HitSet → HitSet)
 *   hit.spanScore   (HitSet → HitSet)
 *   result.assemble (HitSet → 搜索输出)
 *
 * 同型主干允许安全 remove / replace / insertAfter（最小 patch，设计 §6.2）。
 */
import { Schema } from "effect";
import { Span } from "./source";
import { QuerySpec } from "./query";

/** 分数来源（RunReport distributions 按 scoreKind 分桶） */
export const ScoreKind = Schema.Literal("dense", "hybrid-rrf", "rerank", "span-score");
export type ScoreKind = Schema.Schema.Type<typeof ScoreKind>;

export const Hit = Schema.Struct({
  /** 命中位置（跨领域共同定位单位） */
  span: Span,
  /** 当前排序分数 */
  score: Schema.Number,
  /** 当前分数的来源（每经一个 HitSet→HitSet 步骤可更新） */
  scoreKind: ScoreKind,
  /** 命中的代码文本（搜索结果核心内容） */
  codeChunk: Schema.String,
  /**
   * 公开附加结果通道（设计 §5.3，旧 payload 的设计替代）。
   * 消费者：阶段 4 highlight provider 在此写入 span 级标注（必交付，§19#8）。
   */
  annotations: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
});
export type Hit = Schema.Schema.Type<typeof Hit>;

export const HitSetStats = Schema.Struct({
  /** retrieve 进入后处理主干的候选总数 */
  candidates: Schema.Number,
  /** 去重/过滤掉的命中数 */
  deduped: Schema.Number,
});
export type HitSetStats = Schema.Schema.Type<typeof HitSetStats>;

export const HitSet = Schema.Struct({
  /** 有序 Hit 集合（按 score 降序） */
  hits: Schema.Array(Hit),
  /**
   * 关联的查询（D17 stopgap：设计的 HitSet 不含 query；rerank 读 raw、assemble 读 limit。
   * RunFacts 阶段 3 落地后移除并 bump hit.set@2，设计 §5.5）
   */
  query: QuerySpec,
  /** 集合级统计（消费者：RunReport counts，Surface 成功路径投影） */
  stats: HitSetStats,
});
export type HitSet = Schema.Schema.Type<typeof HitSet>;
