/**
 * Step 与 Pipe 的核心签名（设计 §4.3 / §4.3.1 / D20）
 *
 * Step 签名：(input, params, facts) => Effect<Out, DomainError, Requirements>
 *   - input：上游节点的输出值（主值通道，走 Sequence 左折叠）
 *   - params：已通过步骤 Schema 校验的参数
 *   - facts：跨步骤只读事实表（阶段 1 恒空，§5.5）
 *   - Requirements：Effect Context 需求（能力服务 tag，由 Fold 经 ModelPool lease 注入）
 *
 * 步骤只读取输入、已验证参数、声明过的 RunFacts 和注入的能力服务。
 * 它不能读取全局配置、自行决定全局并发、访问 ModelPool 或管理资源（设计 §4.3 / D9）。
 *
 * Pipe 是 Step 的流式兄弟（设计 §4.3.1），阶段 1 只固定类型，不实现步骤；
 * 融合与背压语义随索引领域在阶段 2 落地。
 */
import type { Effect } from "effect";
import type { Stream } from "effect";
import type * as Schema from "effect/Schema";
import type { ContractDef } from "../../contracts/contract";
import type { RunFacts } from "../../contracts/runfacts";
import type { DomainError } from "../../probes/schema-proto";
import type { Role } from "../../capability/roles";

// ─────────────────────────────────────────────────────────────────────────────
// 失败策略（设计 §9.2）
//   fail：失败终止当前作用域
//   degrade：跳过步骤并直通输入（仅 T->T 同型步骤）
//   substitute：切换到备用角色/Profile 后重试一次
// ─────────────────────────────────────────────────────────────────────────────
export type OnFailure = "fail" | "degrade" | "substitute";

/** 步骤参数声明：Schema（校验）+ 默认值 */
export interface StepParams<P> {
  readonly schema: Schema.Schema<P>;
  readonly default: P;
}

/** Step 函数签名（设计 §4.3） */
export type StepFn<In, Out, P, R> = (
  input: In,
  params: P,
  facts: RunFacts,
) => Effect.Effect<Out, DomainError, R>;

/** Pipe 函数签名（设计 §4.3.1，阶段 1 占位） */
export type PipeFn<In, Out, P, R> = (
  input: Stream.Stream<In, DomainError, R>,
  params: P,
  facts: RunFacts,
) => Stream.Stream<Out, DomainError, R>;

// ─────────────────────────────────────────────────────────────────────────────
// StepDeclaration：步骤的完整声明（注册到 StepRegistry）
//
// 泛型：
//   In/Out —— 输入输出值类型（builder 类型累积用）
//   P      —— 参数类型（步骤实现用，序列化后擦除为 unknown）
//   R      —— Effect Context 需求（能力服务 tag）
// ─────────────────────────────────────────────────────────────────────────────
export interface StepDeclaration<In = unknown, Out = unknown, P = unknown, R = never> {
  /** StepRegistry 中的实现标识（如 "query.embed"） */
  readonly kind: string;
  readonly input: ContractDef<In>;
  readonly output: ContractDef<Out>;
  readonly params: StepParams<P>;
  /** 该步骤需要的能力角色（Fold 据此通过 ModelPool 获取 lease） */
  readonly requires: ReadonlyArray<Role>;
  readonly onFailure: OnFailure;
  /** 可导出的 artifact 名称 */
  readonly emits: ReadonlyArray<string>;
  /** 模板中是否默认禁止 remove/replace */
  readonly defaultPinned: boolean;
  readonly run: StepFn<In, Out, P, R>;
}

/** 擦除泛型的声明类型（StepRegistry 存储用） */
export type AnyStepDeclaration = StepDeclaration<any, any, any, any>;
