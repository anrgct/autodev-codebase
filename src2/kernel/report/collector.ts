/**
 * ReportCollector —— 累积运行期指标，生成 RunReport（设计 §10.1 / §10.2）
 *
 * ReportCollector 实现 StepRecorder（Fold 通过 FoldRuntime.recorder 调用），
 * 累积 step timing、counts、control 事件。最终 toRunReport 生成结构化报告。
 *
 * 报告在成功、降级、失败、取消四种结果下都能生成（设计 §10.2）。
 */
import type { StepRecorder } from "../compiler/fold";
import type { DomainError } from "../../probes/schema-proto";
import type {
  RunReport,
  RunReportPatch,
  RunReportBinding,
  RunReportStep,
  RunReportResources,
  RunReportControl,
  RunReportArtifact,
  RunReportDistributions,
  RunReportScoreBucket,
  RunStatus,
  RunReportError,
} from "./run-report";

/** 终止决策四元组（P3-D4/CR-S09：规则/观测值/迭代次数/剩余预算） */
export interface TerminationDecision {
  readonly regionId: string;
  readonly rule: string;
  readonly observed?: string;
  readonly iterations: number;
  readonly remainingBudget?: string;
  readonly kind: "normal" | "budget";
}

/** 并发 clamp 事实（P3-D7：声明值 vs 生效值） */
export interface ConcurrencyClamp {
  readonly target: string;
  readonly declared: number;
  readonly effective: number;
}

export class ReportCollector implements StepRecorder {
  private stepStartTimes = new Map<string, number>();
  private stepTimings: RunReportStep[] = [];
  private failedNodes: string[] = [];
  private counts = { candidates: 0, hits: 0, deduped: 0, cacheSkipped: 0, failed: 0 };
  private resources: RunReportResources = { modelLoads: 0, cacheHits: 0, evictions: 0, peakConcurrency: 0 };
  private artifacts: RunReportArtifact[] = [];
  private distributions: RunReportDistributions | undefined;
  /** 阶段 3：终止决策（P3-D4）与并发 clamp（P3-D7） */
  private terminations: TerminationDecision[] = [];
  private clamps: ConcurrencyClamp[] = [];
  /** 流式节点的聚合计数与采样（阶段 2，设计 §4.3.1：只做聚合计数 + 采样） */
  private streamCounts = new Map<string, { count: number; samples: string[]; mode: "pipe" | "step" }>();
  private static readonly SAMPLE_LIMIT = 5;

  constructor(
    private readonly planId: string,
    private readonly planVersion: number,
    private readonly planFingerprint: string | undefined,
    private readonly patches: ReadonlyArray<RunReportPatch>,
    private readonly bindings: ReadonlyArray<RunReportBinding>,
  ) {}

  // ── StepRecorder 实现 ──
  stepStarted(nodeId: string): void {
    this.stepStartTimes.set(nodeId, Date.now());
  }
  stepFinished(nodeId: string, durationMs: number, acquireMs?: number): void {
    this.stepTimings.push({ nodeId, durationMs, acquireMs });
    this.stepStartTimes.delete(nodeId);
  }
  stepFailed(nodeId: string, error: DomainError): void {
    this.failedNodes.push(nodeId);
    this.counts.failed += 1;
    this.stepStartTimes.delete(nodeId);
  }

  /** 流式节点元素计数（kernel 统一 tap 调用；采样前 SAMPLE_LIMIT 个） */
  streamElement(nodeId: string, elem: unknown, mode: "pipe" | "step" = "pipe"): void {
    let entry = this.streamCounts.get(nodeId);
    if (!entry) {
      entry = { count: 0, samples: [], mode };
      this.streamCounts.set(nodeId, entry);
    }
    entry.count += 1;
    if (entry.samples.length < ReportCollector.SAMPLE_LIMIT) {
      entry.samples.push(summarizeElement(elem));
    }
  }

  // ── 业务步骤主动报告 counts（ops 步骤调用）──
  recordCandidates(n: number): void {
    this.counts.candidates += n;
  }
  recordHits(n: number): void {
    this.counts.hits += n;
  }
  recordDeduped(n: number): void {
    this.counts.deduped += n;
  }

  /**
   * 从最终 HitSet 投影 counts 与 distributions（Surface 成功路径调用）。
   * 这是 HitSet.stats 与 Hit.scoreKind 的设计消费者（设计 §10.2 counts/distributions）。
   */
  recordFinalHitset(hitset: {
    readonly hits: ReadonlyArray<{ readonly score: number; readonly scoreKind: string }>;
    readonly stats: { readonly candidates: number; readonly deduped: number };
  }): void {
    this.counts.candidates += hitset.stats.candidates;
    this.counts.hits += hitset.hits.length;
    this.counts.deduped += hitset.stats.deduped;
    this.distributions = { byScoreKind: bucketByScoreKind(hitset.hits) };
  }

  // ── ModelPool 统计注入 ──
  setResources(r: Partial<RunReportResources>): void {
    this.resources = { ...this.resources, ...r };
  }

  /** 观测峰值并发取 max（多来源接线：FanOut 分支计数 / ModelPool Semaphore 峰值，P3-D7） */
  observePeakConcurrency(n: number): void {
    if (n > this.resources.peakConcurrency) {
      this.resources = { ...this.resources, peakConcurrency: n };
    }
  }

  /** 终止决策入 control（P3-D4：四元组） */
  recordTermination(d: TerminationDecision): void {
    this.terminations.push(d);
  }

  /** 并发 clamp 事实（P3-D7：声明 vs 生效） */
  recordConcurrencyClamp(c: ConcurrencyClamp): void {
    this.clamps.push(c);
  }

  /** 是否已记录退化（BudgetExhausted 正常终止时置 true，status 不伪装 success） */
  markDegraded(): void {
    this.degraded = true;
  }
  private degraded = false;

  /** 退化标记查询（Surface 状态映射用：success → degraded） */
  get isDegraded(): boolean {
    return this.degraded;
  }

  recordArtifact(a: RunReportArtifact): void {
    this.artifacts.push(a);
  }

  /** 生成最终 RunReport */
  toRunReport(args: {
    runId: string;
    startedAt: number;
    durationMs: number;
    status: RunStatus;
    error?: RunReportError;
    control?: Partial<RunReportControl>;
  }): RunReport {
    return {
      runId: args.runId,
      planId: this.planId,
      planVersion: this.planVersion,
      planFingerprint: this.planFingerprint,
      startedAt: args.startedAt,
      durationMs: args.durationMs,
      status: args.status,
      counts: { ...this.counts },
      distributions: this.distributions,
      patches: [...this.patches],
      bindings: [...this.bindings],
      steps: this.stepTimings.map((s) => {
        const sc = this.streamCounts.get(s.nodeId);
        return sc ? { ...s, elements: sc.count, samples: sc.samples, mode: sc.mode } : s;
      }),
      resources: { ...this.resources },
      control: {
        degraded: this.counts.failed > 0 || this.degraded || (args.control?.degraded ?? false),
        cancelled: args.status === "cancelled",
        terminated: args.control?.terminated,
        budgetConsumed: args.control?.budgetConsumed,
        terminations: this.terminations.length > 0 ? this.terminations : undefined,
        concurrencyClamps: this.clamps.length > 0 ? this.clamps : undefined,
      },
      artifacts: [...this.artifacts],
      error: args.error,
    };
  }
}

/** 按 scoreKind 聚合分数分布（count/min/max/mean） */
function bucketByScoreKind(
  hits: ReadonlyArray<{ readonly score: number; readonly scoreKind: string }>,
): RunReportScoreBucket[] {
  const scoresByKind = new Map<string, number[]>();
  for (const h of hits) {
    const arr = scoresByKind.get(h.scoreKind);
    if (arr) arr.push(h.score);
    else scoresByKind.set(h.scoreKind, [h.score]);
  }
  return [...scoresByKind.entries()].map(([scoreKind, scores]) => ({
    scoreKind,
    count: scores.length,
    min: Math.min(...scores),
    max: Math.max(...scores),
    mean: scores.reduce((a, b) => a + b, 0) / scores.length,
  }));
}

/** 流元素采样摘要（不落盘完整内容，设计 §10.3 默认只记录元数据） */
function summarizeElement(elem: unknown): string {
  if (elem === null || elem === undefined) return String(elem);
  if (typeof elem !== "object") return truncate(String(elem));
  const e = elem as Record<string, any>;
  // FileEvent：added/changed/removed + 路径
  if (e["source"]?.relPath !== undefined && e["change"] !== undefined) {
    return `${e["change"]} ${e["source"].relPath}`;
  }
  // EmbeddedChunkBatch：文件批 + chunk 数 + 维度
  if (e["batch"]?.source?.relPath !== undefined) {
    const b = e["batch"];
    const dim = e["embeddings"]?.[0]?.length;
    return `file-batch ${b.source.relPath} chunks=${b.chunks?.length ?? 0}${dim ? ` dim=${dim}` : ""}`;
  }
  // ChunkBatch：文件批 + chunk 数
  if (e["chunks"] !== undefined && e["source"]?.relPath !== undefined) {
    return `file-batch ${e["source"].relPath} chunks=${e["chunks"].length}`;
  }
  try {
    return truncate(JSON.stringify(elem));
  } catch {
    return "[unserializable]";
  }
}

function truncate(s: string): string {
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

export function makeReportCollector(args: {
  planId: string;
  planVersion: number;
  planFingerprint?: string;
  patches?: ReadonlyArray<RunReportPatch>;
  bindings?: ReadonlyArray<RunReportBinding>;
}): ReportCollector {
  return new ReportCollector(
    args.planId,
    args.planVersion,
    args.planFingerprint,
    args.patches ?? [],
    args.bindings ?? [],
  );
}
