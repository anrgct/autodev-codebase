/**
 * generate 域步骤：summarize / rewrite / expand（设计 §12.2 / §12.3 / P3-D6）
 *
 *   generate.summarize  hit.set@2 → summary.context@1（需 Generate + reads query.spec@1）
 *   query.rewrite       summary.context@1 → query.spec@1（需 Generate）
 *   query.expand        query.spec@1 → query.spec.array@1（规则式先行，
 *                       Generate 驱动视需求——multi-query 无场景字母验收，
 *                       交付口径是"可通过配置运行"）
 *
 * prompt 构造在步骤内（领域语义），completion 调用经 GenerateService（后端无关）。
 */
import { Effect, Schema } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { HIT_SET, QUERY_SPEC } from "../../contracts/contract";
import { arrayOf } from "../../contracts/contract";
import { SUMMARY_CONTEXT } from "../../contracts/two-hop";
import type { SummaryContext } from "../../contracts/two-hop";
import type { HitSet } from "../../contracts/hit";
import type { QuerySpec } from "../../contracts/query";
import { makeQuerySpec } from "../../contracts/query";
import { Roles } from "../../capability/roles";
import { GenerateService } from "../../capability/services";
import { FACT_KEY_QUERY_SPEC } from "../query";

// ─────────────────────────────────────────────────────────────────────────────
// generate.summarize：HitSet → SummaryContext
// ─────────────────────────────────────────────────────────────────────────────

export const SummarizeParams = Schema.Struct({
  /** 参与摘要的 top 命中数 */
  topK: Schema.Number,
  /** 每个命中参与 prompt 的最大字符数 */
  maxChars: Schema.Number,
});
export type SummarizeParams = Schema.Schema.Type<typeof SummarizeParams>;

export const generateSummarizeStep: StepDeclaration<HitSet, SummaryContext, SummarizeParams, GenerateService> = {
  kind: "generate.summarize",
  input: HIT_SET,
  output: SUMMARY_CONTEXT,
  params: { schema: SummarizeParams, default: { topK: 5, maxChars: 1200 } },
  requires: [Roles.Generate],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  reads: [FACT_KEY_QUERY_SPEC], // SummaryContext 内嵌原查询（P3-D2 复合契约）
  run: (input, params, facts) =>
    Effect.gen(function* (_) {
      const gen = yield* _(GenerateService);
      const originalQuery = facts.get(FACT_KEY_QUERY_SPEC) as QuerySpec;
      // 命中截断拼接（语义参考评测脚本 contextPassages 拼接，hotpotqa-eval.ts）
      const contexts = input.hits.slice(0, params.topK).map((h) => {
        const text = h.codeChunk.length > params.maxChars
          ? `${h.codeChunk.slice(0, params.maxChars)}...`
          : h.codeChunk;
        return `[${h.span.source.relPath}:${h.span.startLine}-${h.span.endLine}]\n${text}`;
      });
      const summaryText = yield* _(
        gen.complete([
          {
            role: "system",
            content:
              "You are a search query rewriting assistant. Summarize the retrieved code " +
              "snippets into a compact context that captures the entities and concepts " +
              "most relevant to finding additional documents for the user's question. " +
              "Respond with the context text only, no preamble.",
          },
          {
            role: "user",
            content:
              `User question: ${originalQuery.raw}\n\n` +
              `Retrieved snippets:\n\n${contexts.join("\n---\n")}`,
          },
        ]),
      );
      return { originalQuery, summaryText };
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// query.rewrite：SummaryContext → QuerySpec
// ─────────────────────────────────────────────────────────────────────────────

export const queryRewriteStep: StepDeclaration<SummaryContext, QuerySpec, unknown, GenerateService> = {
  kind: "query.rewrite",
  input: SUMMARY_CONTEXT,
  output: QUERY_SPEC,
  params: { schema: Schema.Unknown, default: {} },
  requires: [Roles.Generate],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) =>
    Effect.gen(function* (_) {
      const gen = yield* _(GenerateService);
      const ctx = input;
      const rewritten = yield* _(
        gen.complete([
          {
            role: "system",
            content:
              "Rewrite the search query to find documents missed by the first retrieval. " +
              "Use the entities and concepts from the context. Respond with the rewritten " +
              "query text only, one line, no quotes, no explanation.",
          },
          {
            role: "user",
            content: `Original query: ${ctx.originalQuery.raw}\n\nContext:\n${ctx.summaryText}`,
          },
        ]),
      );
      // 改写继承原查询的过滤参数（pathFilters/limit/minScore——检索约束不随轮变化）
      const cleaned = rewritten.replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 500);
      // LLM 可能返回空串（thinking 截断/模型异常）：回退原查询。空串会嵌入出
      // 空向量，在 store 维度对账处硬失败（两跳空查询事故的上游根因）
      if (cleaned.length === 0) return ctx.originalQuery;
      return makeQuerySpec({
        raw: cleaned,
        pathFilters: ctx.originalQuery.pathFilters ? [...ctx.originalQuery.pathFilters] : undefined,
        limit: ctx.originalQuery.limit,
        minScore: ctx.originalQuery.minScore,
      });
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// query.expand：QuerySpec → QuerySpec[]（规则式先行，无模型依赖）
// ─────────────────────────────────────────────────────────────────────────────

export const ExpandParams = Schema.Struct({
  /** 最大变体数（含原始查询） */
  maxVariants: Schema.Number,
});
export type ExpandParams = Schema.Schema.Type<typeof ExpandParams>;

/**
 * 规则式变体（阶段 3 交付口径"可通过配置运行"；Generate 驱动视需求再扩展）：
 *   1. 原始查询（分号分隔多主题时拆分）
 *   2. 去除通用提问词后的关键词形
 *   3. 连字符/空格规范化形
 * 变体去重、截断到 maxVariants。
 */
export const queryExpandStep: StepDeclaration<QuerySpec, ReadonlyArray<QuerySpec>, ExpandParams> = {
  kind: "query.expand",
  input: QUERY_SPEC,
  output: arrayOf(QUERY_SPEC),
  params: { schema: ExpandParams, default: { maxVariants: 4 } },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input, params) =>
    Effect.succeed(expandVariants(input, params.maxVariants)),
};

const GENERIC_WORDS = /^(how|what|why|where|which|does|is|are|the|a|an|to|of|for|in|on|about|find|show|tell|me|please)\b\s*/gi;

export function expandVariants(q: QuerySpec, maxVariants: number): ReadonlyArray<QuerySpec> {
  const mk = (raw: string): QuerySpec =>
    makeQuerySpec({
      raw,
      pathFilters: q.pathFilters ? [...q.pathFilters] : undefined,
      limit: q.limit,
      minScore: q.minScore,
    });
  const variants: QuerySpec[] = [mk(q.raw)];
  // 分号/多主题拆分
  for (const part of q.raw.split(/[;；]/).map((s) => s.trim()).filter((s) => s.length > 2)) {
    if (part.toLowerCase() !== q.raw.toLowerCase()) variants.push(mk(part));
  }
  // 关键词形（去通用提问词）
  const keywordForm = q.raw.replace(GENERIC_WORDS, "").replace(/\s+/g, " ").trim();
  if (keywordForm.length > 2 && keywordForm.toLowerCase() !== q.raw.toLowerCase()) {
    variants.push(mk(keywordForm));
  }
  // 连字符规范化形（"user-auth" ↔ "user auth"）
  const hyphenForm = q.raw.includes("-")
    ? q.raw.replace(/-/g, " ").replace(/\s+/g, " ").trim()
    : q.raw.replace(/\b(\w+) (\w+)\b/g, "$1-$2");
  if (hyphenForm.toLowerCase() !== q.raw.toLowerCase() && hyphenForm.length > 2) {
    variants.push(mk(hyphenForm));
  }
  // 去重（raw 忽略大小写）+ 截断
  const seen = new Set<string>();
  return variants
    .filter((v) => {
      const k = v.raw.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, Math.max(1, maxVariants));
}
