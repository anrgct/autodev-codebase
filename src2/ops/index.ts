/**
 * ops/ —— 所有领域步骤声明（设计 §12.1）
 *
 * Surface 通过 makeDefaultStepRegistry() 注册全部步骤到 StepRegistry。
 */
export { queryParseStep, queryTemplateStep, queryEmbedStep } from "./query";
export { retrieveHybridStep } from "./retrieve";
export { hitRerankStep, hitSpanScoreStep, resultAssembleStep, hitMergeRrfStep } from "./hit";
export { enumerateStep, watchStep, pruneStep } from "./corpus";
export { parseStep, embedStep, storeStep, markCompleteStep } from "./index-ops";
export { collectStepFor, fromIterableStepFor } from "./util";
