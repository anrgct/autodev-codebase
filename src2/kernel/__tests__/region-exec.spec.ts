/**
 * 阶段 3 Wave 3 单测：Region 执行器（Loop / FanOut / SubPlan）+ 并发控制 + 预算
 *
 * 覆盖（Wave 3 任务清单）：
 *   1. Loop：迭代执行 + lens 读写 + project 投影；per-step lease（P3-D1：
 *      modelLoads ≈ 迭代数 × body 模型步骤数，immediate 下每轮重载）；
 *      终止三分支（hopLimit/enoughHits/gainBelow）+ 决策四元组入报告；
 *      BudgetExhausted 正常终止（iterations 预算=1 → 第 2 轮前停止，degraded）；
 *      每轮 artifact `regionId.iteration.stepId`；
 *   2. FanOut：有界并发（runMax=2 + 5 项 → peak ≤2）；failureMode 三态；
 *   3. SubPlan：imports facts 投影 + 报告路径前缀；
 *   4. ModelPool 实例 Semaphore：permits=1 串行化 + permits=2 并发（P3-D7）；
 *   5. 取消：轮间中断 → lease 归还（dispose 计数）。
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema, Fiber } from "effect";
import { plan, fanOutRegionNode } from "../plan/builder";
import { compilePlan } from "../compiler/compiler";
import { explain } from "../compiler/explain";
import { foldPlan, type FoldRuntime } from "../compiler/fold";
import { DEFAULT_RUN_MAX_CONCURRENCY } from "../compiler/exec";
import type { ContractDef, ContractRef } from "../../contracts/contract";
import { arrayOf } from "../../contracts/contract";
import { BRANCH_RESULT } from "../../contracts/branch";
import { EMPTY_FACTS } from "../../contracts/runfacts";
import { makeStepRegistry } from "../step/registry";
import type { StepDeclaration } from "../step/api";
import { makeBackendRegistry, type BackendFactory } from "../../capability/registry";
import { makeProfileTable } from "../../capability/profiles";
import { makeModelPool } from "../../capability/pool/model-pool";
import { Roles } from "../../capability/roles";
import { EmbedQueryService } from "../../capability/services";
import { makeRunContext } from "../runtime/run-context";
import { BudgetLedger } from "../runtime/run-context";
import type { TerminationRule } from "../plan/region";

// ── 测试契约 ──────────────────────────────────────────────────────────────────

const T_IN: ContractDef<string> = { contractId: "t.in", version: 1, schema: Schema.String };
const T_QUERY: ContractDef<string> = { contractId: "t.query", version: 1, schema: Schema.String };
const T_VEC: ContractDef<number[]> = {
  contractId: "t.vec",
  version: 1,
  schema: Schema.Array(Schema.Number),
} as never;
const T_HIT: ContractDef<{ score: number }> = {
  contractId: "t.hit",
  version: 1,
  schema: Schema.Struct({ score: Schema.Number }),
};
const T_STATE: ContractDef<Record<string, unknown>> = {
  contractId: "t.state",
  version: 1,
  schema: Schema.Struct({}),
};
const T_HIT_ARRAY = {
  contractId: "t.hit.array",
  version: 1,
  schema: Schema.Array(T_HIT.schema),
} as unknown as ContractDef<ReadonlyArray<{ score: number }>>;
const T_GAIN = {
  contractId: "t.gain",
  version: 1,
  schema: Schema.Number,
} as unknown as ContractDef<number>;

const STATE_FIELDS = [
  { key: "q", contract: T_QUERY },
  { key: "v", contract: T_VEC },
  { key: "h", contract: T_HIT },
  { key: "hs", contract: T_HIT_ARRAY },
  { key: "gain", contract: T_GAIN },
] as ReadonlyArray<{ key: string; contract: ContractRef }>;

// ── fake 模型后端（load/dispose/调用计数 + 并发观测） ─────────────────────────

interface FakeCounters {
  loads: number;
  disposes: number;
  concurrent: number;
  peakConcurrent: number;
}

function makeFakeEmbedBackend(c: FakeCounters, permits = 1): BackendFactory {
  return {
    backendId: "fake.embed",
    descriptor: { backendId: "fake.embed", deviceClass: "local" },
    instanceKey: () => "fake.embed",
    permits,
    load: () =>
      Effect.sync(() => {
        c.loads += 1;
        return {
          fingerprint: "fake",
          embed: (text: string) =>
            Effect.gen(function* () {
              c.concurrent += 1;
              if (c.concurrent > c.peakConcurrent) c.peakConcurrent = c.concurrent;
              yield* Effect.yieldNow();
              const out = [text.length];
              c.concurrent -= 1;
              return out;
            }) as never,
        };
      }),
    dispose: () =>
      Effect.sync(() => {
        c.disposes += 1;
      }),
  };
}

// ── 测试步骤 ──────────────────────────────────────────────────────────────────

const noParams = { schema: Schema.Unknown, default: {} };

const initStep: StepDeclaration<string, Record<string, unknown>> = {
  kind: "t.init",
  input: T_IN,
  output: T_STATE,
  params: noParams,
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed({ q: input, h: { score: 0 }, hs: [] as Array<{ score: number }> }),
};

const embedStep: StepDeclaration<string, number[], unknown, EmbedQueryService> = {
  kind: "t.embed",
  input: T_QUERY,
  output: T_VEC,
  params: noParams,
  requires: [Roles.EmbedQuery],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) =>
    Effect.gen(function* (_) {
      const svc = yield* _(EmbedQueryService);
      return (yield* _(svc.embed(input))) as number[];
    }),
};

const retrieveStep: StepDeclaration<number[], { score: number }> = {
  kind: "t.retrieve",
  input: T_VEC,
  output: T_HIT,
  params: noParams,
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (vec) => Effect.succeed({ score: (vec as number[])[0] ?? 0 }),
};

/** merge：追加本轮命中到 hs、改写 q（模拟 rewrite）、计算轮间增益 */
const mergeStep: StepDeclaration<Record<string, unknown>, Record<string, unknown>> = {
  kind: "t.merge",
  input: T_STATE,
  output: T_STATE,
  params: noParams,
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (s) =>
    Effect.succeed({
      ...s,
      hs: [...((s["hs"] as Array<{ score: number }>) ?? []), s["h"] as { score: number }],
      q: `${s["q"] as string}+1`,
      gain: 0.5,
    }),
};

const expandStep: StepDeclaration<string, ReadonlyArray<string>> = {
  kind: "t.expand",
  input: T_QUERY,
  output: arrayOf(T_QUERY),
  params: noParams,
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (q) => Effect.succeed([`${q}-1`, `${q}-2`, `${q}-3`, `${q}-4`, `${q}-5`]),
};

const reduceStep: StepDeclaration<ReadonlyArray<unknown>, { score: number }> = {
  kind: "t.reduce",
  input: BRANCH_RESULT as never,
  output: T_HIT,
  params: noParams,
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (results) =>
    Effect.succeed({
      score: (results as ReadonlyArray<{ ok: boolean }>).filter((r) => r.ok).length,
    }),
};

/** 对含 FAIL 的查询失败的 embed 变体 */
const failOnFailEmbed: StepDeclaration<string, number[], unknown, EmbedQueryService> = {
  ...embedStep,
  kind: "t.embedFail",
  run: (input) =>
    input.includes("FAIL")
      ? Effect.fail({ _tag: "Transient", message: "boom" } as never)
      : embedStep.run(input, {} as never, EMPTY_FACTS),
};

/** 1 成功 + 1 失败的 expand 变体 */
const expandOneFail: StepDeclaration<string, ReadonlyArray<string>> = {
  ...expandStep,
  kind: "t.expandOneFail",
  run: () => Effect.succeed(["ok-query", "FAIL-query"]),
};

/** collect 断言 reduce：同时返回 ok 数与 failed 数 */
const reduceCounting: StepDeclaration<ReadonlyArray<unknown>, { score: number; failedSeen: number }> = {
  ...reduceStep,
  kind: "t.reduceCounting",
  output: {
    contractId: "t.hit2",
    version: 1,
    schema: Schema.Struct({ score: Schema.Number, failedSeen: Schema.Number }),
  } as never,
  run: (results) => {
    const arr = results as ReadonlyArray<{ ok: boolean }>;
    return Effect.succeed({
      score: arr.filter((r) => r.ok).length,
      failedSeen: arr.filter((r) => !r.ok).length,
    });
  },
};

/** 永不完成的 merge（取消测试） */
const hangMerge: StepDeclaration<Record<string, unknown>, Record<string, unknown>> = {
  ...mergeStep,
  kind: "t.hang",
  run: () => Effect.never as never,
};

const registry = makeStepRegistry();
registry.registerAll([
  initStep,
  embedStep,
  retrieveStep,
  mergeStep,
  expandStep,
  reduceStep,
  failOnFailEmbed,
  expandOneFail,
  reduceCounting,
  hangMerge,
]);

const HOPLIMIT = (n: number): TerminationRule => ({ kind: "hopLimit", maxIterations: n });

const LOOP_FOCUS = [
  { node: "t.embed", read: "$.q", write: "$.v" },
  { node: "t.retrieve", read: "$.v", write: "$.h" },
  { node: "t.merge", read: "$.", write: "$." },
];

const LOOP_BODY = [embedStep, retrieveStep, mergeStep];

/** 构造标准 loop plan：body = embed → retrieve → merge */
function makeLoopPlan(terminate: ReadonlyArray<TerminationRule>, budget?: { iterations: number }) {
  return plan(T_IN)
    .loop({
      id: "multi-hop",
      init: initStep,
      state: T_STATE,
      fields: STATE_FIELDS,
      body: LOOP_BODY,
      focus: LOOP_FOCUS,
      terminate,
      budget,
      project: { read: "$.hs" },
      output: T_HIT_ARRAY,
    })
    .build({ id: "t.loop" });
}

function makeRuntime(c: FakeCounters, over: Partial<FoldRuntime> = {}): FoldRuntime {
  const backendRegistry = makeBackendRegistry();
  backendRegistry.register(makeFakeEmbedBackend(c));
  const profileTable = makeProfileTable();
  profileTable.bind({ name: "embed.fake", role: Roles.EmbedQuery, backend: "fake.embed" });
  const modelPool = makeModelPool("immediate");
  const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
  return {
    modelPool,
    profileTable,
    backendRegistry,
    recorder: runCtx.report,
    ...over,
  };
}

async function run<O>(compiled: Parameters<typeof foldPlan>[0], input: unknown, runtime: FoldRuntime) {
  return Effect.runPromise(Effect.scoped(foldPlan<unknown, O>(compiled, input, runtime)));
}

function reportOf(runCtx: ReturnType<typeof makeRunContext>) {
  return runCtx.report.toRunReport({ runId: "r", startedAt: 0, durationMs: 1, status: "success" });
}

// ── Loop ─────────────────────────────────────────────────────────────────────

describe("LoopRegion 执行器", () => {
  it("迭代执行：lens 读写 + project 投影 + per-step lease（P3-D1：每轮重载）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const compiled = compilePlan(makeLoopPlan([HOPLIMIT(3)]), { registry });
    const hs = (await run(compiled, "q", runtime)) as Array<{ score: number }>;
    expect(hs.length).toBe(3); // 3 轮各追加 1 个
    expect(c.loads).toBe(3); // P3-D1：per-step lease，每轮 embed 重载一次
    expect(c.disposes).toBe(3);
  });

  it("每轮 q 改写驱动下一轮（State→State body 语义）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const compiled = compilePlan(makeLoopPlan([HOPLIMIT(3)]), { registry });
    const hs = (await run(compiled, "q", runtime)) as Array<{ score: number }>;
    // merge 每轮把 q 追加 "+1"：q → q+1 → q+1+1 → q+1+1+1；embed 输出长度 1/3/5/7
    expect(hs.map((h) => h.score)).toEqual([1, 3, 5]);
  });

  it("enoughHits 终止：阈值命中提前停 + 决策四元组入报告", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report });
    const compiled = compilePlan(
      makeLoopPlan([HOPLIMIT(10), { kind: "enoughHits", threshold: 2, path: "$.hs" }]),
      { registry },
    );
    const hs = (await run(compiled, "q", runtime)) as Array<unknown>;
    expect(hs.length).toBe(2);
    const t = reportOf(runCtx).control.terminations?.[0];
    expect(t?.rule).toBe("enoughHits");
    expect(t?.iterations).toBe(2);
    expect(t?.observed).toBe("2>=2");
    expect(t?.kind).toBe("normal");
  });

  it("gainBelow 终止：轮间增益低于阈值", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const compiled = compilePlan(
      makeLoopPlan([HOPLIMIT(10), { kind: "gainBelow", threshold: 0.6, path: "$.gain" }]),
      { registry },
    );
    const hs = (await run(compiled, "q", runtime)) as Array<unknown>;
    expect(hs.length).toBe(1); // 第 1 轮 gain=0.5 < 0.6 → 终止
    expect(c.loads).toBe(1);
  });

  it("BudgetExhausted 正常终止：iterations 预算=1 → 第 2 轮前停止 + degraded", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report });
    (runtime as { ledger?: BudgetLedger }).ledger = new BudgetLedger({ iterations: 1 });
    const compiled = compilePlan(makeLoopPlan([HOPLIMIT(10)]), { registry });
    const hs = (await run(compiled, "q", runtime)) as Array<unknown>;
    expect(hs.length).toBe(1); // 只跑了第 1 轮
    const report = reportOf(runCtx);
    const t = report.control.terminations?.[0];
    expect(t?.kind).toBe("budget");
    expect(t?.rule).toBe("budget.iterations");
    expect(report.control.degraded).toBe(true); // 不伪装成功
  });

  it("Region 本地 iterations 预算（budget.iterations 声明）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const compiled = compilePlan(makeLoopPlan([HOPLIMIT(10)], { iterations: 1 }), { registry });
    const hs = (await run(compiled, "q", runtime)) as Array<unknown>;
    expect(hs.length).toBe(1);
  });

  it("每轮 artifact 稳定命名 regionId[轮次]:body/stepId（C-3）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report, traceContent: true });
    const compiled = compilePlan(makeLoopPlan([HOPLIMIT(2)]), { registry });
    await run(compiled, "q", runtime);
    const report = reportOf(runCtx);
    const names = report.artifacts.map((a) => a.name);
    expect(names).toContain("multi-hop[1]:body/t.embed");
    expect(names).toContain("multi-hop[2]:body/t.merge");
    const withContent = report.artifacts.find((a) => a.name === "multi-hop[1]:body/t.embed");
    expect(withContent?.content).toBeDefined(); // traceContent 开启时内容可读
  });

  it("轮间中断：lease 归还（dispose 计数）、干净退出", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const p = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [embedStep, hangMerge],
        focus: [
          { node: "t.embed", read: "$.q", write: "$.v" },
          { node: "t.hang", read: "$.", write: "$." },
        ],
        terminate: [HOPLIMIT(5)],
        project: { read: "$.hs" },
        output: T_HIT_ARRAY,
      })
      .build({ id: "t.loop.cancel" });
    const compiled = compilePlan(p, { registry });

    const fiber = Effect.runFork(Effect.scoped(foldPlan(compiled, "q", runtime)));
    await Effect.runPromise(Effect.sleep(60)); // 等 embed 完成进入 hang
    const exit = await Effect.runPromise(Fiber.interrupt(fiber));
    expect(exit._tag).toBe("Failure"); // interrupted
    await Effect.runPromise(Effect.sleep(40)); // 等 runFork 的 dispose finalizer
    expect(c.loads).toBe(1);
    expect(c.disposes).toBe(1); // embed lease 已归还（scope finalizer，无 Fiber 遗留）
  });
});

// ── FanOut ───────────────────────────────────────────────────────────────────

describe("FanOutRegion 执行器", () => {
  it("并发分支 + reduce 合并；runMax=2 + 声明 4 → clamp 2、peak ≤ 2", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report, maxConcurrency: 2 });
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_QUERY,
        branch: [embedStep, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 4,
        failureMode: "failFast",
      })
      .build({ id: "t.fanout" });
    const compiled = compilePlan(p, { registry });
    const out = await run<{ score: number }>(compiled, "q", runtime);
    expect(out.score).toBe(5); // 5 个分支全部成功
    const report = reportOf(runCtx);
    expect(report.resources.peakConcurrency).toBeLessThanOrEqual(2);
    const clamp = report.control.concurrencyClamps?.find((x) => x.target === "variants");
    expect(clamp).toEqual({ target: "variants", declared: 4, effective: 2 });
  });

  it("collect：失败分支进入 reduce 输入（ok=false 可观测）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandOneFail,
        item: T_QUERY,
        branch: [failOnFailEmbed, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceCounting,
        output: reduceCounting.output as never,
        concurrency: 2,
        failureMode: "collect",
      })
      .build({ id: "t.fanout.collect" });
    const compiled = compilePlan(p, { registry });
    const out = await run<{ score: number; failedSeen: number }>(compiled, "q", runtime);
    expect(out.score).toBe(1);
    expect(out.failedSeen).toBe(1); // collect：失败在 reduce 输入中
  });

  it("failFast：单分支失败 → Region 失败", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runtime = makeRuntime(c);
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandOneFail,
        item: T_QUERY,
        branch: [failOnFailEmbed, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.fanout.failfast" });
    const compiled = compilePlan(p, { registry });
    await expect(run(compiled, "q", runtime)).rejects.toThrow();
  });

  it("bestEffort：失败分支被剔除但报告记录失败（§4.6）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report });
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandOneFail,
        item: T_QUERY,
        branch: [failOnFailEmbed, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "bestEffort",
      })
      .build({ id: "t.fanout.be" });
    const compiled = compilePlan(p, { registry });
    const out = await run<{ score: number }>(compiled, "q", runtime);
    expect(out.score).toBe(1); // 失败分支被剔除
    const report = reportOf(runCtx);
    expect(report.artifacts.some((a) => a.name.includes("failed"))).toBe(true);
  });
});

// ── Region 嵌套（Loop body 内嵌 FanOut） ─────────────────────────────

describe("Region 嵌套执行（§4.4）", () => {
  it("Loop body 内嵌 FanOut：每轮跑一次多变体检索（builder 构造 + 执行）", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report, traceContent: true });

    const nestedFanOut = fanOutRegionNode({
      id: "variants",
      input: T_QUERY,
      output: T_HIT,
      expand: expandStep,
      item: T_QUERY,
      branch: [embedStep, retrieveStep],
      branchOutput: T_HIT,
      reduce: reduceStep,
      concurrency: 2,
      failureMode: "failFast",
    });
    const p = plan(T_IN)
      .loop({
        id: "outer",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [nestedFanOut], // ← 已构造的 Region 节点直接进 body
        focus: [{ node: "variants", read: "$.q", write: "$.h" }],
        terminate: [HOPLIMIT(2)],
        project: { read: "$.h" },
        output: T_HIT,
      })
      .build({ id: "t.nested.exec" });

    const compiled = compilePlan(p, { registry });
    const out = await run<{ score: number }>(compiled, "q", runtime);
    expect(out.score).toBe(5); // 每轮 5 个分支全成功（expandStep 产出 5 项）

    const report = reportOf(runCtx);
    const names = report.artifacts.map((a) => a.name);
    expect(names).toContain("outer[1]:body/variants"); // 嵌套 Region 的每轮 artifact
    expect(names).toContain("outer[2]:body/variants");
    // 报告路径任意层深保持一致写法
    expect(
      report.steps.some((s) => s.nodeId === "outer[1]:body/variants[0]:branch/t.embed"),
    ).toBe(true);
  });
});

// ── SubPlan ──────────────────────────────────────────────────────────────────

describe("SubPlanRegion 执行器", () => {
  it("imports facts 投影 + 报告路径前缀（子命名空间）", async () => {
    const outerPublisher: StepDeclaration<string, string> = {
      kind: "t.pubOuter",
      input: T_IN,
      output: T_QUERY,
      params: noParams,
      requires: [],
      onFailure: "fail",
      emits: [],
      defaultPinned: false,
      publishes: [{ key: "t.q@1", projection: "$." }],
      run: (input) => Effect.succeed(`pub:${input}`),
    };
    const innerReader: StepDeclaration<string, { score: number }> = {
      kind: "t.innerRead",
      input: T_QUERY,
      output: T_HIT,
      params: noParams,
      requires: [],
      onFailure: "fail",
      emits: [],
      defaultPinned: false,
      reads: ["t.q@1"],
      run: (input, _p, facts) =>
        Effect.succeed({ score: String(facts.get("t.q@1")).length + input.length }),
    };
    const reg = makeStepRegistry();
    reg.registerAll([outerPublisher, innerReader]);
    const innerPlan = plan(T_QUERY).step(innerReader).build({ id: "t.inner.sub" });
    const plans = (id: string) => (id === "t.inner.sub" ? innerPlan : undefined) as never;
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const runCtx = makeRunContext({ planId: "t", planVersion: 1 });
    const runtime = makeRuntime(c, { recorder: runCtx.report });
    const p = plan(T_IN)
      .step(outerPublisher)
      .subPlan({ id: "call-inner", plan: "t.inner.sub", output: T_HIT, imports: ["t.q@1"] })
      .build({ id: "t.outer.sub" });
    const compiled = compilePlan(p, { registry: reg, plans });
    const out = await run<{ score: number }>(compiled, "q", runtime);
    // inner reader 收到主值 "pub:q"（长度 5）+ fact "pub:q"（长度 5）= 10
    expect(out.score).toBe(10);
    const report = reportOf(runCtx);
    expect(report.steps.some((s) => s.nodeId === "call-inner:subplan/t.innerRead")).toBe(true);
  });

  it("无 imports：子计划读不到父 facts（编译期报错）", () => {
    const outerPublisher2: StepDeclaration<string, string> = {
      kind: "t.pubOuter2",
      input: T_IN,
      output: T_QUERY,
      params: noParams,
      requires: [],
      onFailure: "fail",
      emits: [],
      defaultPinned: false,
      publishes: [{ key: "t.q@1", projection: "$." }],
      run: (input) => Effect.succeed(`pub:${input}`),
    };
    const innerReader: StepDeclaration<string, { score: number }> = {
      kind: "t.innerRead2",
      input: T_QUERY,
      output: T_HIT,
      params: noParams,
      requires: [],
      onFailure: "fail",
      emits: [],
      defaultPinned: false,
      reads: ["t.q@1"],
      run: (input) => Effect.succeed({ score: input.length }),
    };
    const reg = makeStepRegistry();
    reg.registerAll([outerPublisher2, innerReader]);
    const innerPlan = plan(T_QUERY).step(innerReader).build({ id: "t.inner.noimport" });
    const plans = (id: string) => (id === "t.inner.noimport" ? innerPlan : undefined) as never;
    const p = plan(T_IN)
      .step(outerPublisher2)
      .subPlan({ id: "call-inner", plan: "t.inner.noimport", output: T_HIT })
      .build({ id: "t.outer.noimport" });
    // 未声明 imports：子计划编译时 t.q@1 无发布者 → 编译期报错（P3-D3）
    expect(() => compilePlan(p, { registry: reg, plans })).toThrowError(
      /reads unpublished fact/,
    );
  });
});

// ── ModelPool 实例 Semaphore ────────────────────────────────────────────────

describe("ModelPool 实例 Semaphore（P3-D7）", () => {
  const setupPool = (c: FakeCounters, permits: number) => {
    const backendRegistry = makeBackendRegistry();
    backendRegistry.register(makeFakeEmbedBackend(c, permits));
    const profileTable = makeProfileTable();
    profileTable.bind({ name: "embed.fake", role: Roles.EmbedQuery, backend: "fake.embed" });
    const pool = makeModelPool("immediate");
    const factory = backendRegistry.resolve("fake.embed");
    const acquire = () =>
      pool.acquire(
        "k",
        () => factory.load(profileTable.resolve(Roles.EmbedQuery)),
        () => Effect.void,
        permits,
      );
    return { pool, acquire };
  };

  it("permits=1：并发调用串行化，peakCalls ≤ 1", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const { pool, acquire } = setupPool(c, 1);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lease = yield* acquire();
          const model = lease.model as { embed: (t: string) => Effect.Effect<number[]> };
          const results = yield* Effect.all(
            [model.embed("aaa"), model.embed("bb"), model.embed("c")],
            { concurrency: 3 },
          );
          return results;
        }),
      ),
    );
    expect(c.peakConcurrent).toBeLessThanOrEqual(1); // 单实例串行
    expect(pool.peakCalls).toBeLessThanOrEqual(1);
  });

  it("permits=2：允许 2 并发", async () => {
    const c: FakeCounters = { loads: 0, disposes: 0, concurrent: 0, peakConcurrent: 0 };
    const { acquire } = setupPool(c, 2);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lease = yield* acquire();
          const model = lease.model as { embed: (t: string) => Effect.Effect<number[]> };
          yield* Effect.all([model.embed("aaa"), model.embed("bb"), model.embed("c")], {
            concurrency: 3,
          });
        }),
      ),
    );
    expect(c.peakConcurrent).toBe(2);
  });
});

describe("BudgetLedger iterations 维度", () => {
  it("记录与耗尽判定", () => {
    const l = new BudgetLedger({ iterations: 2 });
    expect(l.isExhausted()).toBeNull();
    l.recordIteration();
    expect(l.isExhausted()).toBeNull();
    expect(l.remaining("iterations")).toBe(1);
    l.recordIteration();
    expect(l.isExhausted()).toBe("iterations");
    expect(l.remaining("iterations")).toBe(0);
  });
});

describe("runMax 默认值", () => {
  it("runMax 默认值（P3-D7）", () => {
    expect(DEFAULT_RUN_MAX_CONCURRENCY).toBe(8);
  });
});

describe("编译期 params.concurrency clamp（P3-D7 ①）", () => {
  it("声明值 > runMax → 编译期收敛 + clamp 事实入 CompiledPlan/explain", () => {
    const stepWithConcurrency: StepDeclaration<Record<string, unknown>, Record<string, unknown>, { concurrency: number }> = {
      ...mergeStep,
      kind: "t.clamped",
      params: {
        schema: Schema.Struct({ concurrency: Schema.Number }),
        default: { concurrency: 16 },
      },
    } as never;
    const reg = makeStepRegistry();
    reg.register(stepWithConcurrency as never);
    const p = plan(T_STATE as never)
      .step(stepWithConcurrency as never)
      .build({ id: "t.clamp.plan" } as never);
    const compiled = compilePlan(p as never, { registry: reg, policy: { maxConcurrency: 4 } });
    const unit = compiled.compiledSteps[0];
    if ("decl" in unit) {
      expect((unit.decodedParams as { concurrency: number }).concurrency).toBe(4); // 生效值
    }
    expect(compiled.clamps).toEqual([{ target: "t.clamped", declared: 16, effective: 4 }]);
    const exp = explain(compiled);
    expect(exp.clamps?.[0]?.effective).toBe(4); // 副作用前可诊断
  });

  it("声明值 ≤ runMax 不收敛", () => {
    const stepWithConcurrency = {
      ...mergeStep,
      kind: "t.clamped2",
      params: { schema: Schema.Struct({ concurrency: Schema.Number }), default: { concurrency: 2 } },
    } as never;
    const reg = makeStepRegistry();
    reg.register(stepWithConcurrency);
    const p = plan(T_STATE as never).step(stepWithConcurrency).build({ id: "t.clamp2.plan" } as never);
    const compiled = compilePlan(p as never, { registry: reg, policy: { maxConcurrency: 4 } });
    expect(compiled.clamps).toBeUndefined();
  });
});
