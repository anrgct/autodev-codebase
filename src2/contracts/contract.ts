/**
 * Contract 标签 —— Plan/Step 输入输出的契约标识（设计 §5.1 / D12）
 *
 * 每个跨步骤值同时具备：
 *   - TypeScript 静态类型（builder 用）
 *   - Effect Schema（配置/patch/运行期校验用）
 *   - 稳定的 contractId + version（PlanCompiler 比较用）
 *
 * D12（永久决策）：兼容性判定 = contractId + version 精确相等 + 显式声明的相邻版本迁移，
 * 不做结构化子类型推断。连接判定 = 等值比较 + 迁移注册表查找。
 *
 * 校验范围（重要）：PlanCompiler 只比较契约标签，**不在运行时校验数据形状**——
 * 步骤间传递的值不经 Schema decode（性能考虑）。Schema 用于参数校验（compilePlan
 * 的 decodeParams）与序列化边界。步骤实现负责保证产出值符合自己的输出契约。
 */
import type * as Schema from "effect/Schema";

// ─────────────────────────────────────────────────────────────────────────────
// ContractDef：一个契约的完整定义（id + version + schema）
// ─────────────────────────────────────────────────────────────────────────────

export interface ContractDef<T> {
  readonly contractId: string;
  readonly version: number;
  readonly schema: Schema.Schema<T>;
}

/** 契约标签的字符串形式（`contractId@version`），用于诊断与 RunReport */
export function contractLabel(def: { contractId: string; version: number }): string {
  return `${def.contractId}@${def.version}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 迁移注册表（D12：显式声明的相邻版本迁移）
//
// 阶段 1 只有一个版本，注册表为空。结构预留：后续新增版本时注册迁移函数。
// ─────────────────────────────────────────────────────────────────────────────

type MigrationKey = string; // `${fromLabel}->${toLabel}`
const migrations = new Map<MigrationKey, (input: unknown) => unknown>();

export function registerMigration(
  from: ContractDef<unknown>,
  to: ContractDef<unknown>,
  fn: (input: unknown) => unknown,
): void {
  migrations.set(`${contractLabel(from)}->${contractLabel(to)}`, fn);
}

/** 契约标签的最小形状（ContractDef 与 ContractLabel 都满足） */
export interface ContractRef {
  readonly contractId: string;
  readonly version: number;
}

/**
 * 相邻契约兼容性检查（D12）。
 * true = 输出可直接喂给输入（精确相等）或存在显式迁移。
 */
export function isCompatible(out: ContractRef, inp: ContractRef): boolean {
  if (out.contractId === inp.contractId && out.version === inp.version) return true;
  return migrations.has(`${contractLabel(out)}->${contractLabel(inp)}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 1 契约实例
//
// search.default 的契约链：
//   search.input@1 → query.spec@1 → query.spec@1 → vector.batch@1 → hit.set@1 → ... → hit.set@1
//   (parse)          (template)      (embed)        (retrieve)       (rerank)        (assemble)
// ─────────────────────────────────────────────────────────────────────────────

import { Schema as S } from "effect";
import { QuerySpec } from "./query";
import { VectorBatch } from "./vector";
import { HitSet } from "./hit";
import { FileEvent } from "./fileevent";
import { ChunkBatch, EmbeddedChunkBatch } from "./chunk";
import { STREAM_SUFFIX, type StreamOf } from "./stream";

/** Surface 搜索输入（Plan 的 input 契约） */
export const SearchInput = S.Struct({
  query: S.String,
  pathFilters: S.optional(S.Array(S.String)),
  limit: S.optional(S.Number),
  minScore: S.optional(S.Number),
});
export type SearchInput = S.Schema.Type<typeof SearchInput>;

export const SEARCH_INPUT: ContractDef<SearchInput> = {
  contractId: "search.input",
  version: 1,
  schema: SearchInput,
};

export const QUERY_SPEC: ContractDef<QuerySpec> = {
  contractId: "query.spec",
  version: 1,
  schema: QuerySpec,
};

export const VECTOR_BATCH: ContractDef<VectorBatch> = {
  contractId: "vector.batch",
  version: 2, // @2：移除内嵌 query（P3-D5，D17 清偿，RunFacts 接管）
  schema: VectorBatch,
};

export const HIT_SET: ContractDef<HitSet> = {
  contractId: "hit.set",
  version: 2, // @2：移除内嵌 query（P3-D5，D17 清偿，RunFacts 接管）
  schema: HitSet,
};

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 2 契约实例（索引与监听领域，设计 §12.4 / D18）
//
// index.build / index.watch 的契约链（P2-D3：文件批为流元素）：
//   index.input → fileevent.stream → fileevent.stream → chunk.batch.stream
//   (enumerate)     (prune)             (parse 每文件一批)   (embed)
//     → embedded.chunk.batch.stream → index.summary → index.summary
//     (store 终结)                       (markComplete)
//
// streamOf(inner) 生成流契约：contractId 加 `.stream` 后缀，与元素契约
// 精确不相等（D12），单值与流之间必须经 collect / fromIterable 显式转换。
// ─────────────────────────────────────────────────────────────────────────────

/** 索引 Surface 输入（workspace + 运行参数） */
export const IndexInput = S.Struct({
  workspacePath: S.String,
  /** 工作区标识（进 SourceRef.workspaceId） */
  workspaceId: S.optional(S.String),
  /** 强制全量重建（忽略指纹缓存） */
  force: S.optional(S.Boolean),
});
export type IndexInput = S.Schema.Type<typeof IndexInput>;

export const INDEX_INPUT: ContractDef<IndexInput> = {
  contractId: "index.input",
  version: 1,
  schema: IndexInput,
};

/** 索引运行摘要（store 终结输出，markComplete 透传） */
export const IndexSummary = S.Struct({
  filesIndexed: S.Number,
  filesSkipped: S.Number,
  filesRemoved: S.Number,
  chunksUpserted: S.Number,
});
export type IndexSummary = S.Schema.Type<typeof IndexSummary>;

export const INDEX_SUMMARY: ContractDef<IndexSummary> = {
  contractId: "index.summary",
  version: 1,
  schema: IndexSummary,
};

export const FILE_EVENT: ContractDef<FileEvent> = {
  contractId: "fileevent",
  version: 1,
  schema: FileEvent,
};

export const CHUNK_BATCH: ContractDef<ChunkBatch> = {
  contractId: "chunk.batch",
  version: 1,
  schema: ChunkBatch,
};

export const EMBEDDED_CHUNK_BATCH: ContractDef<EmbeddedChunkBatch> = {
  contractId: "embedded.chunk.batch",
  version: 1,
  schema: EmbeddedChunkBatch,
};

/** 从元素契约构造流契约（Stream<T> 是独立契约种类，设计 §5.2 / D18） */
export function streamOf<T>(inner: ContractDef<T>): ContractDef<StreamOf<T>> {
  return {
    contractId: `${inner.contractId}${STREAM_SUFFIX}`,
    version: inner.version,
    // 运行时不逐元素 decode（性能）；schema 仅为满足 ContractDef 形状，承载元素 schema 引用
    schema: inner.schema as unknown as S.Schema<StreamOf<T>>,
  };
}

/**
 * 从元素契约构造数组契约（阶段 3，FanOut expand 输出用）：
 * contractId 加 `.array` 后缀，版本随元素。D12 精确相等——expand 输出必须
 * 声明为 arrayOf(item)，branch 首节点输入声明为 item 本体。
 */
export function arrayOf<T>(inner: ContractDef<T>): ContractDef<ReadonlyArray<T>> {
  return {
    contractId: `${inner.contractId}.array`,
    version: inner.version,
    schema: S.Array(inner.schema),
  };
}

export const FILE_EVENT_STREAM: ContractDef<StreamOf<FileEvent>> = streamOf(FILE_EVENT);
export const CHUNK_BATCH_STREAM: ContractDef<StreamOf<ChunkBatch>> = streamOf(CHUNK_BATCH);
export const EMBEDDED_CHUNK_BATCH_STREAM: ContractDef<StreamOf<EmbeddedChunkBatch>> = streamOf(EMBEDDED_CHUNK_BATCH);
