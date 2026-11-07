/**
 * retrieve 域步骤：retrieve.hybrid（设计 §12.1 / §5.4；P3-D5 facts 接管）
 *
 * vector.batch@2 → hit.set@2：向量检索（dense 或 hybrid RRF），需 StoreRead 角色。
 * limit/minScore/pathFilters 来源改为 reads query.spec@1（不再从 VectorBatch 内嵌 query 取）。
 * 把 StoreSearchHit 映射为 Hit（spanFromPayload 定位）。
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { VECTOR_BATCH, HIT_SET } from "../../contracts/contract";
import type { VectorBatch } from "../../contracts/vector";
import type { HitSet } from "../../contracts/hit";
import type { QuerySpec } from "../../contracts/query";
import { type Hit } from "../../contracts/hit";
import { spanFromPayload } from "../../contracts/source";
import { Roles } from "../../capability/roles";
import { StoreReadService } from "../../capability/services";
import { FACT_KEY_QUERY_SPEC } from "../query";

export const RetrieveParams = Schema.Struct({
  workspaceId: Schema.String,
  hybridEnabled: Schema.Boolean,
  denseWeight: Schema.Number,
  sparseWeight: Schema.Number,
});
export type RetrieveParams = Schema.Schema.Type<typeof RetrieveParams>;

export const retrieveHybridStep: StepDeclaration<VectorBatch, HitSet, RetrieveParams, StoreReadService> = {
  kind: "retrieve.hybrid",
  input: VECTOR_BATCH,
  output: HIT_SET,
  params: { schema: RetrieveParams, default: { workspaceId: "default", hybridEnabled: true, denseWeight: 1.0, sparseWeight: 0.3 } },
  requires: [Roles.StoreRead],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  reads: [FACT_KEY_QUERY_SPEC],
  run: (input, params, facts) =>
    Effect.gen(function* (_) {
      const store = yield* _(StoreReadService);
      const vector = input.vectors[0] ?? [];
      // P3-D5：QuerySpec 经 facts 读取（编译期保证可达）
      const query = facts.get(FACT_KEY_QUERY_SPEC) as QuerySpec;
      const storeHits = yield* _(
        store.search(vector, {
          pathFilters: query.pathFilters,
          minScore: query.minScore,
          limit: query.limit,
          rawQuery: query.raw,
          denseWeight: params.denseWeight,
          sparseWeight: params.sparseWeight,
          hybridEnabled: params.hybridEnabled,
        }),
      );

      // StoreSearchHit → Hit（segmentHash 是索引侧数据，留在 StoreSearchHit，不进查询契约）
      const hits: Hit[] = storeHits.map((h) => ({
        span: spanFromPayload(params.workspaceId, h.filePath, h.startLine, h.endLine),
        score: h.score,
        scoreKind: params.hybridEnabled ? "hybrid-rrf" : "dense",
        codeChunk: h.codeChunk,
      }));

      return {
        hits,
        stats: { candidates: storeHits.length, deduped: 0 },
      };
    }),
};
