/**
 * RunContext 与 Budget —— 一次请求/命令的运行时上下文（设计 §9.4）
 *
 * RunContext 持有 runId、Budget 账本和 ReportCollector。
 * Budget 追踪 calls/tokens/cost/loads（原子化消费，设计 §9.4）。
 * wall-clock 预算由 Effect.timeout 在 Surface 层包裹（不在 Ledger 内轮询）。
 */
import { randomUUID } from "node:crypto";
import { ReportCollector, makeReportCollector } from "../report/collector";
import type { RunReportPatch, RunReportBinding } from "../report/run-report";

export type BudgetKind = "wallclock" | "calls" | "tokens" | "cost" | "loads" | "iterations";

export interface BudgetLimits {
  readonly wallClockMs?: number;
  readonly calls?: number;
  readonly tokens?: number;
  readonly cost?: number;
  readonly loads?: number;
  /** 迭代次数上限（阶段 3 新增维度，Loop 每轮消费 1，设计 §9.4） */
  readonly iterations?: number;
}

export interface BudgetSnapshot {
  readonly calls: number;
  readonly tokens: number;
  readonly cost: number;
  readonly loads: number;
  readonly iterations: number;
}

export class BudgetLedger {
  private calls = 0;
  private tokens = 0;
  private cost = 0;
  private loads = 0;
  private iterations = 0;

  constructor(private readonly limits: BudgetLimits) {}

  recordCall(): void {
    this.calls += 1;
  }
  recordTokens(n: number): void {
    this.tokens += n;
  }
  recordLoad(): void {
    this.loads += 1;
  }
  recordCost(c: number): void {
    this.cost += c;
  }
  /** Loop 每轮消费 1 迭代单位（阶段 3，P3-D4；原子化：单线程 JS 语义下自增即原子） */
  recordIteration(): void {
    this.iterations += 1;
  }

  get iterationCount(): number {
    return this.iterations;
  }

  /** 某维度剩余额度（无限制返回 undefined） */
  remaining(kind: Exclude<BudgetKind, "wallclock">): number | undefined {
    const limit = this.limits[kind];
    if (limit === undefined) return undefined;
    const used =
      kind === "calls" ? this.calls
      : kind === "tokens" ? this.tokens
      : kind === "cost" ? this.cost
      : kind === "loads" ? this.loads
      : this.iterations;
    return Math.max(0, limit - used);
  }

  /** 检查非 wall-clock 预算是否耗尽（返回 null 表示未耗尽） */
  isExhausted(): Exclude<BudgetKind, "wallclock"> | null {
    if (this.limits.calls !== undefined && this.calls >= this.limits.calls) return "calls";
    if (this.limits.tokens !== undefined && this.tokens >= this.limits.tokens) return "tokens";
    if (this.limits.cost !== undefined && this.cost >= this.limits.cost) return "cost";
    if (this.limits.loads !== undefined && this.loads >= this.limits.loads) return "loads";
    if (this.limits.iterations !== undefined && this.iterations >= this.limits.iterations) return "iterations";
    return null;
  }

  snapshot(): BudgetSnapshot {
    return { calls: this.calls, tokens: this.tokens, cost: this.cost, loads: this.loads, iterations: this.iterations };
  }

  /** 摘要字符串（RunReport.control.budgetConsumed 用） */
  summary(): string {
    return `calls=${this.calls},tokens=${this.tokens},loads=${this.loads},cost=${this.cost},iterations=${this.iterations}`;
  }
}

export interface RunContext {
  readonly runId: string;
  readonly startedAt: number;
  readonly ledger: BudgetLedger;
  readonly report: ReportCollector;
}

export function makeRunContext(args: {
  planId: string;
  planVersion: number;
  planFingerprint?: string;
  patches?: ReadonlyArray<RunReportPatch>;
  bindings?: ReadonlyArray<RunReportBinding>;
  budget?: BudgetLimits;
  runId?: string;
}): RunContext {
  return {
    runId: args.runId ?? randomUUID(),
    startedAt: Date.now(),
    ledger: new BudgetLedger(args.budget ?? {}),
    report: makeReportCollector({
      planId: args.planId,
      planVersion: args.planVersion,
      planFingerprint: args.planFingerprint,
      patches: args.patches,
      bindings: args.bindings,
    }),
  };
}
