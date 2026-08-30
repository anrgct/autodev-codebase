/**
 * Fold —— 把 CompiledPlan 的 Sequence 左折叠为 Effect（设计 §6.5 / D9）
 *
 * 每个节点统一执行：
 *   1. 建立 Step scope
 *   2. 通过 ModelPool 获取所需能力租约（D9：步骤不直接访问 ModelPool）
 *   3. 把 lease.model 包装成 Service，用 Effect.provideService 注入步骤 Effect
 *   4. 执行步骤（错误策略：阶段 1 只 fail，degrade/substitute 留后续）
 *   5. 记录计数与 timing（StepRecorder）
 *   6. Step scope 关闭 → lease 自动归还（引用计数 -1）
 *   7. 输出传给下一节点
 *
 * 模型角色（EmbedQuery/Rerank/SpanScore）走 ModelPool；StoreRead 用进程级服务。
 */
import { Effect, Scope, Context } from "effect";
import { EMPTY_FACTS } from "../../contracts/runfacts";
import type { DomainError } from "../../probes/schema-proto";
import type { CompiledPlan, CompiledStep } from "./compiler";
import { Roles, requiresModelPool } from "../../capability/roles";
import type { ModelPool } from "../../capability/pool/model-pool";
import type { Lease } from "../../capability/pool/lease";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";
import {
  EmbedQueryService,
  RerankService,
  SpanScoreService,
  StoreReadService,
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
}

export interface FoldRuntime {
  readonly modelPool: ModelPool;
  readonly profileTable: ProfileTable;
  readonly backendRegistry: BackendRegistry;
  /** 进程级 StoreRead 服务（无模型，不走 ModelPool） */
  readonly storeRead: Context.Tag.Service<typeof StoreReadService>;
  readonly recorder?: StepRecorder;
}

// ─────────────────────────────────────────────────────────────────────────────
// foldPlan：主入口（左折叠）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 CompiledPlan 折叠为单个 Effect。
 * 输入值依次流经每个 compiled step，输出最终结果。
 * scope 保证所有 lease 归还。
 */
export function foldPlan<I, O>(
  compiled: CompiledPlan,
  input: I,
  runtime: FoldRuntime,
): Effect.Effect<O, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    let value: unknown = input;
    for (const cs of compiled.compiledSteps) {
      value = yield* _(runStep(cs, value, runtime));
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
// 能力获取：model role → ModelPool lease；StoreRead → 进程级服务
// ─────────────────────────────────────────────────────────────────────────────

type ServiceEntry = readonly [Context.Tag<any, any>, unknown];

function acquireServices(
  cs: CompiledStep,
  runtime: FoldRuntime,
): Effect.Effect<ReadonlyArray<ServiceEntry>, DomainError, Scope.Scope> {
  return Effect.gen(function* (_) {
    const entries: ServiceEntry[] = [];
    for (const role of cs.node.requires) {
      if (!requiresModelPool(role)) {
        // StoreRead：进程级服务（无 lease）
        entries.push([StoreReadService as unknown as Context.Tag<any, any>, runtime.storeRead]);
        continue;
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
    case Roles.Rerank:
      return RerankService as unknown as Context.Tag<any, any>;
    case Roles.SpanScore:
      return SpanScoreService as unknown as Context.Tag<any, any>;
    default:
      throw new Error(`unsupported model role: ${role}`);
  }
}
