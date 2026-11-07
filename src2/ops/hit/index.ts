/**
 * hit 域步骤：rerank / spanScore / assemble（设计 §12.1 / §5.4 / §9.2；P3-D5 facts 接管）
 *
 * 同型后处理主干：HitSet → HitSet，可安全 remove / replace / insertAfter（§5.4）。
 *   hit.rerank   需 Rerank 角色，场景 A remove 目标；reads query.spec@1（原始查询打分）
 *   hit.spanScore 需 SpanScore 角色，阶段 1 骨架（默认不在 Plan 中，需时 patch 添加）
 *   result.assemble pinned 输出边界，去重 + 排序 + 截断；reads query.spec@1（limit 来源）
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { HIT_SET, QUERY_SPEC } from "../../contracts/contract";
import { BRANCH_RESULT } from "../../contracts/branch";
import type { HitSet, Hit } from "../../contracts/hit";
import type { QuerySpec } from "../../contracts/query";
import { Roles } from "../../capability/roles";
import { RerankService, SpanScoreService } from "../../capability/services";
import { FACT_KEY_QUERY_SPEC } from "../query";

// ─────────────────────────────────────────────────────────────────────────────
// hit.rerank：HitSet → HitSet（需 Rerank 角色，场景 A remove 目标）
// ─────────────────────────────────────────────────────────────────────────────
export const hitRerankStep: StepDeclaration<HitSet, HitSet, unknown, RerankService> = {
  kind: "hit.rerank",
  input: HIT_SET,
  output: HIT_SET,
  params: { schema: Schema.Unknown, default: {} },
  requires: [Roles.Rerank],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  reads: [FACT_KEY_QUERY_SPEC],
  run: (input, _params, facts) =>
    Effect.gen(function* (_) {
      if (input.hits.length === 0) return input;
      const reranker = yield* _(RerankService);
      // P3-D3 推论：reads 的是 parse 发布的原始查询（非末轮改写）——按用户原始意图打分
      const query = facts.get(FACT_KEY_QUERY_SPEC) as QuerySpec;
      // 用数组 index 作为 candidate id（可靠匹配）
      const candidates = input.hits.map((h, i) => ({
        id: String(i),
        content: h.codeChunk,
        score: h.score,
      }));
      const results = yield* _(reranker.rerank(query.raw, candidates));
      const scoreById = new Map(results.map((r) => [r.id, r.score]));
      const hits = input.hits
        .map((h, i) => {
          const newScore = scoreById.get(String(i));
          return newScore !== undefined
            ? { ...h, score: newScore, scoreKind: "rerank" as const }
            : h;
        })
        .sort((a, b) => b.score - a.score);
      return { ...input, hits };
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// hit.spanScore：HitSet → HitSet（阶段 1 骨架，需 SpanScore 角色）
//
// 阶段 1 默认不在 search.default Plan 中（demo highlighterEnabled=false）。
// 需要 highlight 时通过 patch insertAfter 添加；provider 迁移在阶段 4（CR-S12）。
// onFailure: degrade（失败时直通输入，同型步骤允许 degrade，设计 §9.2）。
// ─────────────────────────────────────────────────────────────────────────────
export const hitSpanScoreStep: StepDeclaration<HitSet, HitSet, unknown, SpanScoreService> = {
  kind: "hit.spanScore",
  input: HIT_SET,
  output: HIT_SET,
  params: { schema: Schema.Unknown, default: {} },
  requires: [Roles.SpanScore],
  onFailure: "degrade",
  emits: [],
  defaultPinned: false,
  reads: [FACT_KEY_QUERY_SPEC],
  run: (input, _params, facts) =>
    Effect.gen(function* (_) {
      if (input.hits.length === 0) return input;
      const svc = yield* _(SpanScoreService);
      const query = facts.get(FACT_KEY_QUERY_SPEC) as QuerySpec;
      const annotated = yield* _(svc.scoreSpans(query.raw, input.hits));
      return { ...input, hits: annotated as Hit[] };
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// result.assemble：HitSet → HitSet（pinned 输出边界）
//
// 最终去重（移除被同文件更大 span 完全包含的 hit）+ 排序 + 截断到 limit。
// 去重逻辑搬自旧 search.ts formatSearchResults 的 isContained。
// ─────────────────────────────────────────────────────────────────────────────
export const resultAssembleStep: StepDeclaration<HitSet, HitSet> = {
  kind: "result.assemble",
  input: HIT_SET,
  output: HIT_SET,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: true, // 输出边界
  reads: [FACT_KEY_QUERY_SPEC],
  run: (input, _params, facts) =>
    Effect.succeed(assembleHitSet(input, facts.get(FACT_KEY_QUERY_SPEC) as QuerySpec)),
};

/** 去重 + 排序 + 截断（limit 来自 facts 的原始 QuerySpec） */
function assembleHitSet(hitset: HitSet, query: QuerySpec): HitSet {
  const deduped = dedupeByContainment(hitset.hits);
  const sorted = [...deduped.hits].sort((a, b) => b.score - a.score);
  const limit = query?.limit;
  const trimmed = limit !== undefined ? sorted.slice(0, limit) : sorted;
  return {
    hits: trimmed,
    stats: {
      candidates: hitset.stats.candidates,
      deduped: deduped.deduped,
    },
  };
}

/** 移除被同文件更大 span 完全包含的 hit（搬自旧 search.ts） */
function dedupeByContainment(hits: ReadonlyArray<Hit>): { hits: Hit[]; deduped: number } {
  const result: Hit[] = [];
  for (let i = 0; i < hits.length; i++) {
    const cur = hits[i];
    let contained = false;
    for (let j = 0; j < hits.length; j++) {
      if (i === j) continue;
      const other = hits[j];
      if (cur.span.source.relPath !== other.span.source.relPath) continue;
      if (
        other.span.startLine <= cur.span.startLine &&
        other.span.endLine >= cur.span.endLine &&
        !(other.span.startLine === cur.span.startLine && other.span.endLine === cur.span.endLine)
      ) {
        contained = true;
        break;
      }
    }
    if (!contained) result.push(cur);
  }
  return { hits: result, deduped: hits.length - result.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// hit.mergeRrf：branch.result@1 → hit.set@2（FanOut reduce；阶段 3，设计 §12.3）
//
// RRF 融合迁移自评测脚本（hotpotqa-eval.ts evaluateQueryTwoHop 的 rrf 分支）：
//   score(doc) = Σ 1/(K + rank_i(doc))，K=60；按 span 定位（relPath+行区间
//   精确相等视为同一 hit；行区间的去重交给 result.assemble 的包含式去重）。
// ─────────────────────────────────────────────────────────────────────────────

export const MergeRrfParams = Schema.Struct({
  /** RRF 常数 K（评测脚本取 60） */
  k: Schema.Number,
});
export type MergeRrfParams = Schema.Schema.Type<typeof MergeRrfParams>;

function hitKey(h: Hit): string {
  return `${h.span.source.relPath}:${h.span.startLine}-${h.span.endLine}`;
}

export const hitMergeRrfStep: StepDeclaration<ReadonlyArray<unknown>, HitSet, MergeRrfParams> = {
  kind: "hit.mergeRrf",
  input: BRANCH_RESULT as never,
  output: HIT_SET,
  params: { schema: MergeRrfParams, default: { k: 60 } },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input, params) =>
    Effect.succeed(mergeRrf(input as ReadonlyArray<{ ok: boolean; value?: unknown; error?: string }>, params.k)),
};

/** 多分支 HitSet 的 RRF 融合（失败分支自动跳过） */
export function mergeRrf(
  results: ReadonlyArray<{ ok: boolean; value?: unknown; error?: string }>,
  k: number,
): HitSet {
  // 每个成功分支的 hit 排名（按输入顺序即 score 序）
  const fused = new Map<string, { hit: Hit; score: number }>();
  let candidates = 0;
  for (const r of results) {
    if (!r.ok || !r.value) continue;
    const hitset = r.value as HitSet;
    candidates += hitset.hits.length;
    hitset.hits.forEach((hit, rank) => {
      const key = hitKey(hit);
      const inc = 1 / (k + rank);
      const prev = fused.get(key);
      if (prev) {
        prev.score += inc;
      } else {
        fused.set(key, { hit, score: inc });
      }
    });
  }
  const hits = [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ hit, score }) => ({ ...hit, score, scoreKind: "hybrid-rrf" as const }));
  return {
    hits,
    stats: { candidates, deduped: candidates - hits.length },
  };
}
