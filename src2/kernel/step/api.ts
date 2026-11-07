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
 * Pipe 是 Step 的流式兄弟（设计 §4.3.1）：消费 Stream 产出 Stream，相邻 Pipe
 * 在 Fold 中融合（不在中间物化）；单值 ↔ Stream 必须经显式转换节点
 * （collect / fromIterable，见 ops/util）。阶段 2 落地融合与 lease 全程
 * 作用域语义（P2-D1）。
 */
import type { Effect, Stream } from "effect";
import type * as Schema from "effect/Schema";
import type { ContractDef } from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";
import type { RunFacts, PublishDecl } from "../../contracts/runfacts";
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

/** Pipe 函数签名（设计 §4.3.1；流→流，输入输出均为 Stream） */
export type PipeFn<In, Out, P, R> = (
  input: Stream.Stream<In, DomainError, R>,
  params: P,
  facts: RunFacts,
) => Stream.Stream<Out, DomainError, R>;

/** 声明种类：step（单值）或 pipe（流式，设计 §4.3.1） */
export type StepMode = "step" | "pipe";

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
  /** 声明种类（阶段 2 起区分单值/流式；缺省 "step" 保持阶段 1 声明兼容） */
  readonly mode?: StepMode;
  /**
   * 读取声明（设计 §5.5 / P3-D3）：步骤运行时经 facts.get 消费的键。
   * PlanCompiler 校验每个键在该节点之前必被发布（可达性）。
   */
  readonly reads?: ReadonlyArray<string>;
  /**
   * 发布声明（设计 §5.5 / P3-D3）：步骤成功后 Fold 按投影从输出取值写入 facts。
   * 同键重复发布 → 编译期错误；Region body/branch 内禁止 publishes。
   */
  readonly publishes?: ReadonlyArray<PublishDecl>;
  readonly run: StepFn<In, Out, P, R>;
}

/**
 * PipeDeclaration —— 流式步骤声明（设计 §4.3.1 / D18）。
 *
 * 泛型 In/Out 是元素类型；input/output 契约必须是流种类
 * （ContractDef<StreamOf<In>>，由 streamOf() 构造）。PlanCompiler 校验
 * mode==="pipe" 的声明两端都是 `.stream` 契约。
 *
 * 独立接口而非 extends StepDeclaration（run 签名不同：消费 Stream 产出 Stream）；
 * 两者经 AnyStepDeclaration union 进入 StepRegistry。builder 的 .pipe() 只接受
 * 本类型，接错 tsc 报错（设计 §2.6）。
 */
export interface PipeDeclaration<In = unknown, Out = unknown, P = unknown, R = never> {
  readonly kind: string;
  readonly mode: "pipe";
  readonly input: ContractDef<StreamOf<In>>;
  readonly output: ContractDef<StreamOf<Out>>;
  readonly params: StepParams<P>;
  readonly requires: ReadonlyArray<Role>;
  readonly onFailure: OnFailure;
  readonly emits: ReadonlyArray<string>;
  readonly defaultPinned: boolean;
  /** 读取声明（同 StepDeclaration；流式步骤可读不可发布） */
  readonly reads?: ReadonlyArray<string>;
  /** 发布声明（同 StepDeclaration；流式步骤声明了会被编译期拒绝） */
  readonly publishes?: ReadonlyArray<PublishDecl>;
  /** 方法语法（非箭头属性）：利用参数双变让具体声明可赋值给 any 擦除型 */
  run(input: Stream.Stream<In, DomainError, R>, params: P, facts: RunFacts): Stream.Stream<Out, DomainError, R>;
}

/** 擦除泛型的声明类型（StepRegistry 存储用；单值 + 流式 union） */
export type AnyStepDeclaration = StepDeclaration<any, any, any, any> | PipeDeclaration<any, any, any,any>;

/** 擦除泛型的 pipe 声明类型 */
export type AnyPipeDeclaration = PipeDeclaration<any, any, any, any>;
