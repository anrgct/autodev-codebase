/**
 * P0.5 单一 Surface 边界验证（设计文档 §3 / §9.5）
 *
 * 验证目标：
 *   1. 每次命令/请求只运行一次 Effect.runPromise（surface 是唯一 Promise 边界）
 *   2. Scope 在 runPromise 完成后完全清理：所有 finalizer 执行，无遗留资源
 *   3. fork 的 attached fiber 在 scope 关闭时被取消并执行其 finalizer（无 Fiber 泄漏）
 *   4. 并发请求的 Scope 互不串扰（MCP 并发安全）
 *   5. 取消经 effect 内部传播（race），不用 Fiber.interrupt（见 P0.3 约束）
 *
 * CLI 与 MCP surface 共用 runAtSurface 归并出口；MCP 额外 race 一个外部取消信号。
 */
import { Effect, Scope } from "effect";
import { runAtSurface, type DomainError } from "./schema-proto";

export type SurfaceResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: DomainError };

/**
 * CLI surface：一次 runPromise + 归并。program 在自有 Scope 内运行，结束即清理。
 * runPromise 只在此处出现一次。
 */
export async function runCliSurface<A, E>(
  program: Effect.Effect<A, E, Scope.Scope>,
): Promise<SurfaceResult<A>> {
  return runAtSurface(Effect.scoped(program)) as unknown as Promise<SurfaceResult<A>>;
}

/**
 * MCP surface：一次 runPromise + race(外部取消信号) + 归并。
 * 外部取消（MCP cancel / Ctrl-C）→ onCancel 完成 → race 内部取消 program → scope finalizer 执行。
 * 用 race 是因为 MCP 取消是异步外部信号，自然适配 Effect.async + race；
 * Fiber.interrupt 同样可靠（只要 fork 与 interrupt 在同一持续运行的 scope 内）。
 */
export async function runMcpSurface<A, E>(
  program: Effect.Effect<A, E, Scope.Scope>,
  onCancel: Effect.Effect<unknown, never, never>,
): Promise<SurfaceResult<A>> {
  const scoped = Effect.scoped(program);
  return runAtSurface(Effect.race(onCancel)(scoped)) as unknown as Promise<SurfaceResult<A>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 清理探针：注册多个 scope finalizer + fork 一个带 finalizer 的 attached fiber，
// 用于验证 scope 关闭时全部清理、无 Fiber 泄漏。
// ─────────────────────────────────────────────────────────────────────────────
export interface CleanupProbe {
  /** 每个 scope finalizer 是否执行（按注册顺序） */
  finalizersRan: boolean[];
  /** fork 的后台 fiber 的 finalizer 是否执行（验证无 Fiber 泄漏） */
  forkedFiberFinalizerRan: boolean;
  mainValue?: string;
}

export function makeCleanupProbe(finalizerCount: number): CleanupProbe {
  return { finalizersRan: new Array(finalizerCount).fill(false), forkedFiberFinalizerRan: false };
}

/** program：注册 finalizer + fork 后台 fiber（带 finalizer）+ 返回主值 */
export function makeCleanupProgram(probe: CleanupProbe): Effect.Effect<string, never, Scope.Scope> {
  return Effect.gen(function* (_) {
    for (let i = 0; i < probe.finalizersRan.length; i++) {
      const idx = i;
      yield* _(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            probe.finalizersRan[idx] = true;
          }),
        ),
      );
    }
    // fork 一个 attached 后台 fiber（长任务 + finalizer），scope 关闭时应被取消并执行 finalizer
    yield* _(
      Effect.fork(
        Effect.scoped(
          Effect.gen(function* (_) {
            yield* _(
              Effect.addFinalizer(() => Effect.sync(() => { probe.forkedFiberFinalizerRan = true; })),
            );
            yield* _(Effect.sleep("30 seconds")); // 后台长任务
          }),
        ),
      ),
    );
    // 让 forked fiber 有机会启动
    yield* _(Effect.sleep("20 millis"));
    probe.mainValue = "main-done";
    return "main-done";
  });
}

/** 可取消 program：注册 finalizer + 长等待（用于验证 cancel 经 race 触发清理） */
export function makeCancellableProgram(finalizer: { ran: boolean }): Effect.Effect<string, never, Scope.Scope> {
  return Effect.gen(function* (_) {
    yield* _(Effect.addFinalizer(() => Effect.sync(() => { finalizer.ran = true; })));
    yield* _(Effect.sleep("30 seconds"));
    return "done";
  });
}

/** 外部取消信号：cancelAfterMs 后完成（模拟 MCP cancel notification） */
export function externalCancelSignal(cancelAfterMs: number): Effect.Effect<unknown, never, never> {
  return Effect.async<unknown>((resume) => {
    setTimeout(() => resume(Effect.succeed("cancelled")), cancelAfterMs);
  });
}
