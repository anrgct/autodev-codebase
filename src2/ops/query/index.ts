/**
 * query 域步骤：parse / template / embed（设计 §12.1 / §5.4；P3-D5 facts 接管）
 *
 * 前置段契约链：search.input@1 → query.spec@1 → query.spec@1 → vector.batch@2
 *   query.parse    (SearchInput → QuerySpec)：Surface 输入边界，pinned；发布 query.spec@1
 *   query.template (QuerySpec → QuerySpec)：加 provider 前缀，场景 B replace 目标
 *   query.embed    (QuerySpec → VectorBatch)：需 EmbedQuery 角色；发布 query.vector@1
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { SEARCH_INPUT, QUERY_SPEC, VECTOR_BATCH, type SearchInput } from "../../contracts/contract";
import { makeQuerySpec, type QuerySpec } from "../../contracts/query";
import { makeQueryVector, type VectorBatch } from "../../contracts/vector";
import { Roles } from "../../capability/roles";
import { EmbedQueryService } from "../../capability/services";
import { resolveQueryPrefix } from "../../../src/code-index/search/instruction-prefix";

/** fact 键（P3-D5）：原始 QuerySpec（parse 发布，retrieve/assemble/rerank reads） */
export const FACT_KEY_QUERY_SPEC = "query.spec@1";
/** fact 键：查询向量（embed 发布，hit.spanScore 等需要向量相似度的步骤 reads） */
export const FACT_KEY_QUERY_VECTOR = "query.vector@1";

// ─────────────────────────────────────────────────────────────────────────────
// query.parse：Surface 输入 → QuerySpec（pinned 输入边界）
// ─────────────────────────────────────────────────────────────────────────────
export const queryParseStep: StepDeclaration<SearchInput, QuerySpec> = {
  kind: "query.parse",
  input: SEARCH_INPUT,
  output: QUERY_SPEC,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: true,
  // P3-D5：发布原始 QuerySpec（facts 不可变 ⇒ Loop 后尾部步骤读到的是原始查询，P3-D3 推论）
  publishes: [{ key: FACT_KEY_QUERY_SPEC, projection: "$." }],
  run: (input) =>
    Effect.succeed(
      makeQuerySpec({
        raw: input.query,
        pathFilters: input.pathFilters ? [...input.pathFilters] : undefined,
        limit: input.limit,
        minScore: input.minScore,
      }),
    ),
};

// ─────────────────────────────────────────────────────────────────────────────
// query.template：QuerySpec → QuerySpec（加 provider 前缀）
//
// 场景 B（替换查询预处理）：replace('query.template', 'query.hyde') 用不同变换替换。
// 复用现有 resolveQueryPrefix（设计 §1.2：成熟逻辑原样保留）。
// ─────────────────────────────────────────────────────────────────────────────
export const TemplateParams = Schema.Struct({
  provider: Schema.String,
  modelId: Schema.optional(Schema.String),
  enableLlmPrefix: Schema.optional(Schema.Boolean),
});
export type TemplateParams = Schema.Schema.Type<typeof TemplateParams>;

export const queryTemplateStep: StepDeclaration<QuerySpec, QuerySpec, TemplateParams> = {
  kind: "query.template",
  input: QUERY_SPEC,
  output: QUERY_SPEC,
  params: { schema: TemplateParams, default: { provider: "llamacpp" } },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false, // 场景 B replace 目标
  run: (input, params) =>
    Effect.succeed({
      ...input,
      text: resolveQueryPrefix(input.raw, params.provider as never, params.modelId, params.enableLlmPrefix),
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// query.embed：QuerySpec → VectorBatch（需 EmbedQuery 角色）
//
// 步骤通过 EmbedQueryService tag 获取注入的 embedder（Fold 经 ModelPool lease 注入）。
// ─────────────────────────────────────────────────────────────────────────────
export const queryEmbedStep: StepDeclaration<QuerySpec, VectorBatch, unknown, EmbedQueryService> = {
  kind: "query.embed",
  input: QUERY_SPEC,
  output: VECTOR_BATCH,
  params: { schema: Schema.Unknown, default: {} },
  requires: [Roles.EmbedQuery],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  publishes: [{ key: FACT_KEY_QUERY_VECTOR, projection: "$.vectors.0" }],
  run: (input, _params, _facts) =>
    Effect.gen(function* (_) {
      const svc = yield* _(EmbedQueryService);
      const vec = yield* _(svc.embed(input.text));
      // QuerySpec 不再内嵌（@2 清偿）：上游事实经 facts（query.spec@1）传递
      return makeQueryVector(vec, input.text, svc.fingerprint);
    }),
};
