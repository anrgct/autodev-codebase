/**
 * 阶段 3 Wave 4 单测：Generate 域 ops（summarize/rewrite/expand）+ hit.mergeRrf
 * + two-hop 状态步骤 + Generate 远程后端（fake fetch 契约测试，§15.2 conformance）
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Schema } from "effect";
import { generateSummarizeStep, queryRewriteStep, queryExpandStep } from "../generate";
import { hitMergeRrfStep, mergeRrf } from "../hit";
import { twoHopInitStep, twoHopMergeStateStep, mergeTwoHopState } from "../two-hop";
import { GenerateService } from "../../capability/services";
import { makeGenerateRemoteFactory } from "../../capability/backends/generate";
import type { Hit, HitSet } from "../../contracts/hit";
import type { QuerySpec } from "../../contracts/query";
import { makeQuerySpec } from "../../contracts/query";
import { factsOf, publishFacts, ROOT_LAYER } from "../../contracts/runfacts";
import { spanFromPayload } from "../../contracts/source";

// ── fixtures ─────────────────────────────────────────────────────────────────

function makeHit(relPath: string, start: number, score: number): Hit {
  return {
    span: spanFromPayload("ws", relPath, start, start + 5),
    score,
    scoreKind: "dense",
    codeChunk: `content of ${relPath} L${start}`,
  };
}

function makeHitSet(hits: ReadonlyArray<Hit>): HitSet {
  return { hits: [...hits].sort((a, b) => b.score - a.score), stats: { candidates: hits.length, deduped: 0 } };
}

const q = (raw: string, over: Partial<QuerySpec> = {}): QuerySpec =>
  ({ ...makeQuerySpec({ raw }), ...over }) as QuerySpec;

/** 预设回复的 Fake Generate service */
function fakeGenerate(reply: string) {
  return {
    complete: vi.fn((_messages: ReadonlyArray<{ content: string }>) => Effect.succeed(reply)),
    fingerprint: "fake.generate",
  };
}

/** 注入 GenerateService 执行步骤 */
async function runWithGenerate<R>(eff: Effect.Effect<unknown, never, GenerateService>, svc: unknown) {
  return Effect.runPromise(
    eff.pipe(Effect.provideService(GenerateService, svc as never)) as Effect.Effect<unknown, never, never>,
  );
}

// ── generate.summarize ───────────────────────────────────────────────────────

describe("generate.summarize", () => {
  it("HitSet → SummaryContext：内嵌原查询（facts reads）+ 截断拼接", async () => {
    const svc = fakeGenerate("summary of hits");
    const facts = factsOf(publishFacts(ROOT_LAYER, { "query.spec@1": q("user auth") }));
    const hits = makeHitSet([
      makeHit("src/a.ts", 1, 0.9),
      makeHit("src/b.ts", 10, 0.8),
    ]);
    const out = (await runWithGenerate(
      generateSummarizeStep.run(hits, { topK: 2, maxChars: 100 }, facts) as never,
      svc,
    )) as { originalQuery: QuerySpec; summaryText: string };
    expect(out.summaryText).toBe("summary of hits");
    expect(out.originalQuery.raw).toBe("user auth");
    // prompt 含两个命中内容
    const messages = svc.complete.mock.calls[0][0];
    expect(messages[1].content).toContain("content of src/a.ts L1");
    expect(messages[1].content).toContain("content of src/b.ts L10");
  });

  it("topK 截断：只带前 K 个命中", async () => {
    const svc = fakeGenerate("s");
    const facts = factsOf(publishFacts(ROOT_LAYER, { "query.spec@1": q("x") }));
    const hits = makeHitSet([makeHit("a.ts", 1, 0.9), makeHit("b.ts", 1, 0.8), makeHit("c.ts", 1, 0.7)]);
    await runWithGenerate(
      generateSummarizeStep.run(hits, { topK: 1, maxChars: 100 }, facts) as never,
      svc,
    );
    const messages = svc.complete.mock.calls[0][0];
    expect(messages[1].content).toContain("a.ts");
    expect(messages[1].content).not.toContain("c.ts");
  });
});

// ── query.rewrite ────────────────────────────────────────────────────────────

describe("query.rewrite", () => {
  it("SummaryContext → QuerySpec：改写文本 + 继承过滤参数", async () => {
    const svc = fakeGenerate('"  rewritten query text  "');
    const out = (await runWithGenerate(
      queryRewriteStep.run(
        { originalQuery: q("original", { limit: 10, minScore: 0.3 }), summaryText: "ctx" },
        {},
        factsOf(ROOT_LAYER),
      ) as never,
      svc,
    )) as QuerySpec;
    expect(out.raw).toBe("rewritten query text"); // 去引号空白
    expect(out.text).toBe("rewritten query text");
    expect(out.limit).toBe(10);
    expect(out.minScore).toBe(0.3);
  });

  it("LLM 返回空串/纯空白 → 回退原查询（防空向量硬失败）", async () => {
    const original = q("original", { limit: 10, minScore: 0.3 });
    for (const reply of ["", "   ", "\n\t"]) {
      const svc = fakeGenerate(reply);
      const out = (await runWithGenerate(
        queryRewriteStep.run(
          { originalQuery: original, summaryText: "ctx" },
          {},
          factsOf(ROOT_LAYER),
        ) as never,
        svc,
      )) as QuerySpec;
      expect(out).toBe(original); // 原对象直接回退
    }
  });
});

// ── query.expand（规则式） ────────────────────────────────────────────────────

describe("query.expand（规则式）", () => {
  it("生成去重变体并截断到 maxVariants", () => {
    const variants = queryExpandStep.run(q("how to find user authentication"), { maxVariants: 2 }, factsOf(ROOT_LAYER));
    const out = Effect.runSync(variants as never) as ReadonlyArray<QuerySpec>;
    expect(out.length).toBeLessThanOrEqual(2);
    expect(out[0].raw).toBe("how to find user authentication");
  });

  it("分号拆分多主题", () => {
    const out = Effect.runSync(
      queryExpandStep.run(q("user auth; database migration"), { maxVariants: 4 }, factsOf(ROOT_LAYER)) as never,
    ) as ReadonlyArray<QuerySpec>;
    const raws = out.map((v) => v.raw);
    expect(raws).toContain("user auth");
    expect(raws).toContain("database migration");
  });

  it("继承 pathFilters/limit", () => {
    const out = Effect.runSync(
      queryExpandStep.run(q("a; b", { pathFilters: ["src/**"] }), { maxVariants: 4 }, factsOf(ROOT_LAYER)) as never,
    ) as ReadonlyArray<QuerySpec>;
    for (const v of out) expect(v.pathFilters).toEqual(["src/**"]);
  });
});

// ── hit.mergeRrf ─────────────────────────────────────────────────────────────

describe("hit.mergeRrf（RRF 融合，迁移自评测脚本）", () => {
  it("score = Σ 1/(K + rank)，同 hit 跨分支累加、排序正确", () => {
    const h1 = makeHit("a.ts", 1, 0.9);
    const h2 = makeHit("b.ts", 1, 0.8);
    const h3 = makeHit("c.ts", 1, 0.95);
    // 分支1排名：a(rank0), b(rank1)；分支2排名：c(rank0), a(rank1)
    // （直接构造有序 hits，不经 makeHitSet 重排）
    const ordered = (hits: ReadonlyArray<Hit>): HitSet => ({ hits: [...hits], stats: { candidates: hits.length, deduped: 0 } });
    const merged = mergeRrf(
      [
        { ok: true, value: ordered([h1, h2]) },
        { ok: true, value: ordered([h3, h1]) },
      ],
      60,
    );
    // a 出现在两个分支的 rank 0/1：1/60 + 1/61 最大
    expect(merged.hits[0].span.source.relPath).toBe("a.ts");
    expect(merged.hits[0].score).toBeCloseTo(1 / 60 + 1 / 61, 8);
    expect(merged.hits[0].scoreKind).toBe("hybrid-rrf");
    expect(merged.stats.candidates).toBe(4);
    expect(merged.stats.deduped).toBe(1); // a 跨分支去重
  });

  it("失败分支自动跳过", () => {
    const merged = mergeRrf(
      [
        { ok: false, error: "boom" },
        { ok: true, value: makeHitSet([makeHit("a.ts", 1, 0.5)]) },
      ],
      60,
    );
    expect(merged.hits.length).toBe(1);
  });

  it("步骤声明契约（branch.result@1 → hit.set@2）", () => {
    expect(hitMergeRrfStep.input.contractId).toBe("branch.result");
    expect(hitMergeRrfStep.output.contractId).toBe("hit.set");
    expect(hitMergeRrfStep.output.version).toBe(2);
  });
});

// ── two-hop 状态步骤 ─────────────────────────────────────────────────────────

describe("twohop.init / twohop.mergeState", () => {
  it("init：currentQuery = 原始查询、累计空", () => {
    const s = Effect.runSync(twoHopInitStep.run(q("hello"), {}, factsOf(ROOT_LAYER)) as never) as {
      currentQuery: QuerySpec;
    };
    expect(s.currentQuery.raw).toBe("hello");
  });

  it("mergeState：合并去重、推进查询、增益计算", () => {
    const h1 = makeHit("a.ts", 1, 0.9);
    const h2 = makeHit("b.ts", 1, 0.8);
    const s0 = {
      currentQuery: q("q1"),
      accumulatedHits: makeHitSet([h1]),
      currentHits: makeHitSet([h1, h2]), // 本轮 1 新 1 旧
      rewrittenQuery: q("q2"),
    };
    const s1 = mergeTwoHopState(s0);
    expect(s1.accumulatedHits.hits.length).toBe(2); // a + b 去重
    expect(s1.currentQuery.raw).toBe("q2"); // 推进到改写查询
    expect(s1.lastGain).toBeCloseTo(0.5, 8); // 1 新 / 2 本轮
    expect(s1.rewrittenQuery).toBeUndefined(); // 单次消费
  });

  it("mergeState：无新增 → gain 0（gainBelow 触发源）", () => {
    const h1 = makeHit("a.ts", 1, 0.9);
    const s1 = mergeTwoHopState({
      currentQuery: q("q1"),
      accumulatedHits: makeHitSet([h1]),
      currentHits: makeHitSet([h1]),
    });
    expect(s1.lastGain).toBe(0);
    expect(s1.currentQuery.raw).toBe("q1"); // 无改写保持原查询
  });

  it("mergeState：改写为空串/纯空白 → 不推进（保持原查询）", () => {
    for (const raw of ["", "   "]) {
      const s1 = mergeTwoHopState({
        currentQuery: q("q1"),
        accumulatedHits: makeHitSet([makeHit("a.ts", 1, 0.9)]),
        currentHits: makeHitSet([]),
        rewrittenQuery: q(raw),
      });
      expect(s1.currentQuery.raw).toBe("q1");
    }
  });

  it("契约标签", () => {
    expect(twoHopInitStep.output.contractId).toBe("twohop.state");
    expect(twoHopMergeStateStep.input.contractId).toBe(twoHopMergeStateStep.output.contractId);
  });
});

// ── Generate 远程后端（fake fetch conformance） ──────────────────────────────

describe("Generate 远程后端（§15.2 conformance）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("openai-compatible：chat/completions 请求形状与响应解析", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: " hi " } }] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const factory = makeGenerateRemoteFactory({
      backendId: "generate.openai.test",
      provider: "openai-compatible",
      baseUrl: "http://localhost:8080/v1/",
      modelId: "test-model",
      apiKey: "sk-x",
    });
    expect(factory.descriptor.deviceClass).toBe("remote");
    expect(factory.permits).toBe(4);
    const model = await Effect.runPromise(factory.load({} as never)) as {
      complete: (m: ReadonlyArray<{ role: string; content: string }>) => Effect.Effect<string, never>;
    };
    const out = await Effect.runPromise(model.complete([{ role: "user", content: "hi" }]) as never);
    expect(out).toBe("hi");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8080/v1/chat/completions"); // 尾斜杠归一
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-x");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("test-model");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("ollama：/api/chat 请求形状与响应解析", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: { content: "ok" } }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const factory = makeGenerateRemoteFactory({
      backendId: "generate.ollama.test",
      provider: "ollama",
      baseUrl: "http://localhost:11434",
      modelId: "qwen",
    });
    const model = await Effect.runPromise(factory.load({} as never)) as {
      complete: (m: ReadonlyArray<{ role: string; content: string }>) => Effect.Effect<string, never>;
    };
    const out = await Effect.runPromise(model.complete([{ role: "user", content: "hi" }]) as never);
    expect(out).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:11434/api/chat");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("qwen");
    expect(body.stream).toBe(false);
  });

  it("HTTP 非 200 → Transient 错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("boom", { status: 500 })),
    );
    const factory = makeGenerateRemoteFactory({
      backendId: "generate.err.test",
      provider: "openai-compatible",
      baseUrl: "http://localhost:1/v1",
      modelId: "m",
    });
    const model = await Effect.runPromise(factory.load({} as never)) as {
      complete: (m: ReadonlyArray<{ role: string; content: string }>) => Effect.Effect<string, never>;
    };
    await expect(
      Effect.runPromise(Effect.flip(model.complete([{ role: "user", content: "x" }]) as never)),
    ).resolves.toMatchObject({ _tag: "Transient" });
  });
});

// 引用 Schema 保持 import 检查通过（params schema 声明在步骤内）
void Schema;
