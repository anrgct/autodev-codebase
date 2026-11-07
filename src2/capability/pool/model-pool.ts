/**
 * ModelPool —— 能力实现实例的加载、共享、驱逐（设计 §8.1/§8.2 / D10 / P3-D7）
 *
 * ModelPool 是正确性设施，不是性能优化（设计 §8.1，P0 探针 E13 确认）。
 * 解决现状"谁可以释放实例"在无单一所有者时无法用编码纪律解决的问题：
 *   - 实例归 ModelPool 所有，业务代码只持有 Lease
 *   - Lease 在 step scope 结束时自动归还（finalizer），引用计数 -1
 *   - LoadedModel 驱逐由 EvictionPolicy 集中决策
 *
 * 两级生命周期（设计 §8.2）：
 *   Lease 寿命 = 单 step/region scope（scope finalizer 归还）
 *   LoadedModel 寿命 = pool scope（最后一个 lease 归还才 dispose，immediate 策略）
 *
 * 并发首次加载用 Deferred 记忆 in-flight 结果（设计 §8.2），避免重复加载和实例泄漏：
 *   第一个 acquire 开始 loader() 并挂起；第二个并发 acquire 看到 in-flight entry，
 *   refCount++ 后 await 同一个 Deferred；loader 完成后两者都解除。
 *
 * 阶段 3（P3-D7 第三层）：实例级调用互斥。BackendFactory 申报 permits
 * （native=1，远程可>1）；实例 entry 建 Semaphore，单次调用期间持有。
 * lease 引用计数只管"谁能访问"，Semaphore 管"同时几个调用在跑"——职责分离，
 * 前两层并发控制（runMax clamp / Region 声明）配错也不崩模型。
 * 调用互斥经 Proxy 包装实现：模型对象上 Effect 返回的方法被包 withPermits(1)，
 * 非函数属性与同步值透传；dispose 收到的是原始模型（非代理）。
 *
 * 阶段 1 策略（约束 #5）：immediate（本地后端保守默认）+ noop（远程后端）。
 * retain 留阶段 5。
 */
import { Effect, Scope, Deferred } from "effect";
import { Transient, type DomainError } from "../../probes/schema-proto";
import { LeaseImpl, type Lease } from "./lease";

export type EvictionPolicy = "noop" | "immediate";

interface PoolEntry {
  /** in-flight 加载的 Deferred；加载完成后置 null（已加载则直接读 model） */
  deferred: Deferred.Deferred<unknown, DomainError> | null;
  /** 加载完成后的实例（加载中为 null；dispose 收原始实例） */
  model: unknown | null;
  /** 实例的代理视图（调用经 Semaphore 互斥；lease.model 返回它） */
  modelView: unknown | null;
  /** 实例对应的释放函数（与 loader 配对，由 Backend 提供） */
  disposer: ((m: unknown) => Effect.Effect<void, never>) | null;
  /** 实例级调用互斥信号量（P3-D7） */
  semaphore: Effect.Semaphore | null;
  refCount: number;
}

export class ModelPool {
  private readonly entries = new Map<string, PoolEntry>();
  readonly policy: EvictionPolicy;
  private _loadCount = 0;
  private _evictionCount = 0;
  private _activeCalls = 0;
  private _peakCalls = 0;

  constructor(policy: EvictionPolicy = "immediate") {
    this.policy = policy;
  }

  /** 观测：成功加载次数（并发去重后每次真实 load 计 1；RunReport resources.modelLoads） */
  get loadCount(): number {
    return this._loadCount;
  }

  /** 观测：驱逐次数（immediate 策略下引用计数归零触发的 dispose；RunReport resources.evictions） */
  get evictionCount(): number {
    return this._evictionCount;
  }

  /** 观测：实例 Semaphore 当前持有中的调用数（P3-D7） */
  get activeCalls(): number {
    return this._activeCalls;
  }

  /** 观测：Semaphore 峰值持有数（RunReport resources.peakConcurrency 接线源之一） */
  get peakCalls(): number {
    return this._peakCalls;
  }

  private callEntered(): void {
    this._activeCalls += 1;
    if (this._activeCalls > this._peakCalls) this._peakCalls = this._activeCalls;
  }

  private callExited(): void {
    this._activeCalls -= 1;
  }

  /** 观测：key 是否已加载 */
  isLoaded(key: string): boolean {
    const e = this.entries.get(key);
    return !!e && e.model !== null;
  }

  /** 观测：当前引用计数 */
  refCountOf(key: string): number {
    return this.entries.get(key)?.refCount ?? 0;
  }

  /**
   * 在 Scope 内获取能力实例租约。
   *
   * @param key      缓存 key（Profile 指纹）
   * @param loader   加载函数（miss 时调用，Backend 提供）
   * @param disposer 释放函数（immediate 驱逐时调用，与 loader 配对）
   * @param permits  实例级并发许可（BackendFactory 申报，缺省 1；P3-D7）
   *
   * 并发首次加载去重：第二个并发 acquire 看到 in-flight Deferred，await 同一结果。
   * loader 失败时 entry 被删除（tapError），所有等待者收到错误；下次 acquire 重新加载。
   */
  acquire<T>(
    key: string,
    loader: () => Effect.Effect<T, DomainError>,
    disposer: (model: T) => Effect.Effect<void, never>,
    permits = 1,
  ): Effect.Effect<Lease<T>, DomainError, Scope.Scope> {
    const pool = this;
    return Effect.acquireRelease(
      Effect.gen(function* (_) {
        const existing = pool.entries.get(key);

        if (existing) {
          // 并发命中：in-flight 或已加载
          existing.refCount += 1;
          if (existing.modelView !== null) {
            return new LeaseImpl<T>(key, existing.modelView as T, (k) => pool.release(k));
          }
          if (existing.deferred !== null) {
            // 等待第一个 acquire 的 loader 完成
            const model = (yield* _(Deferred.await(existing.deferred))) as T;
            return new LeaseImpl<T>(key, model, (k) => pool.release(k));
          }
          // 不应发生（model 与 deferred 不能同时为空）
          existing.refCount -= 1;
          return yield* _(
            Effect.fail(new Transient({ message: "pool entry in inconsistent state" })),
          );
        }

        // 首次加载：创建 entry + Deferred，同步注册后开始 loader
        const deferred = yield* _(Deferred.make<unknown, DomainError>());
        const semaphore = Effect.unsafeMakeSemaphore(Math.max(1, permits));
        const entry: PoolEntry = {
          deferred,
          model: null,
          modelView: null,
          disposer: null,
          semaphore,
          refCount: 1,
        };
        pool.entries.set(key, entry);

        const model = yield* _(
          loader().pipe(
            // 失败：清理 entry，让下次 acquire 重新加载；唤醒所有等待者
            Effect.tapError((e) =>
              Effect.gen(function* () {
                pool.entries.delete(key);
                yield* _(Deferred.fail(deferred, e));
              }),
            ),
          ),
        );
        // 成功：记录实例与 disposer，唤醒等待者；lease.model 是互斥代理视图
        pool._loadCount += 1;
        entry.model = model;
        entry.modelView = pool.wrapModel(model, semaphore);
        entry.disposer = disposer as (m: unknown) => Effect.Effect<void, never>;
        entry.deferred = null;
        yield* _(Deferred.succeed(deferred, entry.modelView));
        return new LeaseImpl<T>(key, entry.modelView as T, (k) => pool.release(k));
      }),
      (lease) => Effect.sync(() => (lease as LeaseImpl<T>).release()),
    );
  }

  /**
   * 调用互斥代理（P3-D7）：模型方法返回 Effect → 包 withPermits(1)；
   * 同步值/非函数透传。峰值观测在 permit 获取/释放点记账。
   */
  private wrapModel(model: unknown, sem: Effect.Semaphore): unknown {
    if (typeof model !== "object" || model === null) return model;
    const pool = this;
    return new Proxy(model, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function" || prop === "then") return v;
        const fn = v as (...args: unknown[]) => unknown;
        return function wrapped(...args: unknown[]) {
          const result = fn.apply(target, args);
          if (isEffectLike(result)) {
            // callEntered 在 permit 获取后、Effect 开始前记账；onExit 配对退出
            return sem.withPermits(1)(
              Effect.suspend(() => {
                pool.callEntered();
                return result as Effect.Effect<unknown, DomainError>;
              }).pipe(
                Effect.onExit(() => Effect.sync(() => pool.callExited())),
              ),
            ) as unknown;
          }
          return result;
        };
      },
    });
  }

  private release(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount <= 0 && this.policy === "immediate") {
      // 引用计数归零：释放实例（immediate 策略）
      if (entry.model !== null && entry.disposer !== null) {
        this._evictionCount += 1;
        // dispose 是 Effect，但 release 在 scope finalizer（同步回调）内执行。
        // 用 Effect.runFork 异步执行；若 dispose 需要 uninterruptible（native），
        // 由 disposer 自身保证（约束 #3：native adapter 逐个出口包 uninterruptible）。
        Effect.runFork(entry.disposer(entry.model));
      }
      this.entries.delete(key);
    }
  }
}

/** Effect 形状探测（代理包装判定用；Effect 是 lazy 值，包装不触发执行） */
function isEffectLike(v: unknown): boolean {
  return typeof v === "object" && v !== null && "_op" in v;
}

/** 创建 ModelPool（默认 immediate） */
export function makeModelPool(policy: EvictionPolicy = "immediate"): ModelPool {
  return new ModelPool(policy);
}
