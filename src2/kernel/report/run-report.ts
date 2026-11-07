/**
 * RunReport V2 —— 阶段 1 扩展版 RunReport（设计 §10.2 / 约束 #6）
 *
 * 在 phase0 第一版（identity/timing/counts + error）基础上扩展：
 *   patches / bindings / steps / resources / control / artifacts
 *
 * 报告必须在成功、降级、失败和取消四种结果下都能生成（设计 §10.2）。
 * 敏感配置值和 API key 永远不进入报告。
 */
import { Schema } from "effect";

export const RunStatus = Schema.Literal("success", "degraded", "failed", "cancelled");
export type RunStatus = Schema.Schema.Type<typeof RunStatus>;

export const RunReportCounts = Schema.Struct({
  candidates: Schema.Number,
  hits: Schema.Number,
  deduped: Schema.Number,
  cacheSkipped: Schema.Number,
  failed: Schema.Number,
});
export type RunReportCounts = Schema.Schema.Type<typeof RunReportCounts>;

/** 按 scoreKind 分桶的分数分布（设计 §10.2 distributions 的最小形态；文件分布后续按需扩展） */
export const RunReportScoreBucket = Schema.Struct({
  scoreKind: Schema.String,
  count: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
  mean: Schema.Number,
});
export type RunReportScoreBucket = Schema.Schema.Type<typeof RunReportScoreBucket>;

export const RunReportDistributions = Schema.Struct({
  byScoreKind: Schema.Array(RunReportScoreBucket),
});
export type RunReportDistributions = Schema.Schema.Type<typeof RunReportDistributions>;

export const RunReportError = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
});
export type RunReportError = Schema.Schema.Type<typeof RunReportError>;

export const RunReportPatch = Schema.Struct({
  op: Schema.String,
  node: Schema.optional(Schema.String),
});
export type RunReportPatch = Schema.Schema.Type<typeof RunReportPatch>;

export const RunReportBinding = Schema.Struct({
  role: Schema.String,
  profile: Schema.String,
  backend: Schema.String,
  deviceClass: Schema.optional(Schema.String),
  dimension: Schema.optional(Schema.Number),
});
export type RunReportBinding = Schema.Schema.Type<typeof RunReportBinding>;

export const RunReportStep = Schema.Struct({
  nodeId: Schema.String,
  durationMs: Schema.Number,
  /** 能力租约获取（含模型加载）耗时；无角色需求的步骤为 undefined */
  acquireMs: Schema.optional(Schema.Number),
  /** 流式节点处理的元素数（阶段 2，设计 §4.3.1 聚合计数；单值步骤缺省） */
  elements: Schema.optional(Schema.Number),
  /** 流式节点的前 N 个元素采样（设计 §4.3.1：逐元素 provenance 必须采样，不逐条累积） */
  samples: Schema.optional(Schema.Array(Schema.String)),
  /** 节点种类（step / pipe；阶段 2 起流式节点标记 pipe） */
  mode: Schema.optional(Schema.String),
});
export type RunReportStep = Schema.Schema.Type<typeof RunReportStep>;

export const RunReportResources = Schema.Struct({
  modelLoads: Schema.Number,
  cacheHits: Schema.Number,
  evictions: Schema.Number,
  peakConcurrency: Schema.Number,
});
export type RunReportResources = Schema.Schema.Type<typeof RunReportResources>;

export const RunReportControl = Schema.Struct({
  degraded: Schema.Boolean,
  cancelled: Schema.Boolean,
  terminated: Schema.optional(Schema.String),
  budgetConsumed: Schema.optional(Schema.String),
  /**
   * 终止决策记录（阶段 3，P3-D4/CR-S09）：每次 Loop 终止的四元组
   * （命中规则/观测值/迭代次数/剩余预算）+ BudgetExhausted 退化终止。
   */
  terminations: Schema.optional(
    Schema.Array(
      Schema.Struct({
        regionId: Schema.String,
        rule: Schema.String,
        observed: Schema.optional(Schema.String),
        iterations: Schema.Number,
        remainingBudget: Schema.optional(Schema.String),
        /** normal = 规则命中；budget = BudgetExhausted 正常终止（可追溯退化） */
        kind: Schema.Literal("normal", "budget"),
      }),
    ),
  ),
  /** 并发 clamp 事实（P3-D7：声明值 vs 生效值，副作用前可诊断） */
  concurrencyClamps: Schema.optional(
    Schema.Array(
      Schema.Struct({
        target: Schema.String,
        declared: Schema.Number,
        effective: Schema.Number,
      }),
    ),
  ),
});
export type RunReportControl = Schema.Schema.Type<typeof RunReportControl>;

export const RunReportArtifact = Schema.Struct({
  name: Schema.String,
  schemaId: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  location: Schema.optional(Schema.String),
  /** 内容（仅 --trace-content 显式允许时写入，§10.3；缺省仅元数据） */
  content: Schema.optional(Schema.String),
});
export type RunReportArtifact = Schema.Schema.Type<typeof RunReportArtifact>;

export const RunReport = Schema.Struct({
  // identity
  runId: Schema.String,
  planId: Schema.String,
  planVersion: Schema.Number,
  planFingerprint: Schema.optional(Schema.String),
  codeVersion: Schema.optional(Schema.String),
  // timing
  startedAt: Schema.Number,
  durationMs: Schema.Number,
  // status
  status: RunStatus,
  // counts
  counts: RunReportCounts,
  // distributions（成功路径由最终 HitSet 投影；失败/取消时缺省）
  distributions: Schema.optional(RunReportDistributions),
  // 扩展（阶段 1）
  patches: Schema.Array(RunReportPatch),
  bindings: Schema.Array(RunReportBinding),
  steps: Schema.Array(RunReportStep),
  resources: RunReportResources,
  control: RunReportControl,
  artifacts: Schema.Array(RunReportArtifact),
  // error（失败/取消时）
  error: Schema.optional(RunReportError),
});
export type RunReport = Schema.Schema.Type<typeof RunReport>;
