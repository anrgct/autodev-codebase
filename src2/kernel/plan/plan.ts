/**
 * Plan —— 一次可执行流程的完整描述（设计 §4.1 / D1）
 *
 * Plan 是可检查、可解释的纯数据；不持有模型、连接、缓存句柄、Fiber 或 span。
 * Effect 是 Plan 编译后的执行形式（D1：描述与执行分离）。
 *
 * 编译后的 Plan 有稳定指纹（设计 §4.1），用于 RunReport、缓存键和问题复现。
 */
import type { ContractDef } from "../../contracts/contract";
import type { Sequence } from "./sequence";

/** 运行策略（设计 §11.2 plans.policy） */
export interface PlanPolicy {
  /** Region 并发上限（阶段 1 线性 Sequence，恒为 1；FanOut 在阶段 3 用） */
  readonly concurrency: number;
  /** wall-clock 预算（毫秒），超出抛 BudgetExhausted */
  readonly budgetWallClockMs?: number;
}

export const DEFAULT_PLAN_POLICY: PlanPolicy = {
  concurrency: 1,
};

export interface Plan<I = unknown, O = unknown> {
  /** Plan 标识（如 "search.default"） */
  readonly id: string;
  readonly version: number;
  readonly input: ContractDef<I>;
  readonly output: ContractDef<O>;
  readonly body: Sequence;
  readonly defaults: PlanPolicy;
}

/** 构造 Plan（builder.build 用） */
export function makePlan<I, O>(args: {
  id: string;
  version: number;
  input: ContractDef<I>;
  output: ContractDef<O>;
  body: Sequence;
  defaults?: PlanPolicy;
}): Plan<I, O> {
  return {
    id: args.id,
    version: args.version,
    input: args.input,
    output: args.output,
    body: args.body,
    defaults: args.defaults ?? DEFAULT_PLAN_POLICY,
  };
}
