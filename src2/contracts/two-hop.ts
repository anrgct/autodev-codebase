/**
 * 两跳搜索领域契约（设计 §12.2 / P3-D2 / P3-D5）
 *
 * TwoHopState 是 LoopRegion 的 State 契约（扁平字段——focus lens 只支持顶层字段，
 * P3-D2 试金石确认单 read/write 路径够用）：
 *
 *   currentQuery      query.spec@1      本轮检索用的查询（首轮 = 原始，后续轮 = 上轮改写）
 *   currentVector     vector.batch@2    本轮查询向量（body 内 query.embed 写入）
 *   currentHits       hit.set@2         本轮检索命中
 *   currentSummary    summary.context@1 本轮摘要（复合契约内嵌原查询——P3-D2 预判方案：
 *                                        rewrite 单读 $.currentSummary 即够）
 *   rewrittenQuery    query.spec@1      改写后的下一轮查询
 *   accumulatedHits   hit.set@2         跨轮累计命中（mergeState 合并语义）
 *   lastGain          gain.number@1     轮间增益（mergeState 计算，gainBelow 规则观测）
 *
 * Loop 的 Region 输入 = query.spec@1（init 步骤构造初始 State），
 * 输出 = hit.set@2（project $.accumulatedHits）。
 */
import { Schema } from "effect";
import type { ContractDef, ContractRef } from "./contract";
import { QUERY_SPEC, VECTOR_BATCH, HIT_SET } from "./contract";
import { QuerySpec } from "./query";
import type { HitSet } from "./hit";

// ─────────────────────────────────────────────────────────────────────────────
// SummaryContext：generate.summarize 的输出契约
// ─────────────────────────────────────────────────────────────────────────────

export const SummaryContext = Schema.Struct({
  /** 原始用户查询（rewrite 继承 pathFilters/limit/minScore 的来源；P3-D2 复合契约） */
  originalQuery: QuerySpec,
  /** 命中内容的 LLM 摘要（改写依据） */
  summaryText: Schema.String,
});
export type SummaryContext = Schema.Schema.Type<typeof SummaryContext>;

export const SUMMARY_CONTEXT: ContractDef<SummaryContext> = {
  contractId: "summary.context",
  version: 1,
  schema: SummaryContext,
};

// ─────────────────────────────────────────────────────────────────────────────
// gain 数值（gainBelow 终止规则的观测字段）
// ─────────────────────────────────────────────────────────────────────────────

export const GAIN_NUMBER: ContractDef<number> = {
  contractId: "gain.number",
  version: 1,
  schema: Schema.Number,
};

// ─────────────────────────────────────────────────────────────────────────────
// TwoHopState：Loop State 契约（扁平字段表 + 组合 schema）
// ─────────────────────────────────────────────────────────────────────────────

/** State 顶层字段契约表（LoopRegion.fields；focus/终止规则/project 校验用） */
export const TWO_HOP_STATE_FIELDS: ReadonlyArray<{ key: string; contract: ContractRef }> = [
  { key: "currentQuery", contract: QUERY_SPEC },
  { key: "currentVector", contract: VECTOR_BATCH },
  { key: "currentHits", contract: HIT_SET },
  { key: "currentSummary", contract: SUMMARY_CONTEXT },
  { key: "rewrittenQuery", contract: QUERY_SPEC },
  { key: "accumulatedHits", contract: HIT_SET },
  { key: "lastGain", contract: GAIN_NUMBER },
];

/** 运行期 State 形状（内存数据；契约精确性由字段表 + 步骤输出契约保证） */
export interface TwoHopState {
  currentQuery: QuerySpec;
  currentVector?: unknown;
  currentHits?: HitSet;
  currentSummary?: SummaryContext;
  rewrittenQuery?: QuerySpec;
  accumulatedHits: HitSet;
  lastGain?: number;
}

export const TWO_HOP_STATE: ContractDef<TwoHopState> = {
  contractId: "twohop.state",
  version: 1,
  schema: Schema.Struct({}) as unknown as Schema.Schema<TwoHopState>,
};
