/**
 * search.two-hop —— LoopRegion 驱动的两跳搜索计划（设计 §12.2 / P3-D2 / P3-D8）
 *
 * 契约链：
 *   search.input@1 → query.spec@1 → [Loop] → hit.set@2 → hit.set@2 → hit.set@2
 *   (query.parse)                  (multi-hop)  (hit.rerank)  (result.assemble)
 *
 * Loop[multi-hop]（State = twohop.state@1，字段契约见 contracts/two-hop.ts）：
 *   init:  twohop.init（query.spec@1 → State）
 *   body:  query.embed → retrieve.hybrid → generate.summarize → query.rewrite → twohop.mergeState
 *          （每节点经 focus 与 State 交互——body 内 query.embed / retrieve.hybrid 与
 *            search.default 注册的是同一 StepRegistry kind，D19/CR-S12 复用断言）
 *   terminate: hopLimit 3（policy 可覆盖）+ gainBelow 0.1（观测 $.lastGain）
 *   project:   $.accumulatedHits → hit.set@2
 *
 * body 比设计 §12.2 多 query.embed：retrieve.hybrid 输入契约是 vector.batch@2，
 * 嵌入必须显式成步（修订记录 ④）。
 *
 * 事实语义（P3-D3/P3-D5）：query.parse 发布 query.spec@1；Loop 后的 hit.rerank/
 * result.assemble reads 它——facts 不可变 ⇒ 重排按用户原始意图打分（推论）。
 */
import { plan } from "../kernel/plan/builder";
import { SEARCH_INPUT, QUERY_SPEC, HIT_SET } from "../contracts/contract";
import { TWO_HOP_STATE, TWO_HOP_STATE_FIELDS } from "../contracts/two-hop";
import { queryParseStep, queryTemplateStep, queryEmbedStep } from "../ops/query";
import { retrieveHybridStep } from "../ops/retrieve";
import { hitRerankStep, resultAssembleStep } from "../ops/hit";
import { generateSummarizeStep, queryRewriteStep } from "../ops/generate";
import { twoHopInitStep, twoHopMergeStateStep } from "../ops/two-hop";
import type { PolicyInputs } from "./template";
import type { PlanPatch } from "../kernel/patch/schema";
import { terminateRulePath } from "../kernel/patch/path";

export const TWO_HOP_DEFAULTS = {
  maxIterations: 3,
  gainThreshold: 0.1,
  /**
   * enoughHits 阈值 = 2 × 单跳产出。累积口径下该值必须严格大于 limit，否则第 1 轮
   * （accumulatedHits === 本轮命中 ≈ limit）就触发，循环退化成单跳（修复前的 10 即是此病）。
   * 40 对应 StoreRead 的 DEFAULT_LIMIT=20；实际运行由 twoHopPolicyPatches 按
   * 归一化 limit 派生覆盖（见下），此默认仅用于直接跑模板的场景（测试/脚本）。
   */
  enoughHitsThreshold: 2 * 20,
} as const;

/**
 * 本模板的 Region 策略派生（P3-D8：Surface 只提供归一化输入，不涉 Region 语义）。
 *
 * enoughHits 阈值随实际检索规模派生（2 × 单跳产出）：第 1 轮命中 ≈ limit
 * （hybrid RRF 的 BM25 追加波把上界抬到 ~1.46×limit）永远达不到 2×limit，
 * 所以第 1 轮不会误终止；累计达两倍单跳产出后由 enoughHits 规则停止。
 */
export function twoHopPolicyPatches(inputs: PolicyInputs): ReadonlyArray<PlanPatch> {
  const patches: PlanPatch[] = [];
  if (inputs.effectiveLimit !== undefined) {
    patches.push({
      op: "setPolicy",
      node: "multi-hop",
      policy: { enoughHitsThreshold: inputs.effectiveLimit * 2 },
    });
  }
  if (inputs.maxIterations !== undefined) {
    patches.push({ op: "setPolicy", node: "multi-hop", policy: { maxIterations: inputs.maxIterations } });
  }
  if (inputs.gainThreshold !== undefined) {
    patches.push({ op: "setPolicy", node: "multi-hop", policy: { gainThreshold: inputs.gainThreshold } });
  }
  // 关闭终止规则：终止规则不是节点，走 <region>:terminate/<kind> 寻址（仅 remove）。
  // hopLimit 不可关——removeTerminationRule 会在 patch 层拒绝。
  for (const kind of inputs.disableRules ?? []) {
    patches.push({ op: "remove", node: terminateRulePath("multi-hop", kind) });
  }
  return patches;
}

export const searchTwoHopPlan = plan(SEARCH_INPUT)
  .step(queryParseStep)
  .step(queryTemplateStep, { params: { provider: "llamacpp" } })
  .loop({
    id: "multi-hop",
    init: twoHopInitStep,
    state: TWO_HOP_STATE,
    fields: TWO_HOP_STATE_FIELDS,
    body: [queryEmbedStep, retrieveHybridStep, generateSummarizeStep, queryRewriteStep, twoHopMergeStateStep],
    focus: [
      { node: "query.embed", read: "$.currentQuery", write: "$.currentVector" },
      { node: "retrieve.hybrid", read: "$.currentVector", write: "$.currentHits" },
      { node: "generate.summarize", read: "$.currentHits", write: "$.currentSummary" },
      { node: "query.rewrite", read: "$.currentSummary", write: "$.rewrittenQuery" },
      { node: "twohop.mergeState", read: "$.", write: "$." },
    ],
    terminate: [
      { kind: "hopLimit", maxIterations: TWO_HOP_DEFAULTS.maxIterations },
      { kind: "gainBelow", threshold: TWO_HOP_DEFAULTS.gainThreshold, path: "$.lastGain" },
      { kind: "enoughHits", threshold: TWO_HOP_DEFAULTS.enoughHitsThreshold, path: "$.accumulatedHits" },
    ],
    project: { read: "$.accumulatedHits" },
    output: HIT_SET,
  })
  .step(hitRerankStep)
  .step(resultAssembleStep)
  .build({ id: "search.two-hop", version: 1 });
