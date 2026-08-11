import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { FakeModel, ModelPool, BrokenPool, concurrentDisposeScenario } from "../lease-pool";

describe("P0.6 Lease: ModelPool 缓存命中与引用计数", () => {
  it("并发 acquire 同一 key 返回同一 LoadedModel", async () => {
    const pool = new ModelPool("immediate");
    const prog = Effect.scoped(
      Effect.gen(function* (_) {
        const a = yield* _(pool.acquire("k"));
        const b = yield* _(pool.acquire("k"));
        return a.model === b.model; // 同一实例
      }),
    );
    expect(await Effect.runPromise(prog)).toBe(true);
    // scope 结束后引用计数归 0 -> 卸载
    expect(pool.isLoaded("k")).toBe(false);
  });

  it("所有 Lease 归还后才卸载（immediate）", async () => {
    const pool = new ModelPool("immediate");
    // 两个并发 scope 各持有一份 lease；都不结束时实例不应卸载
    const prog = Effect.scoped(
      Effect.gen(function* (_) {
        const a = yield* _(pool.acquire("k"));
        // 内层再 acquire，引用计数 = 2
        const inner = yield* _(Effect.scoped(
          Effect.gen(function* (_) {
            yield* _(pool.acquire("k"));
            expect(pool.refCountOf("k")).toBe(2);
            expect(pool.isLoaded("k")).toBe(true);
            return "inner-done";
          }),
        ));
        // 内层归还 -> 计数 1，仍未卸载
        expect(pool.refCountOf("k")).toBe(1);
        expect(pool.isLoaded("k")).toBe(true);
        return { inner, modelDisposed: a.model.isDisposed() };
      }),
    );
    const r = await Effect.runPromise(prog);
    expect(r.inner).toBe("inner-done");
    expect(r.modelDisposed).toBe(false); // 外层 lease 仍持有
    expect(pool.isLoaded("k")).toBe(false); // 全部归还后卸载
  });

  it("noop 策略：最后归还不卸载（远程后端语义）", async () => {
    const pool = new ModelPool("noop");
    const prog = Effect.scoped(Effect.gen(function* (_) {
      const a = yield* _(pool.acquire("k"));
      return a;
    }));
    await Effect.runPromise(prog);
    expect(pool.isLoaded("k")).toBe(true); // noop 保留
  });
});

describe("P0.6 Lease: E13 复现（BrokenPool = 现状 search-service）", () => {
  it("并发 dispose 共享实例导致 Object is disposed", async () => {
    const pool = new BrokenPool();
    const [shortR, longR] = await Effect.runPromise(concurrentDisposeScenario(pool));
    // 短任务先结束并 dispose 共享实例
    expect(shortR.ok).toBe(true);
    // 长任务随后访问已 disposed 的共享实例 -> E13 硬失败
    expect(longR.ok).toBe(false);
    expect(longR.reason).toBe("Object is disposed");
    // 现状：进程此后停在 Error 状态，不是降级
    expect(pool.getShared()?.isDisposed()).toBe(true);
  });
});

describe("P0.6 Lease: E13 解决（ModelPool 引用计数）", () => {
  it("并发任务各自 Lease，最后一个归还才卸载，无 Object is disposed", async () => {
    const pool = new ModelPool("immediate");
    const [shortR, longR] = await Effect.runPromise(concurrentDisposeScenario(pool));
    expect(shortR.ok).toBe(true);
    expect(longR.ok).toBe(true); // 关键：不再 disposed
    expect(longR.reason).toBeUndefined();
    // 两个任务都归还后卸载
    expect(pool.isLoaded("embed.default")).toBe(false);
  });

  it("实例只加载一次（缓存命中），不因并发重复加载", async () => {
    const pool = new ModelPool("immediate");
    const prog = Effect.scoped(
      Effect.gen(function* (_) {
        const a = yield* _(pool.acquire("k"));
        const b = yield* _(pool.acquire("k"));
        return { same: a.model === b.model, loads: a.model.loadCount };
      }),
    );
    const r = await Effect.runPromise(prog);
    expect(r.same).toBe(true);
    expect(r.loads).toBe(1); // 只构造一次
  });
});

describe("P0.6 Lease: FakeModel 行为", () => {
  it("dispose 后 embed 抛错", () => {
    const m = new FakeModel("k");
    m.embed("x");
    expect(m.embedCount).toBe(1);
    m.dispose();
    expect(() => m.embed("y")).toThrow("Object is disposed");
    expect(m.isDisposed()).toBe(true);
  });
});
