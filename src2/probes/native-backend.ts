/**
 * P0.4 Native 后端探针（设计文档 §8.5）
 *
 * 验证目标：
 *   1. bare Effect.tryPromise：取消时 effect 立刻返回（≈0 延迟），底层 native 调用仍在后台
 *      继续到结束 —— 此时 Lease finalizer 已执行，sequence/context 归还与真实使用重叠（E19）
 *   2. Effect.uninterruptible(Effect.tryPromise(...))：取消时等待当前粗粒度 native 调用完成，
 *      取消延迟与单次调用耗时同阶；调用结束后才归还 sequence/context
 *   3. native adapter 的每个粗粒度出口（embed/rerank/decode）必须逐个包 uninterruptible，
 *      不能依赖调用方在外层包一次
 *
 * 设计文档观测值：不包 uninterruptible 时取消延迟约为单次调用耗时的 0.06 倍（几乎立刻）；
 * 包上之后取消延迟与单次调用耗时同阶。
 */
import { Effect } from "effect";
import { Transient, ModelLoadFailed, type DomainError } from "./schema-proto";

// ─────────────────────────────────────────────────────────────────────────────
// 模拟粗粒度 native 调用
// native 调用（llama.cpp embed/decode）本质不可 abort：setTimeout 一旦触发必然跑到结束，
// 模拟其"无法中途终止"的特性（与远程 HTTP 的可 abort 形成对照）。
// ─────────────────────────────────────────────────────────────────────────────
export function makeSimulatedNative(durationMs: number, resolveValue = "ok"): () => Promise<string> {
  return () =>
    new Promise<string>((resolve) => {
      // 无 abort 通道：调用方即使丢弃 Promise，定时器仍触发（模拟 native 不可中断）
      setTimeout(() => resolve(resolveValue), durationMs);
    });
}

/** bare tryPromise —— §8.5 的错误用法（取消立刻返回，底层继续，资源归还与使用重叠） */
export function bareNative<T>(call: () => Promise<T>): Effect.Effect<T, DomainError, never> {
  return Effect.tryPromise({
    try: call,
    catch: (e) => new Transient({ message: String((e as Error)?.message ?? e) }),
  });
}

/** uninterruptible tryPromise —— §8.5 的正确用法（取消等 native 完成） */
export function uninterruptibleNative<T>(call: () => Promise<T>): Effect.Effect<T, DomainError, never> {
  return Effect.uninterruptible(
    Effect.tryPromise({
      try: call,
      catch: (e) => new Transient({ message: String((e as Error)?.message ?? e) }),
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 取消延迟测量
//
// 用 Effect.timeout(cancelAfter) 包裹 nativeEff，记录"发取消信号到 effect 真正终止"的延迟。
//   cancelDelay = elapsed - cancelAfter
//   bare:           cancelDelay ≈ 0（立刻响应取消，底层 native 继续）
//   uninterruptible: cancelDelay ≈ 剩余 native 耗时（等调用完成）
// ─────────────────────────────────────────────────────────────────────────────
export interface CancelLatency {
  elapsedMs: number;
  cancelDelayMs: number; // elapsed - cancelAfter
  timedOut: boolean;
}

export async function measureCancelLatency<A, E>(
  nativeEff: Effect.Effect<A, E, never>,
  cancelAfterMs: number,
): Promise<CancelLatency> {
  const t0 = Date.now();
  const r = await Effect.runPromise(Effect.either(Effect.timeout(`${cancelAfterMs} millis`)(nativeEff)));
  const elapsedMs = Date.now() - t0;
  return {
    elapsedMs,
    cancelDelayMs: Math.max(0, elapsedMs - cancelAfterMs),
    timedOut: r._tag === "Left",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 真实 llama.cpp native adapter（@realtimex/node-llama-cpp）
// 每个粗粒度出口（embed）逐个包 uninterruptible。
// ─────────────────────────────────────────────────────────────────────────────
export interface NativeEmbedder {
  embed(text: string): Effect.Effect<number[], DomainError, never>;
  dispose(): Effect.Effect<void, never, never>;
}

export async function loadNativeEmbedder(modelPath: string, gpuLayers?: number): Promise<NativeEmbedder> {
  const { getLlama, LlamaLogLevel } = await import("@realtimex/node-llama-cpp");
  // 用结构化类型装载 ctx/model，避免复杂泛型；as any 仅用于跨包加载边界
  interface NativeCtx {
    getEmbeddingFor(t: string): Promise<{ vector: Iterable<number> }>;
    dispose(): Promise<unknown>;
  }
  let ctx: NativeCtx | null = null;
  let model: { dispose(): Promise<unknown> } | null = null;
  try {
    const llama = await getLlama({ logLevel: LlamaLogLevel.disabled });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loaded = (await llama.loadModel({ modelPath, gpuLayers })) as any;
    model = loaded as { dispose(): Promise<unknown> };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx = (await loaded.createEmbeddingContext({ batchSize: loaded.trainContextSize })) as any;
  } catch (e) {
    throw new ModelLoadFailed({ message: String((e as Error)?.message ?? e), configPath: modelPath });
  }
  const capturedCtx = ctx as NonNullable<typeof ctx>;
  const capturedModel = model as NonNullable<typeof model>;
  return {
    embed(text: string) {
      // §8.5：native 粗粒度出口逐个包 uninterruptible
      return uninterruptibleNative(async () => {
        const emb = await capturedCtx.getEmbeddingFor(text);
        return Array.from(emb.vector);
      });
    },
    dispose() {
      return Effect.tryPromise({
        try: async () => {
          await capturedCtx.dispose().catch(() => {});
          await capturedModel.dispose().catch(() => {});
        },
        catch: (e) => new Transient({ message: String(e) }),
      }).pipe(
        Effect.catchAll(() => Effect.succeed(undefined)),
      ) as unknown as Effect.Effect<void, never, never>;
    },
  };
}
