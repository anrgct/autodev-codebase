/**
 * search.default —— 单跳搜索的默认线性计划（设计 §12.1 / §5.4）
 *
 * 契约链：search.input@1 → query.spec@1 → query.spec@1 → vector.batch@1 → hit.set@1 → hit.set@1 → hit.set@1
 *
 *   query.parse → query.template → query.embed → retrieve.hybrid → hit.rerank → result.assemble
 *
 * hit.spanScore 不在默认 Plan 中（demo highlighterEnabled=false）。
 * 需要 highlight 时通过 patch insertAfter 添加（阶段 4 落地 provider，CR-S12）。
 *
 * Plan 的 params 是代码内置默认；Surface 通过 patch（setParams）按实际配置覆盖。
 */
import { plan } from "../kernel/plan/builder";
import { SEARCH_INPUT, HIT_SET } from "../contracts/contract";
import { queryParseStep, queryTemplateStep, queryEmbedStep } from "../ops/query";
import { retrieveHybridStep } from "../ops/retrieve";
import { hitRerankStep, resultAssembleStep } from "../ops/hit";

export const searchDefaultPlan = plan(SEARCH_INPUT)
  .step(queryParseStep)
  .step(queryTemplateStep, {
    params: { provider: "llamacpp" }, // demo 默认；Surface 按配置 patch 覆盖
  })
  .step(queryEmbedStep)
  .step(retrieveHybridStep, {
    params: { workspaceId: "default", hybridEnabled: true, denseWeight: 1.0, sparseWeight: 0.3 },
  })
  .step(hitRerankStep)
  .step(resultAssembleStep)
  .build({ id: "search.default", version: 1 });
