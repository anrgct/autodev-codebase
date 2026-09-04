/**
 * FileEvent 契约 —— 索引与监听领域的事件单元（设计 §5.2 / §12.4）
 *
 * enumerate 与 watch 都输出 `Stream<FileEvent>`，下游解析、切块、嵌入和存储
 * 步骤复用同一实现（共享尾部）。
 *
 * 内容指纹（SourceRef 内容指纹，设计 §5.2）：contentHash 是文件全文 sha256 hex，
 * watch 增量判断依赖它——指纹不变则跳过整个下游尾部。
 *
 * content 是惰性文本引用的实用形态：enumerate/watch 产生事件时已经读过文件
 * （为了计算指纹），顺带携带内容避免 parse 二次读盘。它是可选字段——
 * 下游 parse 在缺失时自行读文件。流内只传 FileEvent 自身字段（阶段 2 继承
 * 约束：不模仿 VectorBatch.query 内嵌上游上下文的做法）。
 */
import { Schema } from "effect";
import { SourceRef } from "./source";

export const FileChangeKind = Schema.Literal("added", "changed", "removed");
export type FileChangeKind = Schema.Schema.Type<typeof FileChangeKind>;

export const FileEvent = Schema.Struct({
  /** 文件定位（workspaceId + relPath） */
  source: SourceRef,
  /** 事件类型：新增 / 变更 / 删除 */
  change: FileChangeKind,
  /** 内容指纹（sha256 hex；removed 时为空串） */
  contentHash: Schema.String,
  /** 文件内容（可选；产生事件时已读取则携带，parse 缺失时自读） */
  content: Schema.optional(Schema.String),
});
export type FileEvent = Schema.Schema.Type<typeof FileEvent>;

/** 便捷构造 */
export function makeFileEvent(
  workspaceId: string,
  relPath: string,
  change: FileChangeKind,
  contentHash: string,
  content?: string,
): FileEvent {
  return { source: { workspaceId, relPath }, change, contentHash, ...(content !== undefined ? { content } : {}) };
}
