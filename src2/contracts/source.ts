/**
 * SourceRef 与 Span —— 跨代码分析领域的共同定位单位（设计 §5.2 / D7）
 *
 * search、outline、call、highlight、索引 Chunk 都能引用 Span，
 * 因此 SubPlan 不需要依赖来源领域的私有对象。
 *
 * 阶段 1 只用查询侧：Hit 内部持有一个 Span 定位命中的代码位置。
 */
import { Schema } from "effect";

// ─────────────────────────────────────────────────────────────────────────────
// SourceRef：标识一份源文件在工作区中的位置
// ─────────────────────────────────────────────────────────────────────────────

export const SourceRef = Schema.Struct({
  /** 工作区标识（阶段 1 用工作区根目录的绝对路径或 hash） */
  workspaceId: Schema.String,
  /** 相对于工作区根的路径（使用正斜杠） */
  relPath: Schema.String,
});
export type SourceRef = Schema.Schema.Type<typeof SourceRef>;

// ─────────────────────────────────────────────────────────────────────────────
// Span：源文件内的一段区间
// ─────────────────────────────────────────────────────────────────────────────

export const Span = Schema.Struct({
  source: SourceRef,
  /** 起始行（1-based，含） */
  startLine: Schema.Number,
  /** 结束行（1-based，含） */
  endLine: Schema.Number,
  /** 可选字符区间（设计 §5.2 Span 定义；消费者：阶段 4 highlight/outline） */
  startCol: Schema.optional(Schema.Number),
  endCol: Schema.optional(Schema.Number),
});
export type Span = Schema.Schema.Type<typeof Span>;

/** 从旧 payload 字段构造 Span（filePath + lineRange → Span） */
export function spanFromPayload(
  workspaceId: string,
  filePath: string,
  startLine: number,
  endLine: number,
): Span {
  return {
    source: { workspaceId, relPath: filePath },
    startLine,
    endLine,
  };
}
