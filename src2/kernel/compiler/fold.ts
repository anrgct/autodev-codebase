/**
 * Fold —— CompiledPlan 执行入口（设计 §6.5 / D9 / §4.3.1；阶段 3 拆分）
 *
 * 阶段 3（Wave 3）起执行机制拆至 exec.ts：
 *   - runUnits：CompiledUnit 树线性执行（步骤 + 流段 + Region 递归）
 *   - runRegion：Loop / FanOut / SubPlan 执行器（P3-D1 / P3-D4 / P3-D7）
 *
 * 本文件保留 FoldRuntime / StepRecorder 契约与 foldPlan 薄封装
 * （阶段 1-2 消费方导入不变）。
 *
 * 单值步骤执行语义（exec.runStep）：
 *   1. 建立 Step scope
 *   2. 通过 ModelPool 获取所需能力租约（D9：步骤不直接访问 ModelPool；
 *      实例调用经 Semaphore 互斥，P3-D7）
 *   3. lease.model 包装成 Service，Effect.provideService 注入
 *   4. 执行步骤（含 facts 只读视图注入）
 *   5. 记录计数与 timing（StepRecorder）
 *   6. Step scope 关闭 → lease 自动归还（引用计数 -1）
 *   7. 输出传给下一节点；publishes 步骤成功后统一发布（P3-D3）
 *
 * 流段语义（P2-D1）：lease 作用域 = 流消费全程，融合执行，采样报告。
 */
import { Effect, Scope, Context } from "effect";
import { ROOT_LAYER } from "../../contracts/runfacts";
import type { DomainError } from "../../probes/schema-proto";
import type { CompiledPlan } from "./types";
import type { FactsLayer } from "../../contracts/runfacts";
import type { ModelPool } from "../../capability/pool/model-pool";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";
import type { BudgetLedger } from "../runtime/run-context";
import {
  StoreReadService,
  StoreWriteService,
} from "../../capability/services";
import { runUnits, DEFAULT_RUN_MAX_CONCURRENCY } from "./exec";

// ─────────────────────────────────────────────────────────────────────────────
// FoldRuntime：执行所需运行时依赖
// ─────────────────────────────────────────────────────────────────────────────

/** 步骤执行记录器（ReportCollector 实现它） */
export interface StepRecorder {
  readonly stepStarted?: (nodeId: string) => void;
  /** acquireMs：能力租约获取（含模型加载）耗时，设计 §10.2 要求 timing 覆盖模型加载 */
  readonly stepFinished?: (nodeId: string, durationMs: number, acquireMs?: number) => void;
  readonly stepFailed?: (nodeId: string, error: DomainError) => void;
  /**
   * 流式节点的元素计数（kernel 统一 tap 插入，设计 §4.3.1 流式报告采样语义）。
   * 进度事件（Wave 7）也经此出口：Surface 提供回调即可做日志级进度。
   */
  readonly streamElement?: (nodeId: string, elem: unknown) => void;
}

export interface FoldRuntime {
  readonly modelPool: ModelPool;
  readonly profileTable: ProfileTable;
  readonly backendRegistry: BackendRegistry;
  /** 进程级 StoreRead 服务（无模型，不走 ModelPool；search 路径） */
  readonly storeRead?: Context.Tag.Service<typeof StoreReadService>;
  /** 进程级 StoreWrite 服务（无模型，不走 ModelPool；index 路径） */
  readonly storeWrite?: Context.Tag.Service<typeof StoreWriteService>;
  readonly recorder?: StepRecorder;
  /**
   * 初始 facts 层（阶段 3）：SubPlan 执行器注入父链（imports 投影后的层）；
   * 缺省为根层（无预发布事实）。
   */
  readonly initialFacts?: FactsLayer;
  /**
   * Run 级并发上限（阶段 3，P3-D7 runMax，默认 8）。
   * 语义：每层 clamp、不嵌套计费——FanOut 分支 fiber 占本层名额，
   * 分支内元素任务占下一层名额，两层独立计数（禁做全局信号量，死锁论证见 P3-D7）。
   */
  readonly maxConcurrency?: number;
  /** 预算账本（阶段 3：iterations 维度；BudgetExhausted 正常终止判定） */
  readonly ledger?: BudgetLedger;
  /** trace-content：显式允许 artifact 内容落盘（§10.3；缺省仅元数据） */
  readonly traceContent?: boolean;
}

export { DEFAULT_RUN_MAX_CONCURRENCY };

// ─────────────────────────────────────────────────────────────────────────────
// foldPlan：主入口（左折叠）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 CompiledPlan 折叠为单个 Effect。
 * 输入值依次流经每个 compiled unit（步骤或 Region），输出最终结果。
 * scope 保证所有 lease 归还（单值步骤 per-step；流段全程；Region 取消传播）。
 */
export function foldPlan<I, O>(
  compiled: CompiledPlan,
  input: I,
  runtime: FoldRuntime,
): Effect.Effect<O, DomainError, Scope.Scope> {
  return runUnits(compiled.compiledSteps, input, {
    runtime,
    layer: runtime.initialFacts ?? ROOT_LAYER,
    prefix: "",
  }) as Effect.Effect<O, DomainError, Scope.Scope>;
}
