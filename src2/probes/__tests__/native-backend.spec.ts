import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { readFileSync, existsSync } from "fs";
import { parse as parseJsonc } from "jsonc-parser";
import {
  makeSimulatedNative,
  bareNative,
  uninterruptibleNative,
  measureCancelLatency,
  loadNativeEmbedder,
} from "../native-backend";

// 读取 autodev-config.json 的 native gguf 路径（jsonc 含注释）
function readGgufPath(): string | null {
  try {
    const cfg = parseJsonc(readFileSync("autodev-config.json", "utf8")) as Record<string, unknown>;
    const p = cfg["embedderGgufPath"];
    return typeof p === "string" ? p : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 模拟机制验证（P0.4 核心）：bare vs uninterruptible 的取消延迟
// nativeDuration=150ms, cancelAfter=30ms → 剩余 native ≈120ms
// ─────────────────────────────────────────────────────────────────────────────
const NATIVE_MS = 150;
const CANCEL_AFTER = 30;

describe("P0.4 native 取消延迟: 模拟验证（§8.5）", () => {
  it("bare tryPromise：取消立刻返回，cancelDelay ≈ 0（底层 native 继续）", async () => {
    const call = makeSimulatedNative(NATIVE_MS);
    const m = await measureCancelLatency(bareNative(call), CANCEL_AFTER);
    // 期望：timeout 在 30ms 触发，bare 立刻响应取消，cancelDelay 接近 0
    expect(m.timedOut).toBe(true);
    expect(m.cancelDelayMs).toBeLessThan(40);
  });

  it("uninterruptible tryPromise：取消等 native 完成，cancelDelay 与剩余 native 同阶", async () => {
    const call = makeSimulatedNative(NATIVE_MS);
    const m = await measureCancelLatency(uninterruptibleNative(call), CANCEL_AFTER);
    // 期望：timeout 在 30ms 触发，但 native 不可中断，等 ~120ms 完成
    expect(m.timedOut).toBe(true);
    expect(m.cancelDelayMs).toBeGreaterThan(60); // 明显延迟
  });

  it("uninterruptible 的 cancelDelay 远大于 bare（核心对比）", async () => {
    const bare = await measureCancelLatency(bareNative(makeSimulatedNative(NATIVE_MS)), CANCEL_AFTER);
    const uni = await measureCancelLatency(uninterruptibleNative(makeSimulatedNative(NATIVE_MS)), CANCEL_AFTER);
    // uninterruptible 的取消延迟应至少是 bare 的数倍
    expect(uni.cancelDelayMs).toBeGreaterThan(bare.cancelDelayMs * 2);
  });

  it("正常完成（无取消）：uninterruptibleNative 返回值正确", async () => {
    const r = await Effect.runPromise(uninterruptibleNative(makeSimulatedNative(20, "vec")));
    expect(r).toBe("vec");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 真实 llama.cpp native adapter（gguf 可用时跑）
// ─────────────────────────────────────────────────────────────────────────────
const ggufPath = readGgufPath();
const ggufOk = !!ggufPath && existsSync(ggufPath);

describe("P0.4 native: 真实 llama.cpp embed", () => {
  it("加载 gguf 并返回非空向量（uninterruptible 包装）", async () => {
    if (!ggufOk) return; // 无 gguf 则跳过
    const embedder = await loadNativeEmbedder(ggufPath!);
    try {
      const vec = await Effect.runPromise(embedder.embed("hello world"));
      expect(Array.isArray(vec)).toBe(true);
      expect(vec.length).toBeGreaterThan(0);
    } finally {
      await Effect.runPromise(embedder.dispose());
    }
  }, 60000);

  it("不存在的模型路径 → ModelLoadFailed", async () => {
    const r = await Effect.runPromise(Effect.either(
      Effect.tryPromise({
        try: () => loadNativeEmbedder("/no/such/model.gguf"),
        catch: (e) => e,
      }),
    ));
    expect(r._tag).toBe("Left"); // 抛出（ModelLoadFailed）
  });
});
