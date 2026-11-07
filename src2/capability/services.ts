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
// EmbedIndex：索引侧嵌入（阶段 2；大 batch、文档输入模板、late chunking 分组）
// ─────────────────────────────────────────────────────────────────────────────
export class EmbedIndexService extends Context.Tag("EmbedIndexService")<
  EmbedIndexService,
  {
    /**
     * 对一批文本生成嵌入（顺序稳定）。
     *
     * late-chunking 语义（jina）：texts 必须是同一文件的全部 chunk 文本，
     * 后端内部拼接为单次前向 + per-chunk 池化——调用方（index.embed pipe）
     * 负责按文件分组后调用（迁移自旧 scanner 的 per-file dispatch）。
     */
    readonly embedTexts: (
      texts: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, DomainError>;
    /** 对一批 chunk 应用文档输入模板后嵌入（模板语义见 embed-index.ts） */
    readonly embedChunks: (
      chunks: ReadonlyArray<import("../contracts/chunk").Chunk>,
    ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, DomainError>;
    /** 池化模式（pipe 据此选择分组策略：late-chunking 按文件，其他攒批） */
    readonly poolingMode: "late-chunking" | "last-token" | "mean" | "qr-weighted";
    /** 归因指纹（RunReport 数据血缘） */
    readonly fingerprint: string;
    /** warmup 探测到的维度（store-write 建表对账用） */
    readonly dimension: number;
    /** 建议批大小（旧 optimalBatchSize；embed pipe 的 batchSize 缺省值） */
    readonly suggestedBatchSize: number;
  }
>() {}

// ─────────────────────────────────────────────────────────────────────────────
// Generate：LLM 文本生成（阶段 3；两跳 summarize/rewrite、阶段 4 摘要复用）
// ─────────────────────────────────────────────────────────────────────────────
export interface GenerateMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface GenerateOptions {
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export class GenerateService extends Context.Tag("GenerateService")<
  GenerateService,
  {
    /** 单轮对话补全（messages → 文本）；native 出口 uninterruptible（约束 #3） */
    readonly complete: (
      messages: ReadonlyArray<GenerateMessage>,
      opts?: GenerateOptions,
    ) => Effect.Effect<string, DomainError>;
    /** 归因指纹（RunReport 数据血缘） */
    readonly fingerprint: string;
  }
>() {}

// ─────────────────────────────────────────────────────────────────────────────
// StoreWrite：向量库写路径（阶段 2；写冻结格式，P2-D2）
// ─────────────────────────────────────────────────────────────────────────────
/** 写入点（迁移自旧 PointStruct 的写路径字段子集，upsert 实际消费的字段） */
export interface StoreWritePoint {
  /** 稳定 ID（uuidv5(segmentHash, NS)，ID 方案冻结见 store-write.ts） */
  readonly id: string;
  readonly vector: ReadonlyArray<number>;
  readonly filePath: string;
  readonly codeChunk: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly segmentHash: string;
}
export class StoreWriteService extends Context.Tag("StoreWriteService")<
  StoreWriteService,
  {
    /** 批量 upsert（事务；changed 文件先删后插由调用方在文件首 chunk 时触发 deletePointsByFilePath） */
    readonly upsertPoints: (
      points: ReadonlyArray<StoreWritePoint>,
    ) => Effect.Effect<number, DomainError>;
    /** 删除一个文件的全部点（changed 重写前 / removed 事件） */
    readonly deletePointsByFilePath: (filePath: string) => Effect.Effect<void, DomainError>;
    /** 清空集合（complete 重置为 0） */
    readonly clearCollection: () => Effect.Effect<void, DomainError>;
    /** 标记索引完成（complete=1 + completed_at + 维度，设计 §12.4 Store 元数据） */
    readonly markComplete: () => Effect.Effect<void, DomainError>;
    /** 标记索引进行中（complete=0 + started_at） */
    readonly markIncomplete: () => Effect.Effect<void, DomainError>;
    /** 上次索引时各文件的指纹（增量判断；key 为 relPath，与旧 CacheManager 缓存互通） */
    readonly getFileHashes: () => Effect.Effect<Readonly<Record<string, string>>, DomainError>;
    /** upsert 成功后更新文件指纹（内存态；persist 落盘） */
    readonly updateFileHash: (relPath: string, hash: string) => Effect.Effect<void, DomainError>;
    /** removed 事件处理后删除指纹 */
    readonly deleteFileHash: (relPath: string) => Effect.Effect<void, DomainError>;
    /** 持久化指纹缓存（run 结束时由 store 终结步骤调用） */
    readonly persistFileHashes: () => Effect.Effect<void, DomainError>;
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
