/**
 * Fold —— 把 CompiledPlan 的 Sequence 左折叠为 Effect（设计 §6.5 / D9 / §4.3.1）
 *
 * 每个单值节点统一执行：
 *   1. 建立 Step scope
 *   2. 通过 ModelPool 获取所需能力租约（D9：步骤不直接访问 ModelPool）
 *   3. 把 lease.model 包装成 Service，用 Effect.provideService 注入步骤 Effect
 *   4. 执行步骤（错误策略：阶段 1-2 只 fail，degrade/substitute 留后续）
 *   5. 记录计数与 timing（StepRecorder）
 *   6. Step scope 关闭 → lease 自动归还（引用计数 -1）
 *   7. 输出传给下一节点
 *
 * 模型角色（EmbedQuery/EmbedIndex/Rerank/SpanScore）走 ModelPool；
 * StoreRead/StoreWrite 用进程级服务。
 *
 * ── 流 phase（阶段 2，设计 §4.3.1 / P2-D1）───────────────────────────────
 *
 * 节点序列被划分为交替的 [单值段] 与 [流段]。流段结构：
 *
 *   source(step: 值→流) → pipe* → terminal(step: 流→值)
 *
 * 执行语义：
 *   - 融合：pipe 链是 Stream 组合子的惰性构建，不在中间物化；消费发生在 terminal；
 *   - lease 作用域 = 流消费全程（P2-D1）：source/pipes/terminal 的能力租约在
 *     流段开始时统一获取、流段 scope 关闭（消费完成/失败/取消）才归还——
 *     immediate 策略下即"每次索引运行加载一次模型，运行结束释放"。
 *     禁止把 acquire/release 下沉到元素或批次回调内部；
 *   - 流式报告只做聚合计数 + 采样（kernel 统一在 pipe 后插入 tap，
 *     不逐条累积 provenance/artifact）。
 */
import { Effect, Scope, Context, Stream } from "effect";
import { EMPTY_FACTS } from "../../contracts/runfacts";
import { isStreamContractId } from "../../contracts/stream";
import { ContractViolation, type DomainError } from "../../probes/schema-proto";
import type { CompiledPlan, CompiledStep } from "./compiler";
import { Roles, requiresModelPool } from "../../capability/roles";
import type { ModelPool } from "../../capability/pool/model-pool";
import type { Lease } from "../../capability/pool/lease";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";
import {
  EmbedQueryService,
  EmbedIndexService,
  RerankService,
  SpanScoreService,
  StoreReadService,
  StoreWriteService,
} from "../../capability/services";

// ─────────────────────────────────────────────────────────────────────────────
// FoldRuntime：Fold 执行所需的运行时依赖
// ─────────────────────────────────────────────────────────────────────────────

/** 步骤执行记录器（Wave 5 的 ReportCollector 实现它） */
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
}

// ─────────────────────────────────────────────────────────────────────────────
// 节点形态分类（编译期校验后的运行时投影）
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

// ─────────────────────────────────────────────────────────────────────────────
// foldPlan：主入口（左折叠）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 CompiledPlan 折叠为单个 Effect。
 * 输入值依次流经每个 compiled step，输出最终结果。
 * scope 保证所有 lease 归还（单值步骤 per-step；流段全程）。
 */
export function foldPlan<I, O>(
  compiled: CompiledPlan,
  input: I,
  runtime: FoldRuntime,
): Effect.Effect<O, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    let value: unknown = input;
    const steps = compiled.compiledSteps;
    let i = 0;
    while (i < steps.length) {
      const cs = steps[i];
      if (isSourceStep(cs)) {
        // 收集整个流段：source + pipes* + terminal
        const source = cs;
        const pipes: CompiledStep[] = [];
        let terminal: CompiledStep | undefined;
        let j = i + 1;
        while (j < steps.length) {
          const n = steps[j];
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
          // 流段后紧跟非终结单值步骤：编译期契约校验应已拦截（流输出 ≠ 值输入）
          throw new ContractViolation({
            message: `stream phase followed by non-terminal node "${n.node.id}" ` +
              `(input ${n.node.input.contractId}); stream must be consumed by a terminal step`,
            phase: "runtime",
            contractId: n.node.input.contractId,
          });
        }
        value = yield* _(runStreamPhase(source, pipes, terminal, value, runtime));
        i = j;
        continue;
      }
      value = yield* _(runStep(cs, value, runtime));
      i++;
    }
    return value as O;
  });
}

function runStep(
  cs: CompiledStep,
  input: unknown,
  runtime: FoldRuntime,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return Effect.scoped(
    Effect.gen(function* (_) {
      // 1-3. 获取能力租约并收集 (tag, service) 对（含模型加载，单独计时）
      const tAcq = Date.now();
      const services = yield* _(acquireServices(cs, runtime));
      const acquireMs = Date.now() - tAcq;

      // 4. 执行步骤：逐个 provideService 注入能力
      const t0 = Date.now();
      runtime.recorder?.stepStarted?.(cs.node.id);
      const baseEff = cs.decl.run(input as never, cs.decodedParams, EMPTY_FACTS) as Effect.Effect<
        unknown,
        DomainError,
        never
      >;
      const eff = services.reduce<typeof baseEff>(
        (e, [tag, svc]) => e.pipe(Effect.provideService(tag, svc)),
        baseEff,
      );
      const result = yield* _(eff);
      runtime.recorder?.stepFinished?.(cs.node.id, Date.now() - t0, acquireMs);
      return result;
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 流段执行（P2-D1：lease 作用域 = 流消费全程）
// ─────────────────────────────────────────────────────────────────────────────

function runStreamPhase(
  source: CompiledStep,
  pipes: ReadonlyArray<CompiledStep>,
  terminal: CompiledStep | undefined,
  input: unknown,
  runtime: FoldRuntime,
): Effect.Effect<unknown, DomainError, Scope.Scope> {
  return Effect.scoped(
    Effect.gen(function* (_) {
      // 1. 统一获取整段的能力租约（P2-D1：禁止批次级 acquire，
      //    lease 覆盖整个流消费期间，段 scope 关闭才归还）
      const tAcq = Date.now();
      const servicesByNode = new Map<string, ReadonlyArray<ServiceEntry>>();
      const phaseNodes = terminal ? [source, ...pipes, terminal] : [source, ...pipes];
      for (const cs of phaseNodes) {
        servicesByNode.set(cs.node.id, yield* _(acquireServices(cs, runtime)));
      }
      const acquireMs = Date.now() - tAcq;

      // 2. 源头：值 → 流（执行 source Effect 得到 Stream）
      const t0 = Date.now();
      runtime.recorder?.stepStarted?.(source.node.id);
      const sourceEff = source.decl.run(input as never, source.decodedParams, EMPTY_FACTS) as unknown as Effect.Effect<
        any,
        any,
        any
      >;
      const sourceStream = (yield* _(
        provideAllServices(sourceEff, servicesByNode.get(source.node.id) ?? []),
      )) as Stream.Stream<any, DomainError, any>;

      // 3. 融合构建 pipe 链（Stream 组合子惰性构建，中间不物化），
      //    每个融合段后插入计数 tap（kernel 职责，非步骤实现）
      let stream = tapStream(sourceStream, source.node.id, runtime, "step");
      for (const p of pipes) {
        const pipeDecl = p.decl as unknown as {
          run: (
            input: Stream.Stream<any, DomainError, any>,
            params: unknown,
            facts: typeof EMPTY_FACTS,
          ) => Stream.Stream<any, DomainError, any>;
        };
        const next = pipeDecl.run(stream, p.decodedParams, EMPTY_FACTS);
        stream = provideServicesToStream(
          next,
          servicesByNode.get(p.node.id) ?? [],
        );
        stream = tapStream(stream, p.node.id, runtime, "pipe");
        runtime.recorder?.stepStarted?.(p.node.id);
      }
      runtime.recorder?.stepFinished?.(source.node.id, Date.now() - t0, acquireMs);

      // 4. 终结消费（无终结节点 = plan 以流收尾，阶段 2 不支持，编译期应拦截）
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
      const terminalEff = terminal.decl.run(stream as never, terminal.decodedParams, EMPTY_FACTS) as unknown as Effect.Effect<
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

/** 动态向 Stream 注入能力服务（对应 Effect.provideService 的 Stream 版） */
function provideServicesToStream(
  stream: Stream.Stream<any, DomainError, any>,
  services: ReadonlyArray<ServiceEntry>,
): Stream.Stream<any, DomainError, any> {
  return services.reduce(
    (s, [tag, svc]) => Stream.provideService(tag as Context.Tag<any, any>, svc)(s),
    stream,
  ) as Stream.Stream<any, DomainError, any>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 能力获取：model role → ModelPool lease；Store* → 进程级服务
// ─────────────────────────────────────────────────────────────────────────────

type ServiceEntry = readonly [Context.Tag<any, any>, unknown];

/** 动态向 Effect 注入全部能力服务（fold 内部用） */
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
        // StoreRead：进程级服务（无 lease；search 路径）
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
        // StoreWrite：进程级服务（无 lease；index 路径）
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
      // model role：通过 ModelPool 获取 lease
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
    // 实例身份由后端申报（含 load 时固化的行为参数，如 rerank minScore）
    const lease = yield* _(
      runtime.modelPool.acquire(
        backend.instanceKey(profile),
        () => backend.load(profile),
        (m) => backend.dispose(m),
      ),
    );
    return lease as Lease<unknown>;
  });
}

/** 根据角色返回对应 Service tag */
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
    default:
      throw new Error(`unsupported model role: ${role}`);
  }
}
