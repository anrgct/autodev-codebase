/**
 * 能力服务 Context.Tag —— 步骤通过这些 tag 获取注入的能力（设计 §7.1 / D8 / D9）
 *
 * 步骤声明 requires: [EmbedQuery]，Fold 通过 ModelPool 获取 lease，把 lease.model
 * 包装成对应 Service 提供给步骤 Effect（设计 §6.5 Fold 步骤 3）。
 *
 * 每个角色对应一个 Service tag：
 *   - EmbedQueryService：查询嵌入（模型，走 ModelPool）
 *   - RerankService：重排（模型，走 ModelPool）
 *   - SpanScoreService：span 打分（模型，走 ModelPool；阶段 1 骨架）
 *   - StoreReadService：向量库读查询（无模型，进程级 sqlite 连接）
 *
 * 步骤不直接访问 ModelPool（D9），只通过 Service 接口调用能力。
 */
import { Context, Effect } from "effect";
import type { DomainError } from "../probes/schema-proto";

// ─────────────────────────────────────────────────────────────────────────────
// EmbedQuery：查询嵌入
// ─────────────────────────────────────────────────────────────────────────────
export class EmbedQueryService extends Context.Tag("EmbedQueryService")<
  EmbedQueryService,
  {
    /** 返回查询文本的嵌入向量 */
    readonly embed: (text: string) => Effect.Effect<number[], DomainError>;
    /**
     * 归因指纹：写入 VectorBatch.profileFingerprint，用于 RunReport 数据血缘溯源。
     * 不参与缓存——实例共享判据见 BackendFactory.instanceKey（2026-08-29 职责分离）。
     */
    readonly fingerprint: string;
  }
>() {}

// ─────────────────────────────────────────────────────────────────────────────
// Rerank：重排
// ─────────────────────────────────────────────────────────────────────────────
export interface RerankCandidate {
  readonly id: string;
  readonly content: string;
  readonly score?: number;
}
export interface RerankResult {
  readonly id: string;
  readonly score: number;
}
export class RerankService extends Context.Tag("RerankService")<
  RerankService,
  {
    /** 对候选按相关性重排，返回带新分数的结果（按 score 降序） */
    readonly rerank: (
      query: string,
      candidates: ReadonlyArray<RerankCandidate>,
    ) => Effect.Effect<ReadonlyArray<RerankResult>, DomainError>;
  }
>() {}

// ─────────────────────────────────────────────────────────────────────────────
// SpanScore：span 打分（阶段 1 骨架，阶段 4 迁移 highlight provider）
// ─────────────────────────────────────────────────────────────────────────────
export class SpanScoreService extends Context.Tag("SpanScoreService")<
  SpanScoreService,
  {
    /** 对 HitSet 内每个 hit 计算 span 级标注（高亮），写回 annotations */
    readonly scoreSpans: <T extends { readonly codeChunk: string; readonly annotations?: Record<string, unknown> }>(
      query: string,
      hits: ReadonlyArray<T>,
    ) => Effect.Effect<ReadonlyArray<T>, DomainError>;
  }
>() {}

// ─────────────────────────────────────────────────────────────────────────────
// StoreRead：向量库读查询（无模型角色，进程级 sqlite 连接）
// ─────────────────────────────────────────────────────────────────────────────
export interface StoreSearchOptions {
  readonly pathFilters?: ReadonlyArray<string>;
  readonly minScore?: number;
  readonly limit?: number;
  /** 原始查询文本（BM25 sparse 编码用） */
  readonly rawQuery?: string;
  readonly denseWeight?: number;
  readonly sparseWeight?: number;
  readonly hybridEnabled?: boolean;
}
export interface StoreSearchHit {
  readonly id: string;
  readonly score: number;
  readonly filePath: string;
  readonly codeChunk: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly segmentHash?: string;
}
export class StoreReadService extends Context.Tag("StoreReadService")<
  StoreReadService,
  {
    /** 向量检索（dense 或 hybrid RRF），返回原始命中（未映射为 Hit） */
    readonly search: (
      vector: ReadonlyArray<number>,
      opts: StoreSearchOptions,
    ) => Effect.Effect<ReadonlyArray<StoreSearchHit>, DomainError>;
  }
>() {}
