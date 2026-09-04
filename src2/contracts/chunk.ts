/**
 * Chunk 与 EmbeddedChunk 契约 —— 索引侧的核心数据单元（设计 §5.2）
 *
 * Chunk = Span + 结构层级 + 语言 + 切分来源 + 文本。
 * 迁移源：旧 CodeBlock（parser.ts 产出），字段语义一一对应：
 *   file_path → span.source（relPath）
 *   start_line/end_line → span.startLine/endLine
 *   identifier/type/parentChain/hierarchyDisplay → 结构层级
 *   chunkSource → 切分来源（tree-sitter / fallback / line-segment / markdown）
 *   segmentHash/fileHash → 稳定 ID 与文件指纹
 *   content → 文本
 *
 * EmbeddedChunk 是 embed pipe 的输出：Chunk + 向量。向量与 Chunk 分离，
 * 不污染 Chunk 契约（embedding 不是代码结构属性）。
 */
import { Schema } from "effect";
import { Span, SourceRef } from "./source";

export const ParentContainer = Schema.Struct({
  identifier: Schema.optional(Schema.String),
  type: Schema.String,
});
export type ParentContainer = Schema.Schema.Type<typeof ParentContainer>;

export const Chunk = Schema.Struct({
  span: Span,
  /** 结构类型（function/class/markdown_header_h2/...，迁移自 CodeBlock.type） */
  type: Schema.String,
  /** 语言（从文件扩展名归一，如 ts/py/md） */
  language: Schema.String,
  /** 切分来源：tree-sitter | fallback | line-segment | markdown */
  chunkSource: Schema.String,
  /** 段稳定哈希（uuidv5 point ID 的输入，ID 方案冻结见 store-write） */
  segmentHash: Schema.String,
  /** 所属文件的全文指纹 */
  fileHash: Schema.String,
  /** 结构标识符（函数/类名；行级 chunk 可缺省） */
  identifier: Schema.optional(Schema.String),
  /** 父级链（类 > 方法 的层级路径） */
  parentChain: Schema.optional(Schema.Array(ParentContainer)),
  /** 层级展示串（"class Foo > method bar"） */
  hierarchyDisplay: Schema.optional(Schema.String),
  /** chunk 文本 */
  content: Schema.String,
});
export type Chunk = Schema.Schema.Type<typeof Chunk>;

export const EmbeddedChunk = Schema.Struct({
  chunk: Chunk,
  embedding: Schema.Array(Schema.Number),
});
export type EmbeddedChunk = Schema.Schema.Type<typeof EmbeddedChunk>;

/**
 * ChunkBatch —— 一个文件的全部 chunk（文件是索引的最小工作单元）。
 *
 * P2 局部决策：parse 输出 Stream<ChunkBatch>（每文件一个元素），而非逐 chunk。
 * 理由：无限流（watch）上基于相邻分组的聚合（groupAdjacentBy 等）永不 flush
 * 尾组，文件尾 chunk 会无限挂起；而 mapEffect 的输出元素完整生成，天然
 * 提供文件边界——delete-先/upsert-全部/更新指纹 的原子性由元素原子性保证。
 * 批语义（=文件）与 enumerate/watch 的产出形态对齐；跨文件攒批的吞吐
 * 优化（batchSize>1）留后续在 embed pipe params 扩展。
 */
export const ChunkBatch = Schema.Struct({
  /** 文件定位 */
  source: SourceRef,
  /** 文件全文指纹（upsert 后写入指纹缓存） */
  fileHash: Schema.String,
  /** 该文件的全部 chunk（可为空——文件无可索引内容） */
  chunks: Schema.Array(Chunk),
});
export type ChunkBatch = Schema.Schema.Type<typeof ChunkBatch>;

/** 嵌入后的文件批：embeddings 与 chunks 一一对应（顺序稳定） */
export const EmbeddedChunkBatch = Schema.Struct({
  batch: ChunkBatch,
  embeddings: Schema.Array(Schema.Array(Schema.Number)),
});
export type EmbeddedChunkBatch = Schema.Schema.Type<typeof EmbeddedChunkBatch>;
