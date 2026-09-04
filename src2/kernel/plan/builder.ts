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
import type { ContractDef } from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";
import type { StepDeclaration, PipeDeclaration } from "../step/api";
import { makeStepNode, type StepNode } from "../step/node";
import { stepSequence } from "./sequence";
import { makePlan, type Plan, type PlanPolicy } from "./plan";

/** 从 Acc 提取流元素类型：非流种类返回 never（.pipe 接错 tsc 报错） */
type StreamElem<T> = T extends StreamOf<infer E> ? E : never;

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
      body: stepSequence(this.accNodes),
      defaults: args.defaults,
    });
  }

  /** 内部快照（测试 / explain 用） */
  snapshot(): ReadonlyArray<StepNode> {
    return this.accNodes;
  }
}

/** 入口：用 Plan 的输入契约创建 builder（初始 Acc = In） */
export function plan<I>(input: ContractDef<I>): PlanBuilder<I, I> {
  return new PlanBuilder<I, I>(input, input, []);
}
