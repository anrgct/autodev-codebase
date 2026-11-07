/**
 * two-hop 域状态步骤：init / mergeState（设计 §12.2 / P3-D2）
 *
 * LoopRegion 的 State 机 glue：
 *   twohop.init       query.spec@1 → twohop.state@1（构造初始 State）
 *   twohop.mergeState twohop.state@1 → twohop.state@1（body 尾节点，write 路径为
 *                     State 根——合并本轮命中、推进查询、计算轮间增益）
 *
 * 轮间增益语义（gainBelow 终止规则的观测来源，P3-D4）：
 *   gain = 本轮新增不重复命中数 / 本轮命中总数；无新增 → 0（增益收敛 → 终止）。
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { QUERY_SPEC, HIT_SET } from "../../contracts/contract";
import { TWO_HOP_STATE } from "../../contracts/two-hop";
import type { TwoHopState } from "../../contracts/two-hop";
import type { QuerySpec } from "../../contracts/query";
import type { Hit, HitSet } from "../../contracts/hit";

function hitKey(h: Hit): string {
  return `${h.span.source.relPath}:${h.span.startLine}-${h.span.endLine}`;
}

/** 初始 State：currentQuery = 原始查询，accumulatedHits 空 */
export const twoHopInitStep: StepDeclaration<QuerySpec, TwoHopState> = {
  kind: "twohop.init",
  input: QUERY_SPEC,
  output: TWO_HOP_STATE,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) =>
    Effect.succeed({
      currentQuery: input,
      accumulatedHits: { hits: [], stats: { candidates: 0, deduped: 0 } },
    } as TwoHopState),
};

/** body 尾：合并本轮命中进累计集、推进 currentQuery、计算轮间增益 */
export const twoHopMergeStateStep: StepDeclaration<TwoHopState, TwoHopState> = {
  kind: "twohop.mergeState",
  input: TWO_HOP_STATE,
  output: TWO_HOP_STATE,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed(mergeTwoHopState(input)),
};

export function mergeTwoHopState(s: TwoHopState): TwoHopState {
  const current = s.currentHits ?? { hits: [], stats: { candidates: 0, deduped: 0 } };
  const known = new Set(s.accumulatedHits.hits.map(hitKey));
  // 本轮新增不重复命中（增益分子）
  const fresh = current.hits.filter((h) => !known.has(hitKey(h)));
  // 合并：累计 ∪ 本轮，按分数降序（本轮命中已在各自分支内排序）
  const merged = [...s.accumulatedHits.hits, ...current.hits].sort((a, b) => b.score - a.score);
  // 同定位去重（保留高分）
  const seen = new Set<string>();
  const dedupedHits: ReadonlyArray<Hit> = merged.filter((h) => {
    const k = hitKey(h);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const gain = current.hits.length > 0 ? fresh.length / current.hits.length : 0;
  return {
    ...s,
    accumulatedHits: {
      hits: dedupedHits,
      stats: {
        candidates: s.accumulatedHits.stats.candidates + current.stats.candidates,
        deduped: s.accumulatedHits.stats.deduped + (merged.length - dedupedHits.length),
      },
    },
    // 改写驱动下一轮（缺位/降级/空串时保持原查询——空串查询会嵌入出空向量）
    currentQuery:
      s.rewrittenQuery && s.rewrittenQuery.raw.trim().length > 0
        ? s.rewrittenQuery
        : s.currentQuery,
    rewrittenQuery: undefined,
    lastGain: gain,
  };
}
