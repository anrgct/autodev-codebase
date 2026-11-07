/**
 * Region 执行器 —— Loop / FanOut / SubPlan（设计 §4.4-4.7 / P3-D1 / P3-D4 / P3-D7）
 *
 * runUnits：CompiledUnit 树的线性执行（步骤 + 流段 + Region 递归）；
 * runLoop：迭代求值（per-step lease，P3-D1）+ 每轮后终止评估（P3-D4 四元组）+
 *          BudgetExhausted 正常终止 + 每轮 artifact（与 step 报告名同名，
 *          `regionId[轮次]:body/stepId`）+ project 投影 + facts 作用域 push/pop
 *          （body 禁 publishes，P3-D3）；
 * runFanOut：expand → 有界并发分支（普通 fork + 父监督，约束 #1；禁 forkDaemon）→
 *          reduce；failureMode 三态；分支数 = min(Region 声明, runMax) 运行期 clamp；
 * runSubPlan：递归执行编译期已解析的子计划，共享 RunContext/预算/ModelPool，
 *          facts imports 显式投影（子发布对父不可见，P3-D3），报告路径独立命名空间。
 *
 * RunFacts 语义：Region 不发布事实；body/branch 读 Region 入口时的层快照。
 */
import { Effect, Scope, Context, Stream } from "effect";
import { factsOf, publishFacts, project, pushLayer, ROOT_LAYER, type FactsLayer, type RunFacts } from "../../contracts/runfacts";
import { isStreamContractId } from "../../contracts/stream";
import { ContractViolation, Transient, type DomainError } from "../../probes/schema-proto";
import type { CompiledPlan, CompiledRegion, CompiledStep, CompiledStepRef, CompiledUnit } from "./types";
import type { LoopRegion, FanOutRegion, SubPlanRegion } from "../plan/region";
import { Roles, requiresModelPool } from "../../capability/roles";
import type { ModelPool } from "../../capability/pool/model-pool";
import type { Lease } from "../../capability/pool/lease";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";
import type { BudgetLedger } from "../runtime/run-context";
import type { StepRecorder, FoldRuntime } from "./fold";
import {
  EmbedQueryService,
  EmbedIndexService,
  RerankService,
  SpanScoreService,
  GenerateService,
  StoreReadService,
  StoreWriteService,
} from "../../capability/services";
import { branchFail, branchOk } from "../../contracts/branch";
import type { RunReportArtifact } from "../report/run-report";
import type { TerminationDecision, ConcurrencyClamp } from "../report/collector";
import type { FocusLens } from "./focus";

/** Run 级并发上限默认值（P3-D7：runMax，每层 clamp 不嵌套计费） */
export const DEFAULT_RUN_MAX_CONCURRENCY = 8;

/** 扩展 recorder（ReportCollector 实现全部；Fake 可选实现） */
export type ExtendedRecorder = StepRecorder & {
  recordTermination?: (d: TerminationDecision) => void;
  recordConcurrencyClamp?: (c: ConcurrencyClamp) => void;
  observePeakConcurrency?: (n: number) => void;
  recordArtifact?: (a: RunReportArtifact) => void;
  markDegraded?: () => void;
};

/** 单元执行上下文（Region 递归传递） */
export interface ExecCtx {
  readonly runtime: FoldRuntime;
  /** 当前 facts 层（Region 内为入口快照） */
  readonly layer: FactsLayer;
  /** 报告路径前缀（寻址语法，如 "call-to-search:subplan/"；顶层为空串） */
  readonly prefix: string;
  /**
   * Region body/branch 语义：publishes 不生效（P3-D3 inert）——复用步骤的
   * publishes 声明只在线性上下文执行；轮间/分支间通信走 State 主值通道。
   */
  readonly suppressPublish?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// runUnits：CompiledUnit 树线性执行（foldPlan 与 Region 共用）
// ─────────────────────────────────────────────────────────────────────────────

export function runUnits(
  units: ReadonlyArray<CompiledUnit>,
  input: unknown,
  ctx: ExecCtx,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    let value: unknown = input;
    let layer: FactsLayer = ctx.layer;
    let i = 0;
    while (i < units.length) {
      const unit = units[i];
      if (!("decl" in unit)) {
        value = yield* _(runRegion(unit, value, { ...ctx, layer }));
        // Region 不发布事实（P3-D3）；层不变
        i++;
        continue;
      }
      const cs: CompiledStep = unit;
      if (isSourceStep(cs)) {
        // 收集整个流段：source + pipes* + terminal
        const source = cs;
        const pipes: CompiledStep[] = [];
        let terminal: CompiledStep | undefined;
        let j = i + 1;
        while (j < units.length) {
          const n = units[j];
          if (!("decl" in n)) {
            throw new ContractViolation({
              message: `stream phase followed by region "${n.node.id}"（流段必须由终结步骤消费）`,
              phase: "runtime",
              contractId: n.node.id,
            });
          }
          if (n.node.mode === "pipe") {
            pipes.push(n);
            j++;
            continue;
          }
          if (isTerminalStep(n)) {
            terminal = n;
            j++;
            break;
          }
          throw new ContractViolation({
            message: `stream phase followed by non-terminal node "${n.node.id}" ` +
              `(input ${n.node.input.contractId}); stream must be consumed by a terminal step`,
            phase: "runtime",
            contractId: n.node.input.contractId,
          });
        }
        value = yield* _(runStreamPhase(source, pipes, terminal, value, ctx.runtime, layer, ctx.prefix));
        i = j;
        continue;
      }
      value = yield* _(runStep(cs, value, ctx.runtime, layer, nodeId(ctx, cs.node.id)));
      // 发布（步骤成功后统一写入，P3-D3；Region body/branch 内不生效）
      if (!ctx.suppressPublish && cs.node.publishes.length > 0) {
        const entries: Record<string, unknown> = {};
        for (const p of cs.node.publishes) entries[p.key] = project(value, p.projection);
        layer = publishFacts(layer, entries);
      }
      i++;
    }
    return value;
  });
}

/** 报告 nodeId：前缀 + 节点 id（顶层无前缀保持阶段 1-2 兼容） */
function nodeId(ctx: ExecCtx, id: string): string {
  return ctx.prefix ? `${ctx.prefix}${id}` : id;
}

// ─────────────────────────────────────────────────────────────────────────────
// runRegion：分发
// ─────────────────────────────────────────────────────────────────────────────

function runRegion(
  region: CompiledRegion,
  input: unknown,
  ctx: ExecCtx,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  switch (region.node.type) {
    case "loop":
      return runLoop(region, input, ctx);
    case "fanOut":
      return runFanOut(region, input, ctx);
    case "subPlan":
      return runSubPlan(region, input, ctx);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// LoopRegion 执行器（P3-D1 / P3-D4）
// ─────────────────────────────────────────────────────────────────────────────

function runLoop(
  region: CompiledRegion,
  input: unknown,
  ctx: ExecCtx,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  const node = region.node as LoopRegion;
  const lensesById = new Map((region.lenses ?? []).map((l) => [l.nodeId, l]));
  const hopLimit = node.terminate.find((r) => r.kind === "hopLimit") as { maxIterations: number };
  const recorder = ctx.runtime.recorder as ExtendedRecorder | undefined;

  return Effect.gen(function* (_) {
    // 1. init：I → State（per-step lease，P3-D1）
    let state: unknown = yield* _(
      runStepRef(region.init!, input, ctx, `${ctx.prefix}${node.id}:init`),
    );

    // 2. 迭代（do-while：第一跳必执行；每轮后评估终止，P3-D4）
    let iteration = 0;
    let decision: TerminationDecision | undefined;
    const regionPath = `${ctx.prefix}${node.id}`;

    while (iteration < hopLimit.maxIterations) {
      // 预算检查（进入本轮前）：全局账本耗尽 → BudgetExhausted 正常终止
      const exhausted = ctx.runtime.ledger?.isExhausted();
      if (exhausted) {
        decision = {
          regionId: node.id,
          rule: `budget.${exhausted}`,
          iterations: iteration,
          remainingBudget: remainingBudgetText(ctx.runtime.ledger, node),
          kind: "budget",
        };
        break;
      }
      // Region 本地 iterations 预算（P3-D4：声明收敛为维度消费）
      if (node.budget?.iterations !== undefined && iteration >= node.budget.iterations) {
        decision = {
          regionId: node.id,
          rule: "budget.iterations",
          iterations: iteration,
          remainingBudget: "0",
          kind: "budget",
        };
        break;
      }

      // 轮执行：body 顺序过 lens（per-step lease；facts push/pop，body 禁 publishes）
      const bodyLayer = pushLayer(ctx.layer);
      const bodyPath = `${regionPath}[${iteration + 1}]:body/`;
      for (const u of region.body ?? []) {
        const lens = lensesById.get(u.node.id);
        if (!lens) {
          throw new ContractViolation({
            message: `loop "${node.id}" body node "${u.node.id}" missing lens (compiler bug)`,
            phase: "runtime",
            contractId: u.node.id,
          });
        }
        const stepInput = lens.get(state);
        const stepOut = yield* _(
          "decl" in u
            ? runStep(u, stepInput, ctx.runtime, bodyLayer, `${bodyPath}${u.node.id}`)
            : runRegion(u, stepInput, { runtime: ctx.runtime, layer: bodyLayer, prefix: bodyPath }),
        );
        state = lens.set(state, stepOut);
        // 每轮 artifact 与 step 报告名同名：`<regionId>[轮次]:body/<stepId>`（§4.5 / 验收 C-3）
        recorder?.recordArtifact?.(
          artifactOf(`${bodyPath}${u.node.id}`, u, stepOut, ctx.runtime.traceContent),
        );
      }
      iteration += 1;
      ctx.runtime.ledger?.recordIteration();

      // 终止评估（P3-D4 四元组：规则/观测值/迭代次数/剩余预算）
      const hit = evaluateTermination(node, state, iteration);
      if (hit) {
        decision = {
          regionId: node.id,
          rule: hit.rule,
          observed: hit.observed,
          iterations: iteration,
          remainingBudget: remainingBudgetText(ctx.runtime.ledger, node),
          kind: "normal",
        };
        break;
      }
    }

    // while 条件退出 = hopLimit 命中
    if (!decision) {
      decision = {
        regionId: node.id,
        rule: "hopLimit",
        observed: `${iteration}/${hopLimit.maxIterations}`,
        iterations: iteration,
        remainingBudget: remainingBudgetText(ctx.runtime.ledger, node),
        kind: "normal",
      };
    }
    recorder?.recordTermination?.(decision);
    if (decision.kind === "budget") {
      // BudgetExhausted 是可追溯的正常终止：不伪装成功也不静默丢弃原因（§4.5）
      recorder?.markDegraded?.();
    }

    // 3. project：State → Out（§4.5 project 字段）
    return project(state, node.project.read);
  });
}

/** 终止规则评估（声明顺序；返回首个命中） */
function evaluateTermination(
  node: LoopRegion,
  state: unknown,
  iteration: number,
): { rule: string; observed?: string } | undefined {
  for (const rule of node.terminate) {
    if (rule.kind === "hopLimit") {
      if (iteration >= rule.maxIterations) {
        return { rule: "hopLimit", observed: `${iteration}/${rule.maxIterations}` };
      }
      continue;
    }
    const field = rule.path.replace(/^\$\./, "");
    const value = (state as Record<string, unknown>)?.[field];
    if (rule.kind === "enoughHits") {
      // 观测字段兼容两种形状：数组（长度）或 HitSet（{hits: []}.length）
      const len = Array.isArray(value)
        ? value.length
        : Array.isArray((value as { hits?: unknown } | undefined)?.hits)
          ? ((value as { hits: unknown[] }).hits.length)
          : undefined;
      if (len !== undefined && len >= rule.threshold) {
        return { rule: "enoughHits", observed: `${len}>=${rule.threshold}` };
      }
    }
    if (rule.kind === "gainBelow") {
      if (typeof value === "number" && value < rule.threshold) {
        return { rule: "gainBelow", observed: `${value.toFixed(4)}<${rule.threshold}` };
      }
    }
  }
  return undefined;
}

function remainingBudgetText(ledger: BudgetLedger | undefined, node: LoopRegion): string {
  const parts: string[] = [];
  const rem = ledger?.remaining("iterations");
  if (rem !== undefined) parts.push(`iterations=${rem}`);
  if (node.budget?.iterations !== undefined) {
    parts.push(`region.iterations=${node.budget.iterations}`);
  }
  return parts.length > 0 ? parts.join(",") : "unlimited";
}

// ─────────────────────────────────────────────────────────────────────────────
// FanOutRegion 执行器（P3-D7 / 约束 #1）
// ─────────────────────────────────────────────────────────────────────────────

function runFanOut(
  region: CompiledRegion,
  input: unknown,
  ctx: ExecCtx,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  const node = region.node as FanOutRegion;
  const recorder = ctx.runtime.recorder as ExtendedRecorder | undefined;

  return Effect.gen(function* (_) {
    // 1. expand：I → arrayOf(item)
    const items = (yield* _(
      runStepRef(region.expand!, input, ctx, `${ctx.prefix}${node.id}:expand`),
    )) as ReadonlyArray<unknown>;

    // 2. 运行期 clamp：分支并发 = min(Region 声明, runMax)（P3-D7：
    //    分支数可能由运行期 expand 产出，编译期 clamp 不了；每层独立计数不嵌套计费）
    const runMax = ctx.runtime.maxConcurrency ?? DEFAULT_RUN_MAX_CONCURRENCY;
    const effective = Math.max(1, Math.min(node.concurrency, runMax));
    if (effective < node.concurrency) {
      recorder?.recordConcurrencyClamp?.({
        target: `${ctx.prefix}${node.id}`,
        declared: node.concurrency,
        effective,
      });
    }

    // 3. 并发分支：Effect.forEach 有界并发 = 普通 fork + 父 Fiber 监督（约束 #1，
    //    禁 forkDaemon）；首失败取消其余（failFast 语义 = forEach 默认 fail-fast）
    let active = 0;
    let peak = 0;
    const branchEff = (item: unknown, i: number) =>
      Effect.gen(function* () {
        active += 1;
        if (active > peak) peak = active;
        const exit = yield* Effect.either(
          runUnits(region.body ?? [], item, {
            runtime: ctx.runtime,
            layer: ctx.layer,
            prefix: `${ctx.prefix}${node.id}[${i}]:branch/`,
            suppressPublish: true, // P3-D3：分支内 publishes 不生效
          }),
        );
        active -= 1;
        return exit._tag === "Right"
          ? branchOk(i, exit.right)
          : branchFail(i, exit.left.message);
      });

    const results =
      node.failureMode === "failFast"
        ? yield* _(
            Effect.forEach(
              items,
              (item: unknown, i: number) =>
                branchEff(item, i).pipe(
                  Effect.flatMap((r) =>
                    r.ok
                      ? Effect.succeed(r)
                      : Effect.fail(
                          new Transient({
                            message: `fanOut "${node.id}" branch ${i} failed (failFast): ${r.error}`,
                          }),
                      ),
                  ),
                ),
              { concurrency: effective },
            ),
          )
        : yield* _(Effect.forEach(items, branchEff, { concurrency: effective }));

    recorder?.observePeakConcurrency?.(peak);

    // 4. failureMode 收尾：
    //    collect —— 失败分支进 reduce 输入（分支结果自带 ok 标记）；
    //    bestEffort —— 失败从 reduce 输入剔除但必须写入报告（§4.6）；
    //    failFast —— 到这里必然全成功
    let reduceInput: ReadonlyArray<unknown> = results;
    if (node.failureMode === "bestEffort") {
      for (const r of results) {
        if (!r.ok) {
          recorder?.recordArtifact?.({
            name: `${ctx.prefix}${node.id}[${r.index}]:branch.failed`,
            schemaId: "branch.failure",
            content: r.error,
          });
        }
      }
      reduceInput = results.filter((r) => r.ok);
    }

    // 5. reduce：branch.result → O
    return yield* _(
      runStepRef(region.reduce!, reduceInput, ctx, `${ctx.prefix}${node.id}:reduce`),
    );
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SubPlanRegion 执行器（P3-D3 imports / §4.7 共享与隔离）
// ─────────────────────────────────────────────────────────────────────────────

function runSubPlan(
  region: CompiledRegion,
  input: unknown,
  ctx: ExecCtx,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  const node = region.node as SubPlanRegion;
  // facts imports：子计划可见键显式投影到新根层（子内发布对父不可见，P3-D3）
  const facts = factsOf(ctx.layer);
  const entries: Record<string, unknown> = {};
  for (const key of node.imports ?? []) {
    entries[key] = facts.get(key);
  }
  const childLayer = publishFacts(ROOT_LAYER, entries);
  // 共享 RunContext/预算/ModelPool；报告路径与 artifact 命名空间独立（§4.7）
  return runUnits(region.subPlan!.compiledSteps, input, {
    runtime: ctx.runtime,
    layer: childLayer,
    prefix: `${ctx.prefix}${node.id}:subplan/`,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 步骤引用执行（init / expand / reduce 单步槽位）
// ─────────────────────────────────────────────────────────────────────────────

function runStepRef(
  ref: CompiledStepRef,
  input: unknown,
  ctx: ExecCtx,
  reportId: string,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return runStep(
    {
      node: { id: reportId, requires: ref.decl.requires } as never,
      decl: ref.decl,
      decodedParams: ref.decodedParams,
    },
    input,
    ctx.runtime,
    ctx.layer,
    reportId,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 单步与流段执行（自 fold.ts 迁移，签名增加报告 nodeId）
// ─────────────────────────────────────────────────────────────────────────────

function isStreamNodeLabel(l: { contractId: string }): boolean {
  return isStreamContractId(l.contractId);
}

/** 源头：单值输入 → 流输出（enumerate / watch / fromIterable） */
function isSourceStep(cs: CompiledStep): boolean {
  return cs.node.mode === "step" && isStreamNodeLabel(cs.node.output) && !isStreamNodeLabel(cs.node.input);
}

/** 终结：流输入 → 单值输出（collect / store） */
function isTerminalStep(cs: CompiledStep): boolean {
  return cs.node.mode === "step" && isStreamNodeLabel(cs.node.input) && !isStreamNodeLabel(cs.node.output);
}

export function runStep(
  cs: CompiledStep,
  input: unknown,
  runtime: FoldRuntime,
  layer: FactsLayer,
  reportId?: string,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return Effect.scoped(
    Effect.gen(function* (_) {
      // 1-3. 获取能力租约并收集 (tag, service) 对（含模型加载，单独计时）
      const tAcq = Date.now();
      const services = yield* _(acquireServices(cs, runtime));
      const acquireMs = Date.now() - tAcq;

      // 4. 执行步骤：逐个 provideService 注入能力
      const t0 = Date.now();
      const nodeId = reportId ?? cs.node.id;
      runtime.recorder?.stepStarted?.(nodeId);
      const facts = factsOf(layer);
      const baseEff = cs.decl.run(input as never, cs.decodedParams, facts) as Effect.Effect<
        unknown,
        DomainError,
        never
      >;
      const eff = services.reduce<typeof baseEff>(
        (e, [tag, svc]) => e.pipe(Effect.provideService(tag, svc)),
        baseEff,
      );
      const result = yield* _(eff);
      runtime.recorder?.stepFinished?.(nodeId, Date.now() - t0, acquireMs);
      return result;
    }),
  );
}

function runStreamPhase(
  source: CompiledStep,
  pipes: ReadonlyArray<CompiledStep>,
  terminal: CompiledStep | undefined,
  input: unknown,
  runtime: FoldRuntime,
  layer: FactsLayer,
  prefix: string,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return Effect.scoped(
    Effect.gen(function* (_) {
      // 流段 facts 快照：phase 开始时的层（流式步骤可读不可发布）
      const facts = factsOf(layer);
      // 1. 统一获取整段的能力租约（P2-D1：lease 作用域 = 流消费全程）
      const tAcq = Date.now();
      const servicesByNode = new Map<string, ReadonlyArray<ServiceEntry>>();
      const phaseNodes = terminal ? [source, ...pipes, terminal] : [source, ...pipes];
      for (const cs of phaseNodes) {
        servicesByNode.set(cs.node.id, yield* _(acquireServices(cs, runtime)));
      }
      const acquireMs = Date.now() - tAcq;

      // 2. 源头：值 → 流
      const t0 = Date.now();
      runtime.recorder?.stepStarted?.(prefix ? `${prefix}${source.node.id}` : source.node.id);
      const sourceEff = source.decl.run(input as never, source.decodedParams, facts) as unknown as Effect.Effect<
        any,
        any,
        any
      >;
      const sourceStream = (yield* _(
        provideAllServices(sourceEff, servicesByNode.get(source.node.id) ?? []),
      )) as Stream.Stream<any, DomainError, any>;

      // 3. 融合构建 pipe 链（惰性；每段后插计数 tap）
      let stream = tapStream(sourceStream, source.node.id, runtime, "step");
      for (const p of pipes) {
        const pipeDecl = p.decl as unknown as {
          run: (
            input: Stream.Stream<any, DomainError, any>,
            params: unknown,
            facts: RunFacts,
          ) => Stream.Stream<any, DomainError, any>;
        };
        const next = pipeDecl.run(stream, p.decodedParams, facts);
        stream = provideServicesToStream(
          next,
          servicesByNode.get(p.node.id) ?? [],
        );
        stream = tapStream(stream, p.node.id, runtime, "pipe");
        runtime.recorder?.stepStarted?.(p.node.id);
      }
      runtime.recorder?.stepFinished?.(source.node.id, Date.now() - t0, acquireMs);

      // 4. 终结消费
      if (!terminal) {
        throw new ContractViolation({
          message: `plan ends with an unconsumed stream (last node "${source.node.id}"); ` +
            `add a terminal step (e.g. collect)`,
          phase: "runtime",
          contractId: source.node.output.contractId,
        });
      }
      const tTerm = Date.now();
      runtime.recorder?.stepStarted?.(terminal.node.id);
      const terminalEff = terminal.decl.run(stream as never, terminal.decodedParams, facts) as unknown as Effect.Effect<
        any,
        any,
        any
      >;
      const result = yield* _(
        provideAllServices(terminalEff, servicesByNode.get(terminal.node.id) ?? []),
      );
      for (const p of pipes) {
        runtime.recorder?.stepFinished?.(p.node.id, Date.now() - tTerm, 0);
      }
      runtime.recorder?.stepFinished?.(terminal.node.id, Date.now() - tTerm, 0);
      return result;
    }),
  );
}

/** 在流上插入元素计数 tap（聚合计数 + 采样，设计 §4.3.1） */
function tapStream(
  stream: Stream.Stream<any, DomainError, any>,
  nodeId: string,
  runtime: FoldRuntime,
  mode: "step" | "pipe",
): Stream.Stream<any, DomainError, any> {
  if (!runtime.recorder?.streamElement) return stream;
  return Stream.tap(stream, (elem) =>
    Effect.sync(() => {
      const rec = runtime.recorder as {
        streamElement?: (nodeId: string, elem: unknown, mode?: "step" | "pipe") => void;
      };
      rec.streamElement?.(nodeId, elem, mode);
    }),
  ) as Stream.Stream<any, DomainError, any>;
}

/** 动态向 Stream 注入能力服务 */
function provideServicesToStream(
  stream: Stream.Stream<any, DomainError, any>,
  services: ReadonlyArray<ServiceEntry>,
): Stream.Stream<any, DomainError, any> {
  return services.reduce(
    (s, [tag, svc]) => Stream.provideService(tag as Context.Tag<any, any>, svc)(s),
    stream,
  ) as Stream.Stream<any, DomainError, any>;
}

type ServiceEntry = readonly [Context.Tag<any, any>, unknown];

function provideAllServices(
  eff: Effect.Effect<any, any, any>,
  services: ReadonlyArray<ServiceEntry>,
): Effect.Effect<any, any, any> {
  return services.reduce(
    (e, [tag, svc]) => Effect.provideService(tag, svc)(e),
    eff,
  ) as Effect.Effect<any, any, any>;
}

function acquireServices(
  cs: CompiledStep,
  runtime: FoldRuntime,
): Effect.Effect<ReadonlyArray<ServiceEntry>, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    const entries: ServiceEntry[] = [];
    for (const role of cs.node.requires) {
      if (role === Roles.StoreRead) {
        if (!runtime.storeRead) {
          throw new ContractViolation({
            message: `role StoreRead required by node "${cs.node.id}" but no storeRead service provided`,
            phase: "runtime",
            contractId: role,
          });
        }
        entries.push([StoreReadService as unknown as Context.Tag<any, any>, runtime.storeRead]);
        continue;
      }
      if (role === Roles.StoreWrite) {
        if (!runtime.storeWrite) {
          throw new ContractViolation({
            message: `role StoreWrite required by node "${cs.node.id}" but no storeWrite service provided`,
            phase: "runtime",
            contractId: role,
          });
        }
        entries.push([StoreWriteService as unknown as Context.Tag<any, any>, runtime.storeWrite]);
        continue;
      }
      if (!requiresModelPool(role)) {
        throw new ContractViolation({
          message: `unsupported non-model role: ${role} (node "${cs.node.id}")`,
          phase: "runtime",
          contractId: role,
        });
      }
      const lease = yield* _(acquireModelLease(role, runtime));
      const tag = tagForRole(role);
      entries.push([tag, lease.model]);
    }
    return entries;
  });
}

function acquireModelLease(
  role: string,
  runtime: FoldRuntime,
): Effect.Effect<Lease<unknown>, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    const profile = runtime.profileTable.resolve(role);
    const backend = runtime.backendRegistry.resolve(profile.backend);
    const lease = yield* _(
      runtime.modelPool.acquire(
        backend.instanceKey(profile),
        () => backend.load(profile),
        (m) => backend.dispose(m),
        backend.permits ?? 1, // P3-D7：实例级许可（BackendFactory 申报）
      ),
    );
    return lease as Lease<unknown>;
  });
}

function tagForRole(role: string): Context.Tag<any, any> {
  switch (role) {
    case Roles.EmbedQuery:
      return EmbedQueryService as unknown as Context.Tag<any, any>;
    case Roles.EmbedIndex:
      return EmbedIndexService as unknown as Context.Tag<any, any>;
    case Roles.Rerank:
      return RerankService as unknown as Context.Tag<any, any>;
    case Roles.SpanScore:
      return SpanScoreService as unknown as Context.Tag<any, any>;
    case Roles.Generate:
      return GenerateService as unknown as Context.Tag<any, any>;
    default:
      throw new Error(`unsupported model role: ${role}`);
  }
}

/** artifact 构造（traceContent 开启时带内容，§10.3） */
function artifactOf(
  name: string,
  unit: CompiledUnit,
  output: unknown,
  traceContent?: boolean,
): RunReportArtifact {
  const label =
    "decl" in unit
      ? `${unit.decl.output.contractId}@${unit.decl.output.version}`
      : `${unit.node.type}`;
  const base: RunReportArtifact = { name, schemaId: label };
  if (traceContent) {
    try {
      const json = JSON.stringify(output);
      return { ...base, size: json.length, content: json };
    } catch {
      return base;
    }
  }
  try {
    return { ...base, size: JSON.stringify(output).length };
  } catch {
    return base;
  }
}
