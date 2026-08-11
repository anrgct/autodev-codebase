import { describe, it, expect, beforeAll } from "vitest";
import { Effect, Fiber } from "effect";
import {
  abortableRequest,
  remoteJson,
  statusToError,
  makeOllamaEmbedder,
  makeFakeFetcher,
  globalFetcher,
} from "../remote-backend";

describe("P0.3 远程后端: 取消语义", () => {
  it("Effect.timeout 取消时 abort 在途请求", async () => {
    const ff = makeFakeFetcher();
    ff.setNeverComplete();
    // effect 3.22: Effect.timeout 超时会 fail with TimeoutException（非 Option）
    const prog = Effect.timeout("20 millis")(abortableRequest(ff, "http://x"));
    const r = await Effect.runPromise(Effect.either(prog));
    expect(r._tag).toBe("Left");
    expect(ff.abortCalled).toBe(true);
  });

  it("race 胜出方返回，另一方被取消并 abort", async () => {
    const ff = makeFakeFetcher();
    ff.setNeverComplete();
    const prog = Effect.race(Effect.sleep("15 millis"))(abortableRequest(ff, "http://x"));
    await Effect.runPromise(prog);
    expect(ff.abortCalled).toBe(true);
  });

  it("外部取消信号经 race 内部传播触发 abort（MCP/Ctrl-C 取消方案）", async () => {
    const ff = makeFakeFetcher();
    ff.setNeverComplete();
    // 外部信号（如 MCP cancel）→ Effect.async → race 内部取消 program → finalizer 执行
    const cancelSignal = Effect.async<unknown>((resume) => {
      setTimeout(() => resume(Effect.succeed("cancelled")), 20);
    });
    const prog = Effect.race(cancelSignal)(abortableRequest(ff, "http://x"));
    await Effect.runPromise(prog);
    expect(ff.abortCalled).toBe(true);
  });

  it("Fiber.interrupt（同 scope 内 fork+interrupt）触发 abort", async () => {
    const ff = makeFakeFetcher();
    ff.setNeverComplete();
    // fork 与 interrupt 必须在同一持续运行的 scope/gen 内，
    // 拆到独立 runPromise 会因 root scope 提前关闭而中断未执行的 fiber。
    await Effect.runPromise(
      Effect.gen(function* (_) {
        const fiber = yield* _(Effect.fork(abortableRequest(ff, "http://x")));
        yield* _(Effect.sleep("20 millis"));
        yield* _(Fiber.interrupt(fiber));
      }),
    );
    expect(ff.abortCalled).toBe(true);
  });
});

describe("P0.3 远程后端: HTTP 状态码 → 领域错误映射", () => {
  it("401 → Unauthorized", () => {
    expect(statusToError(401, "no key")?._tag).toBe("Unauthorized");
  });
  it("429 → RateLimited", () => {
    expect(statusToError(429, "slow down")?._tag).toBe("RateLimited");
  });
  it("503 → Transient", () => {
    expect(statusToError(503, "down")?._tag).toBe("Transient");
  });
  it("200 → null（无错误）", () => {
    expect(statusToError(200, "")).toBeNull();
  });

  it("remoteJson 把 401 映射为 Unauthorized", async () => {
    const ff = makeFakeFetcher({ status: 401, body: { e: "bad" } });
    const r = await Effect.runPromise(Effect.either(remoteJson(ff, "http://x")));
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") expect(r.left._tag).toBe("Unauthorized");
  });
});

describe("P0.3 远程后端: 响应解析", () => {
  it("正常 JSON 返回解析对象", async () => {
    const ff = makeFakeFetcher({ status: 200, body: { embedding: [0.1, 0.2] } });
    const r = await Effect.runPromise(remoteJson<{ embedding: number[] }>(ff, "http://x"));
    expect(r.embedding).toEqual([0.1, 0.2]);
  });

  it("无效 JSON → MalformedResponse", async () => {
    const ff = makeFakeFetcher();
    ff.setResponse(new Response("not json at all", { status: 200 }));
    const r = await Effect.runPromise(Effect.either(remoteJson(ff, "http://x")));
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") expect(r.left._tag).toBe("MalformedResponse");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 真实 ollama 探针（可达且 F2LLM 已拉取时才跑）
// ─────────────────────────────────────────────────────────────────────────────
let ollamaModel: string | null = null;
beforeAll(async () => {
  try {
    const r = await fetch("http://localhost:11434/api/tags");
    if (!r.ok) return;
    const j = (await r.json()) as { models?: { name: string }[] };
    const names = j.models?.map((m) => m.name) ?? [];
    ollamaModel = names.find((n) => n.includes("F2LLM")) ?? null;
  } catch {
    ollamaModel = null;
  }
});

describe("P0.3 远程后端: 真实 ollama embed（F2LLM-v2-80M）", () => {
  it("返回非空向量数组", async () => {
    if (!ollamaModel) return; // 不可达则跳过（不计为失败）
    const emb = makeOllamaEmbedder(globalFetcher, "http://localhost:11434", ollamaModel);
    const vec = await Effect.runPromise(emb.embed("hello world"));
    expect(Array.isArray(vec)).toBe(true);
    expect(vec.length).toBeGreaterThan(0);
  });

  it("未知模型 → 领域错误（验证错误归并端到端）", async () => {
    const emb = makeOllamaEmbedder(globalFetcher, "http://localhost:11434", "definitely-not-a-model:latest");
    const r = await Effect.runPromise(Effect.either(emb.embed("x")));
    expect(r._tag).toBe("Left");
    if (r._tag === "Left") {
      // ollama 对未知模型返回 404/500，映射为 Transient
      expect(["Transient", "MalformedResponse", "Unauthorized", "RateLimited"]).toContain(r.left._tag);
    }
  });
});
