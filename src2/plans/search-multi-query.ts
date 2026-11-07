/**
 * search.multi-query —— FanOutRegion 并发多变体检索计划（设计 §12.3 / P3-D7）
 *
 * 契约链：
 *   search.input@1 → query.spec@1 → [FanOut] → hit.set@2 → hit.set@2 → hit.set@2
 *   (query.parse)                  (variants)   (hit.rerank)  (result.assemble)
 *
 * FanOut[variants]：
 *   expand:  query.expand（query.spec@1 → query.spec.array@1，规则式变体）
 *   branch:  query.embed → retrieve.hybrid（与 search.default 同 kind，自然链式）
 *   reduce:  hit.mergeRrf（branch.result@1 → hit.set@2，RRF 迁移自评测脚本）
 *   concurrency: 4（生效值 = min(声明, runMax)，P3-D7）；failureMode: collect
 *
 * 事实语义：branch 内 retrieve.hybrid reads query.spec@1（原始查询——Region 内
 * 禁 publishes，变体只走主值通道；dense 向量是变体特定的，BM25 腿用原始查询）。
 * FanOut 后的 hit.rerank reads query.spec@1——按原始意图重排（P3-D3 推论）。
 */
import { plan } from "../kernel/plan/builder";
import { SEARCH_INPUT, QUERY_SPEC, HIT_SET } from "../contracts/contract";
import { queryParseStep, queryTemplateStep, queryEmbedStep } from "../ops/query";
import { retrieveHybridStep } from "../ops/retrieve";
import { hitRerankStep, resultAssembleStep, hitMergeRrfStep } from "../ops/hit";
import { queryExpandStep } from "../ops/generate";
import type { PolicyInputs } from "./template";
import type { PlanPatch } from "../kernel/patch/schema";

export const MULTI_QUERY_DEFAULTS = {
  concurrency: 4,
  maxVariants: 4,
} as const;

/** 本模板的 Region 策略派生（P3-D8）：用户显式覆盖 FanOut 声明并发（运行期仍 min 声明/runMax）。 */
export function multiQueryPolicyPatches(inputs: PolicyInputs): ReadonlyArray<PlanPatch> {
  return inputs.concurrency !== undefined
    ? [{ op: "setPolicy", node: "variants", policy: { concurrency: inputs.concurrency } }]
    : [];
}

export const searchMultiQueryPlan = plan(SEARCH_INPUT)
  .step(queryParseStep)
  .step(queryTemplateStep, { params: { provider: "llamacpp" } })
  .fanOut({
    id: "variants",
    expand: queryExpandStep,
    expandParams: { maxVariants: MULTI_QUERY_DEFAULTS.maxVariants },
    item: QUERY_SPEC,
    branch: [queryEmbedStep, retrieveHybridStep],
    branchOutput: HIT_SET,
    reduce: hitMergeRrfStep,
    reduceParams: { k: 60 },
    output: HIT_SET,
    concurrency: MULTI_QUERY_DEFAULTS.concurrency,
    failureMode: "collect",
  })
  .step(hitRerankStep)
  .step(resultAssembleStep)
  .build({ id: "search.multi-query", version: 1 });
