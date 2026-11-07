/**
 * PlanBuilder —— 类型安全的内置模板构建器（设计 §6.1 / D2 / D18）
 *
 * 用法（设计 §6.1 示例）：
 *   const searchDefault = plan(SEARCH_INPUT)
 *     .step(parseQuery)
 *     .step(applyQueryTemplate)
 *     ...
 *     .build({ id: "search.default" })
 *
 * 类型累积：每个 .step(decl) 要求 decl 的输入类型 === 当前累积输出类型（Acc），
 * 不匹配则 tsc 报错（设计 §2.6：内置模板连接错误由 tsc 捕获）。
 * builder 的输出是唯一 Plan 表示，不另外维护手写执行代码。
 *
 * 阶段 2（D18）：.pipe(decl) 追加流式步骤，Acc 为流种类（StreamOf<T>）时可用；
 * 单值 ↔ 流之间经 .step(collect/fromIterable) 显式转换。
 *   const indexBuild = plan(INDEX_INPUT)
 *     .step(enumerate)            // 值 → Stream<FileEvent>
 *     .pipe(prune)                // Stream<FileEvent> → Stream<FileEvent>
 *     .pipe(parse)                // → Stream<Chunk>
 *     .step(store)                // Stream<Chunk> → 值（终结消费）
 *     .build({ id: "index.build" })
 */
import type { ContractDef, ContractRef } from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";
import type { StepDeclaration, PipeDeclaration, AnyStepDeclaration } from "../step/api";
import { isStepNode, makeStepNode, type PlanNode, type StepNode } from "../step/node";
import { stepSequence } from "./sequence";
import { makePlan, type Plan, type PlanPolicy } from "./plan";
import {
  isRegionNode,
  type FailureMode,
  type FanOutRegion,
  type FocusBinding,
  type LoopBudget,
  type LoopRegion,
  type ProjectSpec,
  type RegionNode,
  type StateFieldDef,
  type SubPlanRegion,
  type TerminationRule,
} from "./region";
import type { PlanPatch } from "../patch/schema";

/** 从 Acc 提取流元素类型：非流种类返回 never（.pipe 接错 tsc 报错） */
type StreamElem<T> = T extends StreamOf<infer E> ? E : never;

// ─────────────────────────────────────────────────────────────────────────────
// Region 子体与节点构造（设计 §4.4-4.7）：
// body/branch 既收步骤声明，也收已构造的节点——后者是 Region 嵌 Region 的唯一途径
// （结构校验在 compiler/region.ts：lens 对 RegionNode 的 input/output 同样做精确相等）
// ─────────────────────────────────────────────────────────────────────────────

/** body/branch 子体项：步骤声明 / 已构造的节点（StepNode 或 RegionNode，后者实现嵌套） */
export type RegionChild = AnyStepDeclaration | PlanNode;

/** 把子体项归一为节点：声明转 StepNode，已是节点则原样保留 */
export function bodyNodes(items: ReadonlyArray<RegionChild>): PlanNode[] {
  return items.map((item) => {
    if (isRegionNode(item) || isStepNode(item)) return item;
    return makeStepNode(
      item.kind,
      {
        kind: item.kind,
        mode: item.mode,
        input: { contractId: item.input.contractId, version: item.input.version },
        output: { contractId: item.output.contractId, version: item.output.version },
        requires: item.requires,
        onFailure: item.onFailure,
        emits: item.emits,
        defaultPinned: item.defaultPinned,
        reads: item.reads,
        publishes: item.publishes,
      },
      { params: item.params.default },
    );
  });
}

/** ContractDef 或已解析的 ContractRef 归一为 ref（Region 数据只存标签） */
function refOf(label: ContractDef<unknown> | ContractRef): ContractRef {
  return { contractId: label.contractId, version: label.version };
}

/** 嵌套构造用：Region 节点的 input/output 由调用方显式给出（顶层用 builder 方法自动填） */
type RegionNodeArgs<T> = T & {
  readonly input: ContractDef<unknown> | ContractRef;
  readonly output: ContractDef<unknown> | ContractRef;
};

/** LoopRegion 参数（builder.loop 与 loopRegionNode 共用） */
export interface LoopArgs {
  readonly id: string;
  readonly init: AnyStepDeclaration;
  readonly state: ContractDef<unknown> | ContractRef;
  readonly fields: ReadonlyArray<StateFieldDef>;
  readonly body: ReadonlyArray<RegionChild>;
  readonly focus: ReadonlyArray<FocusBinding>;
  readonly terminate: ReadonlyArray<TerminationRule>;
  readonly budget?: LoopBudget;
  readonly project: ProjectSpec;
  readonly initParams?: unknown;
}

/** FanOutRegion 参数（builder.fanOut 与 fanOutRegionNode 共用） */
export interface FanOutArgs {
  readonly id: string;
  readonly expand: AnyStepDeclaration;
  readonly item: ContractDef<unknown> | ContractRef;
  readonly branch: ReadonlyArray<RegionChild>;
  readonly branchOutput: ContractDef<unknown> | ContractRef;
  readonly reduce: AnyStepDeclaration;
  readonly concurrency: number;
  readonly failureMode: FailureMode;
  readonly expandParams?: unknown;
  readonly reduceParams?: unknown;
}

/** SubPlanRegion 参数（builder.subPlan 与 subPlanRegionNode 共用） */
export interface SubPlanArgs {
  readonly id: string;
  readonly plan: string;
  readonly imports?: ReadonlyArray<string>;
  readonly patches?: ReadonlyArray<PlanPatch>;
}

/** 构造 LoopRegion 数据（含 pinned：Region 不可 remove/replace） */
export function loopRegionNode(args: RegionNodeArgs<LoopArgs>): LoopRegion {
  return {
    type: "loop",
    pinned: true,
    id: args.id,
    input: refOf(args.input),
    output: refOf(args.output),
    state: refOf(args.state),
    fields: args.fields,
    init: { kind: args.init.kind, params: args.initParams },
    body: { nodes: bodyNodes(args.body) },
    focus: args.focus,
    terminate: args.terminate,
    budget: args.budget,
    project: args.project,
  };
}

/** 构造 FanOutRegion 数据 */
export function fanOutRegionNode(args: RegionNodeArgs<FanOutArgs>): FanOutRegion {
  return {
    type: "fanOut",
    pinned: true,
    id: args.id,
    input: refOf(args.input),
    output: refOf(args.output),
    expand: { kind: args.expand.kind, params: args.expandParams },
    item: refOf(args.item),
    branch: { nodes: bodyNodes(args.branch) },
    branchOutput: refOf(args.branchOutput),
    reduce: { kind: args.reduce.kind, params: args.reduceParams },
    concurrency: args.concurrency,
    failureMode: args.failureMode,
  };
}

/** 构造 SubPlanRegion 数据 */
export function subPlanRegionNode(args: RegionNodeArgs<SubPlanArgs>): SubPlanRegion {
  return {
    type: "subPlan",
    pinned: true,
    id: args.id,
    input: refOf(args.input),
    output: refOf(args.output),
    plan: args.plan,
    imports: args.imports,
    patches: args.patches,
  };
}

export class PlanBuilder<In, Acc> {
  constructor(
    private readonly inputContract: ContractDef<In>,
    private readonly currentContract: ContractDef<Acc>,
    private readonly accNodes: StepNode[],
  ) {}

  /**
   * 追加一个单值步骤。decl 的输入类型必须等于当前累积输出类型 Acc（编译期检查）。
   * 覆盖三种形态：值→值（普通）、值→流（源头，如 enumerate）、流→值（终结，如 collect/store）。
   * 返回新的 builder，累积输出类型变为 decl 的输出类型。
   */
  step<Out, P, R>(
    decl: StepDeclaration<Acc, Out, P, R>,
    opts: { id?: string; params?: P; pinned?: boolean; bindings?: never } = {},
  ): PlanBuilder<In, Out> {
    const node = makeStepNode(
      opts.id ?? decl.kind,
      {
        kind: decl.kind,
        mode: decl.mode ?? "step",
        input: { contractId: decl.input.contractId, version: decl.input.version },
        output: { contractId: decl.output.contractId, version: decl.output.version },
        requires: decl.requires,
        onFailure: decl.onFailure,
        emits: decl.emits,
        defaultPinned: decl.defaultPinned,
        reads: decl.reads,
        publishes: decl.publishes,
      },
      { params: opts.params ?? decl.params.default, pinned: opts.pinned },
    );
    return new PlanBuilder<In, Out>(this.inputContract, decl.output, [...this.accNodes, node]);
  }

  /**
   * 追加一个流式步骤（设计 §4.3.1）。仅当 Acc 是流种类（StreamOf<Elem>）时可用：
   * decl 的输入元素类型必须与流元素类型一致，否则 tsc 报错。
   * 相邻 Pipe 在 Fold 中融合执行（不在中间物化）。
   */
  pipe<Out, P, R>(
    decl: PipeDeclaration<StreamElem<Acc>, Out, P, R>,
    opts: { id?: string; params?: P; pinned?: boolean } = {},
  ): PlanBuilder<In, StreamOf<Out>> {
    const node = makeStepNode(
      opts.id ?? decl.kind,
      {
        kind: decl.kind,
        mode: "pipe",
        input: { contractId: decl.input.contractId, version: decl.input.version },
        output: { contractId: decl.output.contractId, version: decl.output.version },
        requires: decl.requires,
        onFailure: decl.onFailure,
        emits: decl.emits,
        defaultPinned: decl.defaultPinned,
        reads: decl.reads,
        publishes: decl.publishes,
      },
      { params: opts.params ?? decl.params.default, pinned: opts.pinned },
    );
    return new PlanBuilder<In, StreamOf<Out>>(
      this.inputContract,
      decl.output as ContractDef<StreamOf<Out>>,
      [...this.accNodes, node],
    );
  }

  /** 构建最终 Plan（output 契约 = 当前累积输出契约） */
  build(args: { id: string; version?: number; defaults?: PlanPolicy }): Plan<In, Acc> {
    return makePlan({
      id: args.id,
      version: args.version ?? 1,
      input: this.inputContract,
      output: this.currentContract,
      body: stepSequence(this.accNodes as unknown as StepNode[]),
      defaults: args.defaults,
    });
  }

  /** 内部快照（测试 / explain 用） */
  snapshot(): ReadonlyArray<StepNode> {
    return this.accNodes;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Region 构造（阶段 3，设计 §4.5-4.7）：类型累积经 init/expand/reduce/output 参数，
  // 结构与契约校验在 compiler/region.ts（纯字符串路径无法在此静态检查）。
  // 节点数据由 loopRegionNode / fanOutRegionNode / subPlanRegionNode 构造（同一实现），
  // 后者也可直接用在 body/branch 列表里实现 Region 嵌 Region。
  // ───────────────────────────────────────────────────────────────────────

  /**
   * 追加 LoopRegion（§4.5 / P3-D2）：State 循环体。
   * init: Acc → State；body 每节点经 focus 与 State 交互；
   * project: State → Out。返回 builder 的累积输出变为 Out。
   * body 可含已构造的 Region 节点（嵌套：如 Loop body 内的 FanOut）。
   */
  loop<Out>(args: LoopArgs & { output: ContractDef<Out> }): PlanBuilder<In, Out> {
    const node = loopRegionNode({ ...args, input: this.currentContract });
    return new PlanBuilder<In, Out>(
      this.inputContract,
      args.output,
      [...this.accNodes, node] as unknown as StepNode[],
    );
  }

  /**
   * 追加 FanOutRegion（§4.6 / P3-D7）：expand → 并发 branch → reduce。
   * branch 为自然链式（相邻契约校验）；并发生效值 = min(声明, runMax)。
   */
  fanOut<Out>(args: FanOutArgs & { output: ContractDef<Out> }): PlanBuilder<In, Out> {
    const node = fanOutRegionNode({ ...args, input: this.currentContract });
    return new PlanBuilder<In, Out>(
      this.inputContract,
      args.output,
      [...this.accNodes, node] as unknown as StepNode[],
    );
  }

  /**
   * 追加 SubPlanRegion（§4.7）：按名称引用已注册 Plan。
   * 编译期解析 + I/O 精确相等 + 递归检测；imports 显式传入 facts 键。
   */
  subPlan<Out>(args: SubPlanArgs & { output: ContractDef<Out> }): PlanBuilder<In, Out> {
    const node = subPlanRegionNode({ ...args, input: this.currentContract });
    return new PlanBuilder<In, Out>(
      this.inputContract,
      args.output,
      [...this.accNodes, node] as unknown as StepNode[],
    );
  }
}

/** 入口：用 Plan 的输入契约创建 builder（初始 Acc = In） */
export function plan<I>(input: ContractDef<I>): PlanBuilder<I, I> {
  return new PlanBuilder<I, I>(input, input, []);
}
