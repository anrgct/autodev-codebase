/**
 * 阶段 2 kernel 单测：Pipe 融合执行 / P2-D1 lease 语义 / 流式报告采样（Wave 2 验收）
 *
 * 用 fake EmbedIndex backend + 真实 ModelPool（immediate）验证：
 *   1. source → pipe → pipe → terminal 链路端到端正确（元素变换 + 顺序）；
 *   2. P2-D1：多个 pipe 共享同一次 lease，整 run loadCount==1（不是每元素/批次一次）；
 *   3. 流式报告：kernel 统一 tap 的聚合计数 + 采样上限；
 *   4. Stream 契约种类与单值契约精确不相等（D18 + D12）。
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema, Stream } from "effect";
import { plan } from "../plan/builder";
import { compilePlan } from "../compiler/compiler";
import { foldPlan } from "../compiler/fold";
import { isCompatible, streamOf, type ContractDef } from "../../contracts/contract";
import { isStreamContractId } from "../../contracts/stream";
import { makeStepRegistry } from "../step/registry";
import { makeBackendRegistry, type BackendFactory } from "../../capability/registry";
import { makeProfileTable } from "../../capability/profiles";
import { makeModelPool } from "../../capability/pool/model-pool";
import { Roles } from "../../capability/roles";
import { fromIterableStepFor, collectStepFor } from "../../ops/util";
import type { PipeDeclaration } from "../step/api";
import { makeRunContext } from "../runtime/run-context";
import type { DomainError } from "../../probes/schema-proto";

// ── 测试契约 ────────────────────────────────────────────────────────────────

const TEST_NUM: ContractDef<number> = { contractId: "test.num", version: 1, schema: Schema.Number };
const TEST_NUM_STREAM: ContractDef<unknown> = streamOf(TEST_NUM) as unknown as ContractDef<unknown>;
const TEST_NUM_ARRAY: ContractDef<ReadonlyArray<number>> = {
  contractId: "test.num.array",
  version: 1,
  schema: Schema.Array(Schema.Number),
};

const fromNums = fromIterableStepFor("util.fromIterable.testnum", TEST_NUM);
const collectNums = collectStepFor("util.collect.testnum", TEST_NUM);

// ── fake EmbedIndex 模型（load/dispose/调用计数） ──────────────────────────

interface FakeModel {
  readonly calls: { value: number };
}

function makeFakeBackend(counters: { loads: number; disposes: number; calls: number }): BackendFactory {
  return {
    backendId: "fake.embed.index",
    descriptor: { backendId: "fake.embed.index", deviceClass: "local" },
    instanceKey: () => "fake.embed.index",
    load: () =>
      Effect.sync(() => {
        counters.loads += 1;
        return { calls: { value: 0 } } as FakeModel;
      }),
    dispose: () =>
      Effect.sync(() => {
        counters.disposes += 1;
      }),
  };
}

/** 经 EmbedIndexService tag 消费 fake 模型的测试 pipe：n → f(n) */
function makeTransformPipe(
  kind: string,
  f: (n: number) => number,
): PipeDeclaration<number, number, Record<string, never>, never> {
  return {
    kind,
    mode: "pipe",
    input: TEST_NUM_STREAM as never,
    output: TEST_NUM_STREAM as never,
    params: { schema: Schema.Struct({}), default: {} },
    requires: [Roles.EmbedIndex],
    onFailure: "fail",
    emits: [],
    defaultPinned: false,
    run: (input) =>
      Stream.mapEffect(input, (n: number) => Effect.succeed(f(n))) as unknown as Stream.Stream<
        number,
        DomainError,
        never
      >,
  };
}

import { EmbedIndexService } from "../../capability/services";

/** 真正走服务注入的 pipe（验证 fold 的 provideServicesToStream 路径） */
const doubleViaService: PipeDeclaration<number, number, Record<string, never>, never> = {
  kind: "test.double.svc",
  mode: "pipe",
  input: TEST_NUM_STREAM as never,
  output: TEST_NUM_STREAM as never,
  params: { schema: Schema.Struct({}), default: {} },
  requires: [Roles.EmbedIndex],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) =>
    Stream.mapEffect(input, (n: number) =>
      Effect.gen(function* () {
        const svc = yield* EmbedIndexService;
        void svc;
        return n * 2;
      }),
    ) as unknown as Stream.Stream<number, DomainError, never>,
};

// ── 测试 ────────────────────────────────────────────────────────────────────

describe("阶段 2 kernel：Stream 契约种类（D18/D12）", () => {
  it("stream 契约与元素契约精确不相等", () => {
    const s = streamOf(TEST_NUM);
    expect(s.contractId).toBe("test.num.stream");
    expect(isStreamContractId("test.num.stream")).toBe(true);
    expect(isStreamContractId("test.num")).toBe(false);
    expect(isCompatible(s, TEST_NUM)).toBe(false);
    expect(isCompatible(TEST_NUM, s)).toBe(false);
  });
});

describe("阶段 2 kernel：Pipe 融合执行 + P2-D1 lease 全程作用域", () => {
  it("source → 2 pipes → terminal：结果正确，整 run 模型仅加载一次", async () => {
    const counters = { loads: 0, disposes: 0, calls: 0 };
    const registry = makeStepRegistry();
    registry.register(fromNums);
    registry.register(collectNums);

    const doublePipe = makeTransformPipe("test.double", (n) => n * 2);
    const incPipe = makeTransformPipe("test.inc", (n) => n + 1);
    registry.register(doublePipe as never);
    registry.register(incPipe as never);
    registry.register(doubleViaService as never);

    const backendRegistry = makeBackendRegistry();
    backendRegistry.register(makeFakeBackend(counters));
    const profileTable = makeProfileTable();
    profileTable.bind({ name: "embed.index.fake", role: Roles.EmbedIndex, backend: "fake.embed.index" });
    const modelPool = makeModelPool("immediate");

    const testPlan = plan(TEST_NUM_ARRAY)
      .step(fromNums, { id: "fromIterable" })
      .pipe(doublePipe, { id: "double" })
      .pipe(incPipe, { id: "inc" })
      .step(collectNums, { id: "collect" })
      .build({ id: "test.pipeline" });

    const compiled = compilePlan(testPlan, {
      registry,
      profileTable,
      backendRegistry,
    });

    const ctx = makeRunContext({ planId: "test.pipeline", planVersion: 1 });
    const result = await Effect.runPromise(
      foldPlan<ReadonlyArray<number>, ReadonlyArray<number>>(compiled, [1, 2, 3, 4, 5], {
        modelPool,
        profileTable,
        backendRegistry,
        recorder: ctx.report,
      }) as Effect.Effect<ReadonlyArray<number>, DomainError, never>,
    );

    // 变换正确：(n*2)+1
    expect([...result]).toEqual([3, 5, 7, 9, 11]);
    // P2-D1：两个 pipe 的 EmbedIndex lease 在流段开始统一获取，
    // 整 run 只加载一次模型（不是每元素/每 pipe 一次）
    expect(counters.loads).toBe(1);
    expect(modelPool.loadCount).toBe(1);
    // immediate 策略：流段 scope 关闭后驱逐一次
    expect(counters.disposes).toBe(1);
    expect(modelPool.evictionCount).toBe(1);
  });

  it("多个元素批次消费下模型仍只加载一次（P2-D1 反例断言：不因批次重新加载）", async () => {
    const counters = { loads: 0, disposes: 0, calls: 0 };
    const registry = makeStepRegistry();
    registry.register(fromNums);
    registry.register(collectNums);
    // 模拟逐元素处理（llamacpp optimalBatchSize=1 的最细粒度批次）
    const slowPipe = makeTransformPipe("test.slow", (n) => n);
    registry.register(slowPipe as never);

    const backendRegistry = makeBackendRegistry();
    backendRegistry.register(makeFakeBackend(counters));
    const profileTable = makeProfileTable();
    profileTable.bind({ name: "embed.index.fake", role: Roles.EmbedIndex, backend: "fake.embed.index" });

    const testPlan = plan(TEST_NUM_ARRAY)
      .step(fromNums, { id: "fromIterable" })
      .pipe(slowPipe, { id: "slow" })
      .step(collectNums, { id: "collect" })
      .build({ id: "test.slow.pipeline" });

    const compiled = compilePlan(testPlan, { registry, profileTable, backendRegistry });
    const input = Array.from({ length: 50 }, (_, i) => i); // 50 个"批次"
    const result = await Effect.runPromise(
      foldPlan(compiled, input, {
        modelPool: makeModelPool("immediate"),
        profileTable,
        backendRegistry,
      }) as Effect.Effect<ReadonlyArray<number>, DomainError, never>,
    );
    expect(result.length).toBe(50);
    expect(counters.loads).toBe(1);
  });

  it("流式报告：聚合计数 + 采样上限（不逐元素累积 provenance）", async () => {
    const counters = { loads: 0, disposes: 0, calls: 0 };
    const registry = makeStepRegistry();
    registry.register(fromNums);
    registry.register(collectNums);
    const doublePipe = makeTransformPipe("test.double2", (n) => n * 2);
    registry.register(doublePipe as never);

    const backendRegistry = makeBackendRegistry();
    backendRegistry.register(makeFakeBackend(counters));
    const profileTable = makeProfileTable();
    profileTable.bind({ name: "embed.index.fake", role: Roles.EmbedIndex, backend: "fake.embed.index" });

    const testPlan = plan(TEST_NUM_ARRAY)
      .step(fromNums, { id: "fromIterable" })
      .pipe(doublePipe, { id: "double" })
      .step(collectNums, { id: "collect" })
      .build({ id: "test.report" });

    const compiled = compilePlan(testPlan, { registry, profileTable, backendRegistry });
    const ctx = makeRunContext({ planId: "test.report", planVersion: 1 });

    await Effect.runPromise(
      foldPlan(compiled, Array.from({ length: 12 }, (_, i) => i), {
        modelPool: makeModelPool("immediate"),
        profileTable,
        backendRegistry,
        recorder: ctx.report,
      }) as Effect.Effect<ReadonlyArray<number>, DomainError, never>,
    );

    const report = ctx.report.toRunReport({
      runId: "test",
      startedAt: 0,
      durationMs: 0,
      status: "success",
    });
    const byId = new Map(report.steps.map((s) => [s.nodeId, s]));
    // 源头计数 12，pipe 输出计数 12
    expect(byId.get("fromIterable")?.elements).toBe(12);
    expect(byId.get("double")?.elements).toBe(12);
    // 采样上限 5（不逐元素累积）
    expect(byId.get("double")?.samples?.length).toBeLessThanOrEqual(5);
    expect(byId.get("double")?.mode).toBe("pipe");
    expect(byId.get("fromIterable")?.mode).toBe("step");
  });

  it("编译期拒绝：单值步骤接流输出（契约精确匹配拦截）", () => {
    const registry = makeStepRegistry();
    registry.register(fromNums);
    registry.register(collectNums);

    // collect 后再接 fromIterable 的输出是数组——但 fromNums 输入也是数组，
    // 用一个"跳过 collect 直接接 collect 数组输入"的错位 plan 模拟接错
    const badPlan = plan(TEST_NUM_ARRAY)
      .step(fromNums, { id: "fromIterable" })
      .step(fromNums as never, { id: "wrong" }) // 流输出 → 数组输入：类型层面由 tsc 拦
      .build({ id: "test.bad" });

    expect(() =>
      compilePlan(badPlan, { registry }),
    ).toThrowError(/incompatible/);
  });
});
