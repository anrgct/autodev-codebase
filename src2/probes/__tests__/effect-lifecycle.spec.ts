import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { Unauthorized, Transient } from "../schema-proto";
import {
  runCliSurface,
  runMcpSurface,
  makeCleanupProbe,
  makeCleanupProgram,
  makeCancellableProgram,
  externalCancelSignal,
} from "../effect-lifecycle";

describe("P0.5 Surface: CLI scope 完全清理（无资源/Fiber 泄漏）", () => {
  it("所有 scope finalizer 执行 + forked fiber finalizer 执行（无 Fiber 泄漏）", async () => {
    const probe = makeCleanupProbe(3);
    const r = await runCliSurface(makeCleanupProgram(probe));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe("main-done");
    expect(probe.finalizersRan).toEqual([true, true, true]);
    // 关键：fork 的后台 fiber 在主 scope 关闭时被取消并执行其 finalizer
    expect(probe.forkedFiberFinalizerRan).toBe(true);
  });

  it("错误路径也触发 scope 清理（finalizer 在失败时执行）", async () => {
    const probe = makeCleanupProbe(2);
    const prog = Effect.gen(function* (_) {
      yield* _(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            probe.finalizersRan[0] = true;
          }),
        ),
      );
      return yield* _(Effect.fail(new Unauthorized({ message: "no key" })));
    });
    const r = await runCliSurface(prog);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error._tag).toBe("Unauthorized");
    expect(probe.finalizersRan[0]).toBe(true);
  });
});

describe("P0.5 Surface: 归并（surface 唯一归并点）", () => {
  it("领域错误透传", async () => {
    const r = await runCliSurface(Effect.fail(new Transient({ message: "flaky" })));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error._tag).toBe("Transient");
  });

  it("Effect.timeout 的 TimeoutException 归并为 Transient", async () => {
    const prog = Effect.timeout("10 millis")(Effect.never) as unknown as Effect.Effect<unknown, never, never>;
    const r = await runCliSurface(Effect.gen(function* (_) {
      return yield* _(prog);
    }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error._tag).toBe("Transient");
  });
});

describe("P0.5 Surface: MCP cancel 经 race 触发清理", () => {
  it("外部取消信号触发 scope finalizer（不用 Fiber.interrupt）", async () => {
    const fin = { ran: false };
    const r = await runMcpSurface(makeCancellableProgram(fin), externalCancelSignal(20));
    // cancel signal 胜出 -> program 经 race 内部取消 -> finalizer 执行
    expect(fin.ran).toBe(true);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe("cancelled");
  });
});

describe("P0.5 Surface: 并发请求 scope 隔离（MCP 并发安全）", () => {
  it("两个并发 CLI surface 各自独立清理，互不串扰", async () => {
    const probeA = makeCleanupProbe(2);
    const probeB = makeCleanupProbe(2);
    await Promise.all([runCliSurface(makeCleanupProgram(probeA)), runCliSurface(makeCleanupProgram(probeB))]);
    expect(probeA.finalizersRan).toEqual([true, true]);
    expect(probeA.forkedFiberFinalizerRan).toBe(true);
    expect(probeB.finalizersRan).toEqual([true, true]);
    expect(probeB.forkedFiberFinalizerRan).toBe(true);
  });

  it("并发中一个取消不影响另一个的 scope", async () => {
    const finKeep = { ran: false };
    const finCancel = { ran: false };
    // 一个正常完成，一个被 cancel；各自 scope 独立
    await Promise.all([
      runCliSurface(
        Effect.gen(function* (_) {
          yield* _(Effect.addFinalizer(() => Effect.sync(() => { finKeep.ran = true; })));
          yield* _(Effect.sleep("40 millis"));
          return "kept";
        }),
      ),
      runMcpSurface(makeCancellableProgram(finCancel), externalCancelSignal(15)),
    ]);
    expect(finKeep.ran).toBe(true); // 正常完成也清理
    expect(finCancel.ran).toBe(true); // 取消也清理
  });
});
