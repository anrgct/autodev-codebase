/**
 * ModelPool —— 能力实现实例的加载、共享、驱逐（设计 §8.1/§8.2 / D10）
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
  /** 加载完成后的实例（加载中为 null） */
  model: unknown | null;
  /** 实例对应的释放函数（与 loader 配对，由 Backend 提供） */
  disposer: ((m: unknown) => Effect.Effect<void, never>) | null;
  refCount: number;
}

export class ModelPool {
  private readonly entries = new Map<string, PoolEntry>();
  readonly policy: EvictionPolicy;
  private _loadCount = 0;
  private _evictionCount = 0;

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
   *
   * 并发首次加载去重：第二个并发 acquire 看到 in-flight Deferred，await 同一结果。
   * loader 失败时 entry 被删除（tapError），所有等待者收到错误；下次 acquire 重新加载。
   */
  acquire<T>(
    key: string,
    loader: () => Effect.Effect<T, DomainError>,
    disposer: (model: T) => Effect.Effect<void, never>,
  ): Effect.Effect<Lease<T>, DomainError, Scope.Scope> {
    const pool = this;
    return Effect.acquireRelease(
      Effect.gen(function* (_) {
        const existing = pool.entries.get(key);

        if (existing) {
          // 并发命中：in-flight 或已加载
          existing.refCount += 1;
          if (existing.model !== null) {
            return new LeaseImpl<T>(key, existing.model as T, (k) => pool.release(k));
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
        const entry: PoolEntry = { deferred, model: null, disposer: null, refCount: 1 };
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
        // 成功：记录实例与 disposer，唤醒等待者
        pool._loadCount += 1;
        entry.model = model;
        entry.disposer = disposer as (m: unknown) => Effect.Effect<void, never>;
        entry.deferred = null;
        yield* _(Deferred.succeed(deferred, model));
        return new LeaseImpl<T>(key, model, (k) => pool.release(k));
      }),
      (lease) => Effect.sync(() => (lease as LeaseImpl<T>).release()),
    );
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

/** 创建 ModelPool（默认 immediate） */
export function makeModelPool(policy: EvictionPolicy = "immediate"): ModelPool {
  return new ModelPool(policy);
}

