/**
 * hit 域步骤：rerank / spanScore / assemble（设计 §12.1 / §5.4 / §9.2）
 *
 * 同型后处理主干：HitSet → HitSet，可安全 remove / replace / insertAfter（§5.4）。
 *   hit.rerank   需 Rerank 角色，场景 A remove 目标
 *   hit.spanScore 需 SpanScore 角色，阶段 1 骨架（默认不在 Plan 中，需时 patch 添加）
 *   result.assemble pinned 输出边界，去重 + 排序 + 截断
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { HIT_SET } from "../../contracts/contract";
import type { HitSet, Hit } from "../../contracts/hit";
import { Roles } from "../../capability/roles";
import { RerankService, SpanScoreService } from "../../capability/services";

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
  run: (input) =>
    Effect.gen(function* (_) {
      if (input.hits.length === 0) return input;
      const reranker = yield* _(RerankService);
      // 用数组 index 作为 candidate id（可靠匹配）
      const candidates = input.hits.map((h, i) => ({
        id: String(i),
        content: h.codeChunk,
        score: h.score,
      }));
      const results = yield* _(reranker.rerank(input.query.raw, candidates));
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
  run: (input) =>
    Effect.gen(function* (_) {
      if (input.hits.length === 0) return input;
      const svc = yield* _(SpanScoreService);
      const annotated = yield* _(svc.scoreSpans(input.query.raw, input.hits));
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
  run: (input) => Effect.succeed(assembleHitSet(input)),
};

/** 去重 + 排序 + 截断 */
function assembleHitSet(hitset: HitSet): HitSet {
  const deduped = dedupeByContainment(hitset.hits);
  const sorted = [...deduped.hits].sort((a, b) => b.score - a.score);
  const limit = hitset.query.limit;
  const trimmed = limit !== undefined ? sorted.slice(0, limit) : sorted;
  return {
    hits: trimmed,
    query: hitset.query,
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
