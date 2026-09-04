/**
 * index 域共享尾部步骤：parse / embed / store / markComplete（设计 §12.4）
 *
 * 迁移源与对应关系：
 *   - parse：CodeParser.parseFile（tree-sitter 40+ 语言 + markdown + 切分。
 *     切分逻辑内含在 parser 中，不拆 parse/chunk 两步——拆开需重写 1058 行
 *     成熟解析逻辑，无对应收益；chunkSource 字段已承载切分来源归因）
 *   - embed：scanner/file-watcher 的批量嵌入调度（EmbedIndex 角色注入）
 *   - store：BatchProcessor 的 upsert/delete/缓存更新（StoreWrite 角色）
 *   - markComplete：vectorStore.markIndexingComplete（Store 元数据）
 *
 * Point ID 方案冻结（P2-D2）：uuidv5(segmentHash, QDRANT_CODE_BLOCK_NAMESPACE)，
 * 与旧 scanner 一致（旧 file-watcher 的 `${absPath}:${start_line}` 方案是历史
 * 分歧，交替写兼容以 scanner 方案为准）。
 *
 * 流形态（P2 局部决策，见 contracts/chunk.ts ChunkBatch 注释）：
 *   parse  输出 Stream<ChunkBatch>         —— 每文件一个元素（文件边界原子）
 *   embed  输出 Stream<EmbeddedChunkBatch> —— 每文件一次嵌入调用
 *   store  逐文件消费                       —— 无相邻分组（无限流安全）
 */
import { Effect, Schema, Stream } from "effect";
import { v5 as uuidv5 } from "uuid";
import * as path from "node:path";
import type { StepDeclaration, PipeDeclaration } from "../../kernel/step/api";
import {
  FILE_EVENT_STREAM,
  CHUNK_BATCH_STREAM,
  EMBEDDED_CHUNK_BATCH_STREAM,
  INDEX_SUMMARY,
  type IndexSummary,
} from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";
import type { FileEvent } from "../../contracts/fileevent";
import type { Chunk, ChunkBatch, EmbeddedChunkBatch } from "../../contracts/chunk";
import { Roles } from "../../capability/roles";
import { EmbedIndexService, StoreWriteService, type StoreWritePoint } from "../../capability/services";
import { Transient, type DomainError } from "../../probes/schema-proto";
import { codeParser } from "../../../src/code-index/processors/parser";
import type { CodeBlock } from "../../../src/code-index/interfaces";

// 迁移源常量
const QDRANT_CODE_BLOCK_NAMESPACE = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const PARSING_CONCURRENCY = 10;

function tryPromise<T>(p: Promise<T>, what: string): Effect.Effect<T, DomainError> {
  return Effect.tryPromise({
    try: () => p,
    catch: (e) => new Transient({ message: `${what} failed: ${String((e as Error)?.message ?? e)}` }),
  });
}

/** CodeBlock（旧契约）→ Chunk（新契约）字段映射 */
function blockToChunk(b: CodeBlock, rootPath: string): Chunk {
  // 旧 file_path 是绝对路径；新契约用相对路径（正斜杠）
  const relPath = path.relative(rootPath, b.file_path).replace(/\\/g, "/");
  return {
    span: {
      source: { workspaceId: rootPath, relPath },
      startLine: b.start_line,
      endLine: b.end_line,
    },
    type: b.type,
    language: b.file_path.split(".").pop()?.toLowerCase() ?? "",
    chunkSource: b.chunkSource,
    segmentHash: b.segmentHash,
    fileHash: b.fileHash,
    ...(b.identifier !== undefined && b.identifier !== null ? { identifier: b.identifier } : {}),
    ...(b.parentChain !== undefined
      ? {
          parentChain: b.parentChain.map((p) => ({
            type: p.type,
            ...(p.identifier != null ? { identifier: p.identifier } : {}),
          })),
        }
      : {}),
    ...(b.hierarchyDisplay !== undefined && b.hierarchyDisplay !== null
      ? { hierarchyDisplay: b.hierarchyDisplay }
      : {}),
    content: b.content,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// index.parse：FileEvent → ChunkBatch（1 文件 1 元素，含切分；迁移自 CodeParser）
// ─────────────────────────────────────────────────────────────────────────────

export const ParseParams = Schema.Struct({
  /** 文件解析并发（旧 PARSING_CONCURRENCY） */
  concurrency: Schema.optional(Schema.Number),
});
export type ParseParams = Schema.Schema.Type<typeof ParseParams>;

export const parseStep: PipeDeclaration<FileEvent, ChunkBatch, ParseParams, never> = {
  kind: "index.parse",
  mode: "pipe",
  input: FILE_EVENT_STREAM,
  output: CHUNK_BATCH_STREAM,
  params: { schema: ParseParams, default: { concurrency: PARSING_CONCURRENCY } },
  requires: [], // CodeParse 角色与后端迁移留阶段 4（tree-sitter 解析无 dispose 需求）
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input, params) =>
    Stream.mapEffect(
      input,
      (event): Effect.Effect<ChunkBatch, DomainError> =>
        Effect.gen(function* (_) {
          // removed 事件不应到达此处（prune 已过滤）；防御性产出空批
          if (event.change === "removed" || !event.content) {
            return {
              source: event.source,
              fileHash: event.contentHash,
              chunks: [],
            };
          }
          // SourceRef.workspaceId 按约定承载工作区绝对根路径（见 source.ts 注释）。
          // parseFile 必须用绝对路径：segmentHash 公式含 filePath，旧 writer
          // 用绝对路径计算——新路径必须逐字节一致才能保持 point ID 稳定（P2-D2）
          const root = event.source.workspaceId;
          const absPath = path.posix.join(root, event.source.relPath);
          const blocks = yield* _(
            tryPromise(
              codeParser.parseFile(absPath, {
                content: event.content,
                fileHash: event.contentHash,
              }),
              `parse ${event.source.relPath}`,
            ),
          );
          return {
            source: event.source,
            fileHash: event.contentHash,
            chunks: blocks
              .filter((b) => b.content.trim().length > 0)
              .map((b) => blockToChunk(b, root)),
          };
        }),
      { concurrency: params.concurrency ?? PARSING_CONCURRENCY },
    ),
};

// ─────────────────────────────────────────────────────────────────────────────
// index.embed：ChunkBatch → EmbeddedChunkBatch（EmbedIndex 角色）
//
// 每文件一次嵌入调用（late-chunking 需同文件全部 chunk 单次前向；
// 其他模式同为每文件一次——批语义=文件，见 ChunkBatch 决策注释）。
// 并发在 params 声明（受 Run 级上限约束；llamacpp 单 context 建议 1）。
// ─────────────────────────────────────────────────────────────────────────────

export const EmbedParams = Schema.Struct({
  /** 嵌入调用并发（缺省 1：llamacpp 单 context） */
  concurrency: Schema.optional(Schema.Number),
});
export type EmbedParams = Schema.Schema.Type<typeof EmbedParams>;

export const embedStep: PipeDeclaration<ChunkBatch, EmbeddedChunkBatch, EmbedParams, EmbedIndexService> = {
  kind: "index.embed",
  mode: "pipe",
  input: CHUNK_BATCH_STREAM,
  output: EMBEDDED_CHUNK_BATCH_STREAM,
  params: { schema: EmbedParams, default: {} },
  requires: [Roles.EmbedIndex],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input, params) =>
    Stream.mapEffect(
      input as unknown as Stream.Stream<ChunkBatch, DomainError, EmbedIndexService>,
      (batch): Effect.Effect<EmbeddedChunkBatch, DomainError, EmbedIndexService> =>
        Effect.gen(function* (_) {
          const embed = yield* _(EmbedIndexService);
          if (batch.chunks.length === 0) {
            return { batch, embeddings: [] };
          }
          const embeddings = yield* _(embed.embedChunks(batch.chunks));
          return { batch, embeddings };
        }),
      { concurrency: params.concurrency ?? 1 },
    ) as unknown as Stream.Stream<EmbeddedChunkBatch, DomainError, EmbedIndexService>,
};

// ─────────────────────────────────────────────────────────────────────────────
// index.store：Stream<EmbeddedChunkBatch> → IndexSummary（终结，StoreWrite 角色）
//
// 逐文件原子写：delete 旧 segment（changed 残留清理；added 幂等空操作）→
// upsert 全部 chunk → 更新文件指纹。无相邻分组——无限流（watch）安全。
// 指纹缓存每 20 个文件落盘一次（watch 长运行的崩溃窗口；旧 CacheManager
// 的 1500ms debounce 语义的简化版）。
// ─────────────────────────────────────────────────────────────────────────────

const PERSIST_EVERY_N_FILES = 20;

export const storeStep: StepDeclaration<
  StreamOf<EmbeddedChunkBatch>,
  IndexSummary,
  Record<string, never>,
  StoreWriteService
> = {
  kind: "index.store",
  input: EMBEDDED_CHUNK_BATCH_STREAM,
  output: INDEX_SUMMARY,
  params: { schema: Schema.Struct({}), default: {} },
  requires: [Roles.StoreWrite],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  mode: "step",
  run: (input) =>
    Effect.gen(function* (_) {
      const store = yield* _(StoreWriteService);
      // 开始时标记进行中（设计 §12.4 Store 元数据；旧 markIndexingIncomplete）
      yield* _(store.markIncomplete());

      let filesIndexed = 0;
      let filesRemoved = 0;
      let chunksUpserted = 0;
      let groupsSincePersist = 0;

      const writeFileBatch = (ecb: EmbeddedChunkBatch): Effect.Effect<void, DomainError> =>
        Effect.gen(function* (_) {
          const { batch, embeddings } = ecb;
          if (batch.chunks.length === 0) {
            // 文件无可索引内容：仍更新指纹（下轮跳过），与旧语义不同但更省——
            // 旧路径 0-chunk 文件每轮重扫。记录为有意改进。
            yield* _(store.updateFileHash(batch.source.relPath, batch.fileHash));
            groupsSincePersist += 1;
            return;
          }
          const relPath = batch.source.relPath;
          // 覆盖式重写：先删旧 segment（changed 残留清理；added 幂等空操作）
          yield* _(store.deletePointsByFilePath(relPath));
          const points: StoreWritePoint[] = batch.chunks.map((chunk, i) => ({
            id: uuidv5(chunk.segmentHash, QDRANT_CODE_BLOCK_NAMESPACE),
            vector: embeddings[i],
            filePath: relPath,
            codeChunk: chunk.content,
            startLine: chunk.span.startLine,
            endLine: chunk.span.endLine,
            segmentHash: chunk.segmentHash,
          }));
          yield* _(store.upsertPoints(points));
          yield* _(store.updateFileHash(relPath, batch.fileHash));
          filesIndexed += 1;
          chunksUpserted += points.length;
          groupsSincePersist += 1;
          if (groupsSincePersist >= PERSIST_EVERY_N_FILES) {
            groupsSincePersist = 0;
            yield* _(store.persistFileHashes());
          }
        });

      yield* _(
        Stream.runForEach(
          input as unknown as Stream.Stream<EmbeddedChunkBatch, DomainError, StoreWriteService>,
          writeFileBatch,
        ),
      );
      // removed 计数无法在此获得（prune 已过滤）——由 RunReport 的
      // prune 节点 elements 差值承载（enumerate 产出数 - parse 输入数）
      filesRemoved = 0;
      return { filesIndexed, filesSkipped: 0, filesRemoved, chunksUpserted };
    }) as unknown as Effect.Effect<IndexSummary, DomainError, StoreWriteService>,
};

// ─────────────────────────────────────────────────────────────────────────────
// index.markComplete：IndexSummary → IndexSummary（Store 元数据收尾）
// ─────────────────────────────────────────────────────────────────────────────

export const markCompleteStep: StepDeclaration<IndexSummary, IndexSummary, Record<string, never>, StoreWriteService> = {
  kind: "index.markComplete",
  input: INDEX_SUMMARY,
  output: INDEX_SUMMARY,
  params: { schema: Schema.Struct({}), default: {} },
  requires: [Roles.StoreWrite],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  mode: "step",
  run: (input) =>
    Effect.gen(function* (_) {
      const store = yield* _(StoreWriteService);
      yield* _(store.markComplete());
      yield* _(store.persistFileHashes());
      return input;
    }),
};
