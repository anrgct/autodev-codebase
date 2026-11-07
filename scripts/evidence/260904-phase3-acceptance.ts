/**
 * 阶段 3 验收脚本（场景 C 断言组 C-1~C-7 + 终止三分支 + 轮间取消 + 多变体 + SubPlan + setPolicy）
 *
 * 测试分层口径（task doc Wave 7）：
 *   - 正确性断言全部在 Fake 层（Fake Generate 返回预设改写、Fake StoreRead 按
 *     查询向量区分轮次）；使用真实 search.two-hop / search.multi-query Plan 模板；
 *   - e2e（真实 llamacpp embed + LLM generate）单独执行：
 *     npx tsx src/cli.ts search2 "<q>" --plan two-hop -p demo2 --report --trace-content
 *   - Musique 召回评测留阶段 4（评测脚本迁移）。
 *
 * 运行：npx tsx scripts/evidence/260904-phase3-acceptance.ts
 */
import { Effect } from "effect";
import { Schema } from "effect";
import type * as Context from "effect/Context";
import { compilePlan } from "../../src2/kernel/compiler/compiler";
import { explain } from "../../src2/kernel/compiler/explain";
import { foldPlan, type FoldRuntime } from "../../src2/kernel/compiler/fold";
import { makeDefaultStepRegistry } from "../../src2/platform/node/app-layer";
import { makeModelPool } from "../../src2/capability/pool/model-pool";
import { makeBackendRegistry, type BackendFactory } from "../../src2/capability/registry";
import { makeProfileTable } from "../../src2/capability/profiles";
import { makeRunContext, BudgetLedger } from "../../src2/kernel/runtime/run-context";
import { Roles } from "../../src2/capability/roles";
import { searchDefaultPlan } from "../../src2/plans/search-default";
import { searchTwoHopPlan } from "../../src2/plans/search-two-hop";
import { searchMultiQueryPlan } from "../../src2/plans/search-multi-query";
import type { PlanPatch } from "../../src2/kernel/patch/schema";
import type { HitSet, Hit } from "../../src2/contracts/hit";
import type { StoreReadService } from "../../src2/capability/services";
import type { QuerySpec } from "../../src2/contracts/query";
import { spanFromPayload } from "../../src2/contracts/source";
import type { Plan } from "../../src2/kernel/plan/plan";
import { plan as planBuilder } from "../../src2/kernel/plan/builder";
import { makeStepRegistry } from "../../src2/kernel/step/registry";
import type { StepDeclaration } from "../../src2/kernel/step/api";
import { SEARCH_INPUT, QUERY_SPEC, HIT_SET } from "../../src2/contracts/contract";

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Fake 层：EmbedQuery / Generate / Rerank / StoreRead（按查询向量区分轮次）
// ─────────────────────────────────────────────────────────────────────────────

interface FakeWorld {
  /** StoreRead 收到的查询向量序列（C-2 断言：第 2 轮收到改写后查询的向量） */
  storeVectors: ReadonlyArray<number>[];
  /** Generate complete 调用计数与提示 */
  generateCalls: string[];
  /** embed 模型 load/dispose 计数（P3-D1 观测 / 取消归还断言） */
  loads: number;
  disposes: number;
  /** 恒定 docA（round1 向量）或 docB（round2 向量）；同轮同结果模式（gainBelow 场景） */
  mode: "distinct" | "same";
}

function hit(relPath: string, line: number, score: number): Hit {
  return {
    span: spanFromPayload("ws", relPath, line, line + 3),
    score,
    scoreKind: "dense",
    codeChunk: `code of ${relPath}:${line}`,
  };
}

function docA(): Hit[] {
  return [hit("doc-a.ts", 1, 0.9), hit("doc-a.ts", 20, 0.7)];
}
function docB(): Hit[] {
  return [hit("doc-b.ts", 5, 0.95), hit("doc-b.ts", 30, 0.6)];
}

/** Fake 向量：REWRITTEN 查询 → [2]，其余 → [1]（Fake StoreRead 以此区分轮次） */
function fakeVectorFor(text: string): number[] {
  return [text.includes("REWRITTEN") ? 2 : 1];
}

function makeFakeWorld(mode: FakeWorld["mode"] = "distinct"): FakeWorld {
  return { storeVectors: [], generateCalls: [], loads: 0, disposes: 0, mode };
}

const fakeEmbedFactory = (w: FakeWorld): BackendFactory => ({
  backendId: "embed.fake",
  descriptor: { backendId: "embed.fake", deviceClass: "local" },
  instanceKey: () => "embed.fake",
  permits: 1,
  load: () =>
    Effect.sync(() => {
      w.loads += 1;
      return {
        fingerprint: "embed.fake",
        embed: (text: string) => Effect.succeed(fakeVectorFor(text)),
      };
    }),
  dispose: () =>
    Effect.sync(() => {
      w.disposes += 1;
    }),
});

const fakeGenerateFactory = (w: FakeWorld): BackendFactory => ({
  backendId: "generate.fake",
  descriptor: { backendId: "generate.fake", deviceClass: "remote" },
  instanceKey: () => "generate.fake",
  permits: 4,
  load: () =>
    Effect.succeed({
      fingerprint: "generate.fake",
      complete: (messages: ReadonlyArray<{ role: string; content: string }>) =>
        Effect.gen(function* () {
          // 轻微延迟：让取消信号有机会在轮间赢得 race（时序可控）
          yield* Effect.sleep("15 millis");
          const user = messages.find((m) => m.role === "user")?.content ?? "";
          // 存完整 prompt 前缀（120 字符足够覆盖 "Original query:…\n\nContext:\n<summary>"）
          w.generateCalls.push(user.slice(0, 120));
          if (user.startsWith("Original query:")) {
            // rewrite 必须看到 summarize 的产出——否则返回哨兵值，第 2 轮向量不会变成 [2]，
            // 使 C-2 的 [1]→[2] 断言传递性地要求 summarize → rewrite 数据流打通。
            return user.includes("fixed summary text") ? "REWRITTEN round2 query" : "SUMMARY-MISSING";
          }
          // summarize → 固定摘要
          return "fixed summary text";
        }),
    }),
  dispose: () => Effect.succeed(undefined),
});

const fakeRerankFactory = (): BackendFactory => ({
  backendId: "rerank.fake",
  descriptor: { backendId: "rerank.fake", deviceClass: "remote" },
  instanceKey: () => "rerank.fake",
  load: () =>
    Effect.succeed({
      rerank: (_q: string, candidates: ReadonlyArray<{ id: string; score?: number }>) =>
        Effect.succeed(candidates.map((c) => ({ id: c.id, score: c.score ?? 0 }))), // 恒等
    }),
  dispose: () => Effect.succeed(undefined),
});

const fakeStoreRead = (w: FakeWorld): Context.Tag.Service<typeof StoreReadService> => ({
  search: (vector, opts) =>
    Effect.sync(() => {
      w.storeVectors.push([...vector]);
      const round = vector[0] === 2 ? 2 : 1;
      const docs = w.mode === "same" || round === 1 ? docA() : docB();
      return docs.map((h, i) => ({
        id: `r${round}-${i}`,
        score: h.score,
        filePath: h.span.source.relPath,
        codeChunk: h.codeChunk,
        startLine: h.span.startLine,
        endLine: h.span.endLine,
      }));
    }),
});

/** 组装 Fake 运行时（真实 Plan 模板 + fake 后端） */
function makeFakeRuntime(w: FakeWorld, over: Partial<FoldRuntime> = {}) {
  const backendRegistry = makeBackendRegistry();
  backendRegistry.register(fakeEmbedFactory(w));
  backendRegistry.register(fakeGenerateFactory(w));
  backendRegistry.register(fakeRerankFactory());
  const profileTable = makeProfileTable();
  profileTable.bind({ name: "eq", role: Roles.EmbedQuery, backend: "embed.fake" });
  profileTable.bind({ name: "gen", role: Roles.Generate, backend: "generate.fake" });
  profileTable.bind({ name: "rr", role: Roles.Rerank, backend: "rerank.fake" });
  const modelPool = makeModelPool("immediate");
  const runCtx = makeRunContext({ planId: "acceptance", planVersion: 1 });
  const runtime: FoldRuntime = {
    modelPool,
    profileTable,
    backendRegistry,
    storeRead: fakeStoreRead(w),
    recorder: runCtx.report,
    traceContent: true,
    ...over,
  };
  return { runtime, runCtx, modelPool };
}

function makeCompileCtx() {
  const w = makeFakeWorld();
  const backendRegistry = makeBackendRegistry();
  backendRegistry.register(fakeEmbedFactory(w));
  backendRegistry.register(fakeGenerateFactory(w));
  backendRegistry.register(fakeRerankFactory());
  backendRegistry.register({
    backendId: "store.fake",
    descriptor: { backendId: "store.fake", deviceClass: "remote" },
    instanceKey: () => "store.fake",
    load: () => Effect.succeed({}),
    dispose: () => Effect.succeed(undefined),
  });
  const profileTable = makeProfileTable();
  profileTable.bind({ name: "eq", role: Roles.EmbedQuery, backend: "embed.fake" });
  profileTable.bind({ name: "gen", role: Roles.Generate, backend: "generate.fake" });
  profileTable.bind({ name: "rr", role: Roles.Rerank, backend: "rerank.fake" });
  profileTable.bind({ name: "sr", role: Roles.StoreRead, backend: "store.fake" });
  return { registry: makeDefaultStepRegistry(), backendRegistry, profileTable };
}

async function runPlan<O>(
  planObj: Plan,
  patches: ReadonlyArray<PlanPatch>,
  w: FakeWorld,
  runtimeOver: Partial<FoldRuntime> = {},
): Promise<{ ok: true; hitset: O } | { ok: false; error: unknown }> {
  const { runtime } = makeFakeRuntime(w, runtimeOver);
  const compiled = compilePlan(planObj as never, makeCompileCtx(), patches);
  return Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, O>(compiled, { query: "kernel region test" }, runtime)),
  ).then(
    (hitset) => ({ ok: true as const, hitset }),
    (error) => ({ ok: false as const, error }),
  );
}

function reportOf(w_over_runCtx: ReturnType<typeof makeFakeRuntime>["runCtx"]) {
  return w_over_runCtx.report.toRunReport({ runId: "acc", startedAt: 0, durationMs: 1, status: "success" });
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 场景 C：两跳检索（LoopRegion；配置触发非脚本触发）===");

// C-1 配置触发：仅模板选择 + policy 编译出含 LoopRegion 的计划
{
  const ctx = makeCompileCtx();
  const compiled = compilePlan(searchTwoHopPlan as never, ctx, [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 2 } },
  ]);
  const region = compiled.compiledSteps.find((u) => !("decl" in u));
  assert(!!region && region.node.type === "loop", "C-1: 模板 + setPolicy 编译出含 LoopRegion 的计划");
  const exp = explain(compiled);
  const loopNode = exp.nodes.find((n) => n.region === "loop");
  assert(loopNode?.policy?.maxIterations === 2, "C-1: policy 覆盖 maxIterations=2 进 explain");
}

// C-2/C-3/C-4 两跳执行（hopLimit=2：第 1 轮 docA → 改写 → 第 2 轮 docB → 合并）
{
  const w = makeFakeWorld("distinct");
  const { runtime, runCtx } = makeFakeRuntime(w);
  const compiled = compilePlan(
    searchTwoHopPlan as never,
    makeCompileCtx(),
    [{ op: "setPolicy", node: "multi-hop", policy: { maxIterations: 2, gainThreshold: 0.0001 } }],
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      foldPlan<{ query: string }, HitSet>(compiled, { query: "kernel region test" }, runtime),
    ),
  );

  // C-2：第 2 轮 retrieve 收到改写后查询的向量（[2]）；最终 HitSet 为两轮并集
  assert(
    w.storeVectors.length === 2 && w.storeVectors[0][0] === 1 && w.storeVectors[1][0] === 2,
    "C-2: 第 2 轮 retrieve 收到改写后查询的向量（[1] → [2]）",
  );
  const relPaths = new Set(result.hits.map((h) => h.span.source.relPath));
  assert(
    relPaths.has("doc-a.ts") && relPaths.has("doc-b.ts"),
    "C-2: 最终 HitSet 为两轮并集（mergeState 合并语义）",
  );
  assert(w.generateCalls.length >= 4, "C-2: 两轮各执行 summarize + rewrite（Generate 驱动改写）");
  // 因果断言：rewrite 的 prompt 必须包含 summarize 的产出（不只是“被调用”）
  assert(
    w.generateCalls.some((c) => c.startsWith("Original query:") && c.includes("fixed summary text")),
    "C-2: summarize 产出进入 rewrite 提示（summarize → rewrite 数据流打通）",
  );

  // C-3：中间结果可获取（每轮 artifact 稳定命名 + trace-content 内容可读）
  const report = reportOf(runCtx);
  const names = report.artifacts.map((a) => a.name);
  assert(
    names.includes("multi-hop[1]:body/retrieve.hybrid") &&
      names.includes("multi-hop[2]:body/retrieve.hybrid"),
    "C-3: artifacts 含 multi-hop[1/2]:body/retrieve.hybrid（每轮 HitSet）",
  );
  assert(
    names.includes("multi-hop[2]:body/query.rewrite"),
    "C-3: artifacts 含 multi-hop[2]:body/query.rewrite（每轮 QuerySpec）",
  );
  // summarize 的 artifact 同样要落盘且可读（之前只查了 rewrite，summarize 是盲区）
  assert(
    names.includes("multi-hop[1]:body/generate.summarize"),
    "C-3: artifacts 含 multi-hop[1]:body/generate.summarize（每轮摘要）",
  );
  const summaryArt = report.artifacts.find((a) => a.name === "multi-hop[1]:body/generate.summarize");
  const summaryParsed = summaryArt?.content
    ? (JSON.parse(summaryArt.content) as { summaryText?: string })
    : undefined;
  assert(
    summaryParsed?.summaryText === "fixed summary text",
    "C-3: --trace-content 下 summarize artifact 内容可读（rewrite 的上下文来源）",
  );
  const rewriteArt = report.artifacts.find((a) => a.name === "multi-hop[2]:body/query.rewrite");
  const rewriteParsed = rewriteArt?.content ? (JSON.parse(rewriteArt.content) as QuerySpec) : undefined;
  assert(
    rewriteParsed?.raw === "REWRITTEN round2 query",
    "C-3: --trace-content 下 rewrite artifact 内容可读（预设改写文本）",
  );

  // C-4：终止决策四元组（规则/观测值/迭代次数/剩余预算）
  const t = report.control.terminations?.[0];
  assert(
    !!t && t.rule === "hopLimit" && t.iterations === 2 && t.observed === "2/2" && !!t.remainingBudget,
    `C-4: control 含终止决策四元组（${JSON.stringify(t)}）`,
  );
  assert(t?.kind === "normal", "C-4: hopLimit 终止为 normal");

  // P3-D1 观测：modelLoads ≈ 2 轮 × (embed + generate) = 4（不设门槛，仅记录）
  console.log(
    `  [obs] P3-D1: modelLoads=${runtime.modelPool.loadCount}（≈ 2×(embed+generate)），evictions=${runtime.modelPool.evictionCount}`,
  );
}

// C-5 退化等价：maxIterations=1 → 与 search.default 同 Fake 后端下结果一致
{
  const w1 = makeFakeWorld("distinct");
  const r1 = (await runPlan<HitSet>(searchTwoHopPlan as never, [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 1 } },
  ], w1)) as { ok: boolean; hitset?: HitSet };

  const w2 = makeFakeWorld("distinct");
  const r2 = (await runPlan<HitSet>(searchDefaultPlan as never, [], w2)) as { ok: boolean; hitset?: HitSet };

  const key = (h: Hit) => `${h.span.source.relPath}:${h.span.startLine}`;
  const keys1 = r1.hitset?.hits.map(key).sort().join(",");
  const keys2 = r2.hitset?.hits.map(key).sort().join(",");
  assert(r1.ok && r2.ok && keys1 === keys2, `C-5: maxIterations=1 与 search.default 结果一致（${keys1}）`);
}

// C-6 BudgetExhausted：iterations 预算=1 → 第 2 轮前正常终止（degraded，不伪装成功）
{
  const w = makeFakeWorld("distinct");
  const { runtime, runCtx } = makeFakeRuntime(w, { ledger: new BudgetLedger({ iterations: 1 }) });
  const compiled = compilePlan(searchTwoHopPlan as never, makeCompileCtx(), []);
  const result = await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, HitSet>(compiled, { query: "q" }, runtime)),
  );
  assert(result.hits.every((h) => h.span.source.relPath === "doc-a.ts"), "C-6: 预算=1 只执行第 1 轮（仅 docA）");
  assert(w.storeVectors.length === 1, "C-6: 第 2 轮前正常终止（retrieve 仅 1 次）");
  const report = runCtx.report.toRunReport({ runId: "acc", startedAt: 0, durationMs: 1, status: "degraded" });
  const t = report.control.terminations?.[0];
  assert(t?.kind === "budget" && t.rule === "budget.iterations", `C-6: control 记录 BudgetExhausted 原因（${t?.rule}）`);
  assert(report.control.degraded === true, "C-6: status 不伪装 success（degraded）");
}

// C-7 focus 复用：body 内 query.embed/retrieve.hybrid 与 search.default 为同一 kind
{
  const ctx = makeCompileCtx();
  const twoHop = compilePlan(searchTwoHopPlan as never, ctx, []);
  const defaultC = compilePlan(searchDefaultPlan as never, ctx, []);
  const region = twoHop.compiledSteps.find((u) => !("decl" in u));
  if (region && region.body) {
    const bodyKinds = region.body.map((u) => ("decl" in u ? u.node.kind : u.node.type));
    const defaultKinds = defaultC.compiledSteps.map((u) => ("decl" in u ? u.node.kind : u.node.type));
    assert(
      bodyKinds.includes("query.embed") && defaultKinds.includes("query.embed") &&
      bodyKinds.includes("retrieve.hybrid") && defaultKinds.includes("retrieve.hybrid"),
      "C-7: body 内 query.embed/retrieve.hybrid 与 search.default 为同一 StepRegistry kind（D19/CR-S12）",
    );
    // 同一注册表实例解析（kind 相同即同声明——registry 单例）
    assert(
      ctx.registry.get("query.embed") !== undefined && ctx.registry.get("retrieve.hybrid") !== undefined,
      "C-7: 同一 StepRegistry 解析同款声明",
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 终止规则三分支 + 轮间取消 ===");

// hopLimit（默认已验证）；enoughHits / gainBelow
{
  // enoughHits：第 1 轮 docA 命中 2 条 ≥ 2 → 终止
  const w = makeFakeWorld("distinct");
  const { runtime, runCtx } = makeFakeRuntime(w);
  const compiled = compilePlan(searchTwoHopPlan as never, makeCompileCtx(), [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 5, enoughHitsThreshold: 2 } },
  ]);
  const result = await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, HitSet>(compiled, { query: "q" }, runtime)),
  );
  const t = reportOf(runCtx).control.terminations?.[0];
  assert(t?.rule === "enoughHits" && t.iterations === 1, `enoughHits: 阈值命中即停（${t?.observed}）`);
  assert(w.storeVectors.length === 1, "enoughHits: body 仅执行 1 轮（retrieve 计数）");

  // gainBelow：same 模式（第 2 轮 gain=0 < 0.1）→ 第 2 轮后终止
  const w2 = makeFakeWorld("same");
  const { runtime: rt2, runCtx: rc2 } = makeFakeRuntime(w2);
  const compiled2 = compilePlan(searchTwoHopPlan as never, makeCompileCtx(), [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 5, gainThreshold: 0.1 } },
  ]);
  await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, HitSet>(compiled2, { query: "q" }, rt2)),
  );
  const t2 = reportOf(rc2).control.terminations?.[0];
  assert(t2?.rule === "gainBelow" && t2.iterations === 2, `gainBelow: 轮间增益收敛终止（${t2?.observed}）`);
  assert(w2.storeVectors.length === 2, "gainBelow: 执行 2 轮");
}

// 轮间取消：race 外部信号（runMcpSurface 模式）→ lease 归还、无 Fiber 遗留、cancelled 报告可生成
{
  const w = makeFakeWorld("distinct");
  const { runtime, modelPool, runCtx } = makeFakeRuntime(w);
  const compiled = compilePlan(searchTwoHopPlan as never, makeCompileCtx(), [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 5 } },
  ]);
  // 取消信号：第 2 轮向量到达后触发（等 store 收到 2 次后 cancel）
  const cancelSignal = Effect.async<unknown>((resume) => {
    const timer = setInterval(() => {
      if (w.storeVectors.length >= 2) {
        clearInterval(timer);
        resume(Effect.succeed("cancelled"));
      }
    }, 5);
  });
  const exit = await Effect.runPromise(
    Effect.either(
      Effect.race(cancelSignal)(
        Effect.scoped(
          foldPlan<{ query: string }, HitSet>(compiled, { query: "q" }, runtime),
        ),
      ),
    ),
  );
  // race 赢家是取消信号（值 "cancelled"）——program 作为输家被中断
  const cancelledWon = exit._tag === "Right" && exit.right === "cancelled";
  const roundsRan = w.storeVectors.length;
  assert(
    cancelledWon && roundsRan < 5,
    `取消: race 外部信号生效（program 中断于第 ${roundsRan} 轮，非 5 轮跑完）`,
  );
  await new Promise((r) => setTimeout(r, 50)); // 等 finalizer
  assert(w.loads >= 1 && w.disposes === w.loads, `取消: lease 全部归还（loads=${w.loads}, disposes=${w.disposes}）`);
  assert(modelPool.refCountOf("embed.fake") === 0, "取消: ModelPool 无引用残留");
  const report = runCtx.report.toRunReport({ runId: "acc", startedAt: 0, durationMs: 1, status: "cancelled" });
  assert(report.control.cancelled === true, "取消: 四态报告（status=cancelled）可生成");
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 多变体检索（FanOutRegion，CR-S08 交付项）===");

{
  // 并发分支 + RRF 合并排序；Run 上限 2 → peak ≤ 2 + clamp 记录
  const w = makeFakeWorld("distinct");
  const { runtime, runCtx } = makeFakeRuntime(w, { maxConcurrency: 2 });
  const compiled = compilePlan(
    searchMultiQueryPlan as never,
    makeCompileCtx(),
    [
      { op: "setPolicy", node: "variants", policy: { concurrency: 8 } },
      { op: "setParams", node: "variants:expand", params: { maxVariants: 5 } },
    ],
  );
  const result = await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, HitSet>(compiled, { query: "multi variant query" }, runtime)),
  );
  assert(result.hits.length > 0, "multi-query: RRF 合并产出非空结果");
  const report = reportOf(runCtx);
  assert(
    report.resources.peakConcurrency <= 2,
    `multi-query: Run 上限 2 → peakConcurrency ≤ 2（实测 ${report.resources.peakConcurrency}）`,
  );
  const clamp = report.control.concurrencyClamps?.find((c) => c.target === "variants");
  assert(
    !!clamp && clamp.declared === 8 && clamp.effective === 2,
    "multi-query: clamp 声明值 vs 生效值入报告（8 → 2）",
  );

  // bestEffort：单分支 Fake 失败 → 结果仍返回且报告记录失败分支
  const w2 = makeFakeWorld("distinct");
  // fake embed 对含 FAIL 的文本失败：直接构造失败后端
  const failFactory: BackendFactory = {
    backendId: "embed.fail",
    descriptor: { backendId: "embed.fail", deviceClass: "local" },
    instanceKey: () => "embed.fail",
    load: () =>
      Effect.succeed({
        fingerprint: "embed.fail",
        embed: (text: string) =>
          text.includes("FAIL")
            ? Effect.fail({ _tag: "Transient", message: "branch fail" } as never)
            : Effect.succeed(fakeVectorFor(text)),
      }),
    dispose: () => Effect.succeed(undefined),
  };
  const br = makeBackendRegistry();
  br.register(failFactory);
  br.register(fakeGenerateFactory(w2));
  br.register(fakeRerankFactory());
  br.register({
    backendId: "store.fake2",
    descriptor: { backendId: "store.fake2", deviceClass: "remote" },
    instanceKey: () => "store.fake2",
    load: () => Effect.succeed({}),
    dispose: () => Effect.succeed(undefined),
  });
  const pt = makeProfileTable();
  pt.bind({ name: "eq", role: Roles.EmbedQuery, backend: "embed.fail" });
  pt.bind({ name: "gen", role: Roles.Generate, backend: "generate.fake" });
  pt.bind({ name: "rr", role: Roles.Rerank, backend: "rerank.fake" });
  pt.bind({ name: "sr", role: Roles.StoreRead, backend: "store.fake2" });
  const runCtx2 = makeRunContext({ planId: "acceptance", planVersion: 1 });
  const rt2: FoldRuntime = {
    modelPool: makeModelPool("immediate"),
    profileTable: pt,
    backendRegistry: br,
    storeRead: fakeStoreRead(w2),
    recorder: runCtx2.report,
  };
  const compiled2 = compilePlan(searchMultiQueryPlan as never, { registry: makeDefaultStepRegistry(), backendRegistry: br, profileTable: pt }, []);
  // 把 plan 的 failureMode 改为 bestEffort 经 patch 不支持——直接构造（数据变换）
  const body = compiled2.plan.body.nodes.map((n) =>
    n.id === "variants" ? { ...(n as object), failureMode: "bestEffort" } : n,
  );
  const compiled3 = compilePlan({ ...compiled2.plan, body: { nodes: body } } as never, {
    registry: makeDefaultStepRegistry(),
    backendRegistry: br,
    profileTable: pt,
  }, []);
  const result2 = await Effect.runPromise(
    Effect.scoped(
      foldPlan<{ query: string }, HitSet>(
        compiled3,
        { query: "FAIL seed; good variant query" },
        rt2,
      ),
    ),
  );
  const report2 = reportOf(runCtx2);
  const failArt = report2.artifacts.find((a) => a.name.includes("failed"));
  assert(
    result2.hits.length > 0 && !!failArt,
    "multi-query bestEffort: 失败分支剔除但结果仍返回且报告记录失败",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== SubPlan 机制（跨领域组合唯一机制；场景 J 验收在阶段 4）===");

{
  // 注册 plan 引用执行正确 + facts 隔离（imports 显式）+ 预算共享
  const reg = makeDefaultStepRegistry();
  const T_INNER: StepDeclaration<{ query: string }, { query: string }> = {
    kind: "acc.inner",
    input: SEARCH_INPUT,
    output: SEARCH_INPUT,
    params: { schema: Schema.Unknown, default: {} },
    requires: [],
    onFailure: "fail",
    emits: [],
    defaultPinned: false,
    run: (input) => Effect.succeed({ ...input, query: `${input.query}+inner` }),
  };
  reg.register(T_INNER);
  const innerPlan = planBuilder(SEARCH_INPUT).step(T_INNER).build({ id: "acc.inner.plan" });
  const plans = (id: string) => (id === "acc.inner.plan" ? innerPlan : undefined) as never;

  const outer = planBuilder(SEARCH_INPUT)
    .subPlan({ id: "call-inner", plan: "acc.inner.plan", output: SEARCH_INPUT })
    .build({ id: "acc.outer" });
  const { runtime } = makeFakeRuntime(makeFakeWorld());
  const compiled = compilePlan(outer as never, { registry: reg, plans });
  const out = await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, { query: string }>(compiled, { query: "seed" }, runtime)),
  );
  assert(out.query === "seed+inner", "SubPlan: 注册 plan 引用执行正确（子计划产出透传）");

  // 递归检测编译期报错
  const selfRef = planBuilder(SEARCH_INPUT)
    .subPlan({ id: "self", plan: "acc.self", output: SEARCH_INPUT })
    .build({ id: "acc.self" });
  const plans2 = (id: string) => (id === "acc.self" ? selfRef : undefined) as never;
  let recursionCaught = false;
  try {
    compilePlan(selfRef as never, { registry: reg, plans: plans2 });
  } catch {
    recursionCaught = true;
  }
  assert(recursionCaught, "SubPlan: 直接递归编译期报错");

  // 深度超限报错（链 5 层，默认上限 4）
  const chain: Record<string, Plan> = {};
  const leaf = innerPlan;
  const mk = (id: string, next: string | undefined): Plan =>
    next
      ? planBuilder(SEARCH_INPUT).subPlan({ id: "s", plan: next, output: SEARCH_INPUT }).build({ id })
      : leaf;
  for (let i = 5; i >= 1; i--) chain[`L${i}`] = mk(`L${i}`, i < 5 ? `L${i + 1}` : undefined);
  const plans3 = (id: string) => chain[id] as never;
  let depthCaught = false;
  try {
    compilePlan(chain["L1"] as never, { registry: reg, plans: plans3 });
  } catch (e) {
    depthCaught = String((e as Error).message).includes("nesting depth");
  }
  assert(depthCaught, "SubPlan: 嵌套深度超限编译期报错（默认 4）");

  // 预算共享：子计划内 Loop 消耗同一账本（inner 含 loop 的变体）
  const loopInner = (() => {
    // query.parse → Loop(maxIterations=3) → project——复用 two-hop 模板太重；
    // 用最小 loop：直接引用 two-hop 的 State 机制成本高，此处验证账本共享用轻量指标：
    // ledger 在 SubPlan 执行前后 iterations 计数由 inner loop 驱动。
    // 为避免重复建设，这里用 two-hop 作为 inner（预算断言其 iterations 消费入同一账本）。
    return searchTwoHopPlan as unknown as Plan;
  })();
  const plans4 = (id: string) => (id === "search.two-hop" ? loopInner : undefined) as never;
  const outerTwo = planBuilder(SEARCH_INPUT)
    .subPlan({ id: "call-twohop", plan: "search.two-hop", output: HIT_SET })
    .build({ id: "acc.outer.twohop" });
  const w4 = makeFakeWorld("distinct");
  const ledger = new BudgetLedger({});
  const { runtime: rt4 } = makeFakeRuntime(w4, { ledger });
  const compiled4 = compilePlan(outerTwo as never, {
    ...makeCompileCtx(),
    plans: plans4,
  });
  await Effect.runPromise(
    Effect.scoped(foldPlan<{ query: string }, HitSet>(compiled4, { query: "q" }, rt4)),
  );
  assert(
    ledger.iterationCount >= 2,
    `SubPlan: 子计划 Loop 消费共享账本（iterations=${ledger.iterationCount}）`,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== setPolicy 覆盖生效（非法值编译期报错已在单测覆盖，此处轻量复验）===");

{
  const ctx = makeCompileCtx();
  const compiled = compilePlan(searchTwoHopPlan as never, ctx, [
    { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 1 } },
  ]);
  const regionNode = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as {
    terminate: ReadonlyArray<{ kind: string; maxIterations?: number }>;
  };
  assert(
    regionNode.terminate.find((r) => r.kind === "hopLimit")?.maxIterations === 1,
    "setPolicy: maxIterations 覆盖生效",
  );
  let caught = false;
  try {
    compilePlan(searchTwoHopPlan as never, ctx, [
      { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 0 } },
    ]);
  } catch {
    caught = true;
  }
  assert(caught, "setPolicy: 非法值（maxIterations=0）编译期报错");
}

// ─────────────────────────────────────────────────────────────────────────────
console.log(`\n=== 验收结果：${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  process.exit(1);
}
