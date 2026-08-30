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

export type BudgetKind = "wallclock" | "calls" | "tokens" | "cost" | "loads";

export interface BudgetLimits {
  readonly wallClockMs?: number;
  readonly calls?: number;
  readonly tokens?: number;
  readonly cost?: number;
  readonly loads?: number;
}

export interface BudgetSnapshot {
  readonly calls: number;
  readonly tokens: number;
  readonly cost: number;
  readonly loads: number;
}

export class BudgetLedger {
  private calls = 0;
  private tokens = 0;
  private cost = 0;
  private loads = 0;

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

  /** 检查非 wall-clock 预算是否耗尽（返回 null 表示未耗尽） */
  isExhausted(): Exclude<BudgetKind, "wallclock"> | null {
    if (this.limits.calls !== undefined && this.calls >= this.limits.calls) return "calls";
    if (this.limits.tokens !== undefined && this.tokens >= this.limits.tokens) return "tokens";
    if (this.limits.cost !== undefined && this.cost >= this.limits.cost) return "cost";
    if (this.limits.loads !== undefined && this.loads >= this.limits.loads) return "loads";
    return null;
  }

  snapshot(): BudgetSnapshot {
    return { calls: this.calls, tokens: this.tokens, cost: this.cost, loads: this.loads };
  }

  /** 摘要字符串（RunReport.control.budgetConsumed 用） */
  summary(): string {
    return `calls=${this.calls},tokens=${this.tokens},loads=${this.loads},cost=${this.cost}`;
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
