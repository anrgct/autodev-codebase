/**
 * P0.2 Schema 原型（设计文档 §4.1 Contract / §9.1 错误 / §10.2 RunReport）
 *
 * 本文件只固定 Schema 形状与错误归并口径，不实现 PlanCompiler。
 * 它是阶段 0 的契约锚点：后续阶段的 Step/Plan/RunReport 都以此为第一版扩展。
 */
import { Schema, Either, Effect } from "effect";

// ─────────────────────────────────────────────────────────────────────────────
// Contract（设计文档 §4.1）：Plan/Step 的输入输出契约标签
// 相邻节点的输出契约 contractId+version 必须与下游输入契约兼容（阶段 1 校验）。
// ─────────────────────────────────────────────────────────────────────────────
export const Contract = Schema.Struct({
  contractId: Schema.String,
  version: Schema.Number,
});
export type Contract = Schema.Schema.Type<typeof Contract>;

// ─────────────────────────────────────────────────────────────────────────────
// 10 类领域错误（设计文档 §9.1）
// 用 Schema.TaggedError：既是 Effect typed error（可 catchTag），又可 Schema 编解码。
// 这是封闭集合，新增分类会膨胀每个步骤的错误处理面，故禁止。
// ─────────────────────────────────────────────────────────────────────────────
const Msg = Schema.String;

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", { message: Msg }) {}
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  message: Msg,
  retryAfterMs: Schema.optionalWith(Schema.Number, { default: () => 0 }),
}) {}
export class Transient extends Schema.TaggedError<Transient>()("Transient", { message: Msg }) {}
export class MalformedResponse extends Schema.TaggedError<MalformedResponse>()("MalformedResponse", {
  message: Msg,
  raw: Schema.optional(Schema.String),
}) {}
export class ContextLengthExceeded extends Schema.TaggedError<ContextLengthExceeded>()("ContextLengthExceeded", {
  message: Msg,
  tokenCount: Schema.optionalWith(Schema.Number, { default: () => 0 }),
  limit: Schema.optionalWith(Schema.Number, { default: () => 0 }),
}) {}
export class ResourceUnavailable extends Schema.TaggedError<ResourceUnavailable>()("ResourceUnavailable", { message: Msg }) {}
export class ModelLoadFailed extends Schema.TaggedError<ModelLoadFailed>()("ModelLoadFailed", {
  message: Msg,
  descriptor: Schema.optional(Schema.String),
  configPath: Schema.optional(Schema.String),
}) {}
export class ContractViolation extends Schema.TaggedError<ContractViolation>()("ContractViolation", {
  message: Msg,
  phase: Schema.Literal("compile", "runtime"),
  contractId: Schema.optional(Schema.String),
}) {}
export class BudgetExhausted extends Schema.TaggedError<BudgetExhausted>()("BudgetExhausted", {
  message: Msg,
  budgetKind: Schema.Literal("wallclock", "calls", "tokens", "cost", "loads", "iterations"),
  consumed: Schema.Number,
  limit: Schema.Number,
}) {}
export class Cancelled extends Schema.TaggedError<Cancelled>()("Cancelled", { message: Msg }) {}

export type DomainError =
  | Unauthorized
  | RateLimited
  | Transient
  | MalformedResponse
  | ContextLengthExceeded
  | ResourceUnavailable
  | ModelLoadFailed
  | ContractViolation
  | BudgetExhausted
  | Cancelled;

/** 领域错误 tag 的封闭列表（用于归并函数区分已知领域错误与未知运行时错误） */
export const DOMAIN_ERROR_TAGS = [
  "Unauthorized",
  "RateLimited",
  "Transient",
  "MalformedResponse",
  "ContextLengthExceeded",
  "ResourceUnavailable",
  "ModelLoadFailed",
  "ContractViolation",
  "BudgetExhausted",
  "Cancelled",
] as const;

// ─────────────────────────────────────────────────────────────────────────────
// 错误策略映射（设计文档 §9.1 表格）
// 策略是 surface/step-runner 的关注点，不寄生在错误实例里。
// ─────────────────────────────────────────────────────────────────────────────
export const ErrorStrategy = Schema.Literal(
  "no-retry", // 不重试：Unauthorized / ModelLoadFailed
  "retry", // 有限重试：RateLimited / Transient / MalformedResponse
  "restructure", // 拆分截断：ContextLengthExceeded
  "wait-slot", // 等待槽位或降并发：ResourceUnavailable
  "fail-compile", // Plan 编译期失败：ContractViolation(compile)
  "terminate", // 终止 Region/Run：BudgetExhausted
  "propagate", // 沿 Fiber 传播：Cancelled
);
export type ErrorStrategy = Schema.Schema.Type<typeof ErrorStrategy>;

export const DEFAULT_ERROR_STRATEGY: Readonly<Record<string, ErrorStrategy>> = {
  Unauthorized: "no-retry",
  RateLimited: "retry",
  Transient: "retry",
  MalformedResponse: "retry",
  ContextLengthExceeded: "restructure",
  ResourceUnavailable: "wait-slot",
  ModelLoadFailed: "no-retry",
  ContractViolation: "fail-compile",
  BudgetExhausted: "terminate",
  Cancelled: "propagate",
};

// ─────────────────────────────────────────────────────────────────────────────
// Surface 边界归并（D0-3 / 设计文档 §9.1 探针 E17）
//
// Effect 运行时会抛带 _tag 的自有错误（TimeoutException、ParseError 等）。
// 它们不新增分类；10 类领域错误是封闭集合。本函数是【唯一归并点】：
//   TimeoutException  -> Transient
//   ParseError        -> ContractViolation(phase: runtime)
//   已知领域 tag        -> 重建领域错误实例（through either 提取后原型方法已丢）
//   其余未识别 tag     -> Transient，message 前缀保留原始 tag 以便排查
//
// 输入约定：调用方先用 Effect.either(program) 取出 Left（保留 _tag），再交给本函数。
// 内层步骤不得各自 catch 后自行分类。
// ─────────────────────────────────────────────────────────────────────────────
type TaggedLike = { readonly _tag: string } & Readonly<Record<string, unknown>>;

export function mergeRuntimeError(error: TaggedLike): DomainError {
  const tag = error._tag;
  const msg = error["message"];
  const message = typeof msg === "string" ? msg : String(error);
  switch (tag) {
    // 已知领域错误：重建实例（either 提取后丢失原型）
    case "Unauthorized":
      return new Unauthorized({ message });
    case "RateLimited":
      return new RateLimited({ message, retryAfterMs: Number(error["retryAfterMs"] ?? 0) });
    case "Transient":
      return new Transient({ message });
    case "MalformedResponse":
      return new MalformedResponse({ message });
    case "ContextLengthExceeded":
      return new ContextLengthExceeded({ message });
    case "ResourceUnavailable":
      return new ResourceUnavailable({ message });
    case "ModelLoadFailed":
      return new ModelLoadFailed({ message });
    case "ContractViolation":
      return new ContractViolation({
        message,
        phase: (error["phase"] as "compile" | "runtime") ?? "runtime",
      });
    case "BudgetExhausted":
      return new BudgetExhausted({
        message,
        budgetKind: (error["budgetKind"] as BudgetExhausted["budgetKind"]) ?? "calls",
        consumed: Number(error["consumed"] ?? 0),
        limit: Number(error["limit"] ?? 0),
      });
    case "Cancelled":
      return new Cancelled({ message });
    // Effect 自有错误归并（E17）
    case "TimeoutException":
      return new Transient({ message: message || "operation timed out" });
    case "ParseError":
      return new ContractViolation({ message: message || "schema parse error", phase: "runtime" });
    // 未知 tag：Transient，前缀保留原始 tag
    default:
      return new Transient({ message: `[${tag}] ${message}` });
  }
}

/**
 * Surface 边界统一出口：运行一个 Effect program，
 * 成功返回 RunReport-ready 的 { ok, value } 或归并后的领域错误。
 *
 * 这是阶段 0 对"单一归并点"的探针实现：所有 runPromise 失败都经过 mergeRuntimeError。
 */
export async function runAtSurface<E, A>(
  program: Effect.Effect<A, E, never>,
): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: DomainError }> {
  const either = await Effect.runPromise(Effect.either(program));
  if (Either.isRight(either)) {
    return { ok: true, value: either.right };
  }
  const left = either.left as unknown as TaggedLike;
  return { ok: false, error: mergeRuntimeError(left) };
}

// ─────────────────────────────────────────────────────────────────────────────
// RunReport 第一版（设计文档 §10.2，identity / timing / counts 最小集）
// patches / bindings / distributions / resources / control / artifacts 留后续阶段。
// ─────────────────────────────────────────────────────────────────────────────
export const RunStatus = Schema.Literal("success", "degraded", "failed", "cancelled");
export type RunStatus = Schema.Schema.Type<typeof RunStatus>;

export const RunReportCounts = Schema.Struct({
  candidates: Schema.Number,
  hits: Schema.Number,
  deduped: Schema.Number,
  cacheSkipped: Schema.Number,
  failed: Schema.Number,
});
export type RunReportCounts = Schema.Schema.Type<typeof RunReportCounts>;

export const RunReportError = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
});
export type RunReportError = Schema.Schema.Type<typeof RunReportError>;

export const RunReport = Schema.Struct({
  // identity
  runId: Schema.String,
  planId: Schema.String,
  planVersion: Schema.Number,
  planFingerprint: Schema.optional(Schema.String),
  codeVersion: Schema.optional(Schema.String),
  // timing
  startedAt: Schema.Number, // epoch ms
  durationMs: Schema.Number,
  // status
  status: RunStatus,
  // counts
  counts: RunReportCounts,
  // 失败/取消时的归并错误
  error: Schema.optional(RunReportError),
});
export type RunReport = Schema.Schema.Type<typeof RunReport>;

/** 把领域错误投影成 RunReport.error（敏感值不进入，这里只保留 tag+message） */
export function errorToReport(error: DomainError): RunReportError {
  return { tag: error._tag, message: error.message };
}
