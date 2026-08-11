/**
 * P0.6 Lease 原型（设计文档 §8.2 两级生命周期 / §8.3 immediate 策略）
 *
 * 验证目标：
 *   1. 并发获取同一 key 时 Pool 返回同一 LoadedModel（缓存命中）
 *   2. 所有 Lease 归还（Scope finalizer）后才卸载（引用计数 + immediate）
 *   3. 复现 E13：并发 dispose 共享实例 -> Object is disposed；Lease 引用计数解决
 *
 * 设计：
 *   - Lease 寿命 = 单 step/region scope；归还在 Scope finalizer，业务代码无 dispose。
 *   - LoadedModel 寿命 = Pool scope；最后一个 Lease 归还才 dispose（immediate）。
 *   - 对比 BrokenPool：finalizer 直接 dispose 共享实例，复现现状 search-service 的 E13。
 */
import { Effect, Scope } from "effect";

// ─────────────────────────────────────────────────────────────────────────────
// FakeModel：模拟真实模型实例（native 或远程代理），追踪 disposed 状态
// ─────────────────────────────────────────────────────────────────────────────
export class FakeModel {
  readonly key: string;
  /** 加载次数（验证缓存命中 / 重复加载） */
  loadCount = 0;
  /** 推理调用次数 */
  embedCount = 0;
  private _disposed = false;

  constructor(key: string) {
    this.key = key;
    this.loadCount = 1;
  }

  isDisposed(): boolean {
    return this._disposed;
  }

  /** 模拟一次推理；若已 disposed 抛 E13 的典型错误 */
  embed(input: string): number[] {
    if (this._disposed) {
      throw new Error("Object is disposed");
    }
    this.embedCount += 1;
    return [input.length];
  }

  dispose(): void {
    this._disposed = true;
  }
}

/** 业务代码持有的只读视图：持有模型引用，不管理生命周期 */
export interface Lease<T> {
  readonly key: string;
  readonly model: T;
}

class LeaseImpl<T> implements Lease<T> {
  constructor(readonly key: string, readonly model: T, private readonly onRelease: (key: string) => void) {}
  /** 由 Pool finalizer 调用，业务代码不直接调用 */
  release(): void {
    this.onRelease(this.key);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ModelPool（正确实现，immediate 策略）
//
// acquire 在 Scope 内获取 Lease，Scope 结束 finalizer 自动归还（引用计数 -1）；
// 引用计数归 0 且策略为 immediate 时卸载 LoadedModel。
// ─────────────────────────────────────────────────────────────────────────────
export type EvictionPolicy = "noop" | "immediate";

interface PoolEntry {
  readonly model: FakeModel;
  refCount: number;
}

export class ModelPool {
  private cache = new Map<string, PoolEntry>();
  readonly policy: EvictionPolicy;

  constructor(policy: EvictionPolicy = "immediate") {
    this.policy = policy;
  }

  /** 观测：是否仍在缓存中（未卸载） */
  isLoaded(key: string): boolean {
    return this.cache.has(key);
  }

  /** 观测：当前引用计数 */
  refCountOf(key: string): number {
    return this.cache.get(key)?.refCount ?? 0;
  }

  /** 在 Scope 内获取租约；Scope 结束自动归还 */
  acquire(key: string): Effect.Effect<Lease<FakeModel>, never, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => {
        let entry = this.cache.get(key);
        if (!entry) {
          entry = { model: new FakeModel(key), refCount: 0 };
          this.cache.set(key, entry);
        }
        entry.refCount += 1;
        return new LeaseImpl<FakeModel>(key, entry.model, (k) => this.release(k));
      }),
      (lease) => Effect.sync(() => (lease as LeaseImpl<FakeModel>).release()),
    );
  }

  private release(key: string): void {
    const entry = this.cache.get(key);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount <= 0 && this.policy === "immediate") {
      entry.model.dispose();
      this.cache.delete(key);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// BrokenPool（复现 E13：现状 search-service 的并发 dispose 行为）
//
// 缓存单一共享实例（模拟 Manager 的单例 embedder）；finalizer 直接 dispose
// 共享实例，不计数。并发任务中先结束的 scope 会 dispose 掉另一任务正在用的实例。
// ─────────────────────────────────────────────────────────────────────────────
export class BrokenPool {
  private shared: FakeModel | null = null;

  acquire(key: string): Effect.Effect<Lease<FakeModel>, never, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => {
        if (!this.shared) this.shared = new FakeModel(key);
        return new LeaseImpl<FakeModel>(key, this.shared, () => this.brokenRelease());
      }),
      (lease) => Effect.sync(() => (lease as LeaseImpl<FakeModel>).release()),
    );
  }

  /** E13 根因：不管是否还有人在用，直接 dispose */
  private brokenRelease(): void {
    this.shared?.dispose();
  }

  getShared(): FakeModel | null {
    return this.shared;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 并发任务探针：两个 scoped 任务并发 acquire 同一 key
// 短任务先结束，触发 finalizer；长任务随后访问 model。
// 返回每个任务的结果（ok / Object is disposed）。
// ─────────────────────────────────────────────────────────────────────────────
export interface TaskResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly embedCountSeen: number;
}

/**
 * 在一个持有 Lease 的 scope 里 sleep holdMs（模拟推理中），随后尝试 embed。
 * holdMs 交错制造"先归还后使用"的时间窗。
 */
function leaseTask(
  pool: { acquire: (key: string) => Effect.Effect<Lease<FakeModel>, never, Scope.Scope> },
  key: string,
  holdMs: number,
): Effect.Effect<TaskResult, never, Scope.Scope> {
  return Effect.gen(function* (_) {
    const lease = yield* _(pool.acquire(key));
    yield* _(Effect.sleep(`${holdMs} millis`));
    // 先结束任务的 finalizer 可能已 dispose 共享实例
    try {
      lease.model.embed("query");
      return { ok: true, embedCountSeen: lease.model.embedCount };
    } catch (e) {
      return { ok: false, reason: (e as Error).message, embedCountSeen: lease.model.embedCount };
    }
  });
}

/** 并发运行两个任务（短 + 长），短任务先归还触发 dispose 窗口 */
export function concurrentDisposeScenario(
  pool: { acquire: (key: string) => Effect.Effect<Lease<FakeModel>, never, Scope.Scope> },
  key = "embed.default",
): Effect.Effect<readonly [TaskResult, TaskResult], never, never> {
  const shortTask = Effect.scoped(leaseTask(pool, key, 10));
  const longTask = Effect.scoped(leaseTask(pool, key, 40));
  return Effect.all([shortTask, longTask], { concurrency: 2 }) as Effect.Effect<
    readonly [TaskResult, TaskResult],
    never,
    never
  >;
}
