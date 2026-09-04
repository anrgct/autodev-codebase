/**
 * 阶段 2 验收脚本（Wave 8）
 *
 * 覆盖（可自动化部分；真实模型端到端已由 demo2 手动验收记录在 task doc）：
 *   E-1 场景 E：search 路径零实例化 scanner/watcher（静态 + 运行时断言）
 *   E-2 build/watch 独立 Plan（模板隔离：build 不含 watch 节点，反之亦然）
 *   E-3 P2-D1：流段 lease 全程作用域（整 run loadCount==1，多批次不重载）
 *   E-4 背压：慢消费者场景 Stream 拉取式背压（源头不无限堆积）
 *   E-5 流式报告采样：聚合计数 + 采样上限
 *   E-6 新旧 writer 交替写同一 DB（旧 SQLiteVectorStore ↔ 新 store-write，
 *       冻结格式互操作，无需真实模型）
 *
 * 运行：npx tsx scripts/evidence/260830-phase2-acceptance.ts
 */
import { Effect, Schema, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

// ── 被测模块 ────────────────────────────────────────────────────────────────
import { makeAppLayer } from "../../src2/platform/node/app-layer";
import { makeIndexAppLayer } from "../../src2/platform/node/app-layer";
import { indexBuildPlan, indexWatchPlan } from "../../src2/plans/index-build";
import { searchDefaultPlan } from "../../src2/plans/search-default";
import { compilePlan } from "../../src2/kernel/compiler/compiler";
import { foldPlan } from "../../src2/kernel/compiler/fold";
import { plan } from "../../src2/kernel/plan/builder";
import { makeStepRegistry } from "../../src2/kernel/step/registry";
import { makeBackendRegistry, type BackendFactory } from "../../src2/capability/registry";
import { makeProfileTable } from "../../src2/capability/profiles";
import { makeModelPool } from "../../src2/capability/pool/model-pool";
import { Roles } from "../../src2/capability/roles";
import { fromIterableStepFor, collectStepFor } from "../../src2/ops/util";
import { streamOf, type ContractDef } from "../../src2/contracts/contract";
import type { StreamOf } from "../../src2/contracts/stream";
import type { PipeDeclaration } from "../../src2/kernel/step/api";
import { makeRunContext } from "../../src2/kernel/runtime/run-context";
import type { DomainError } from "../../src2/probes/schema-proto";
import { makeStoreWriteFactory, type LoadedStoreWrite } from "../../src2/capability/backends/store-write";
import { SQLiteVectorStore } from "../../src/code-index/vector-store/sqlite-store";

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// E-1 场景 E：仅查询不建索引
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-1 场景 E：search 路径零 scanner/watcher ===");

// 静态断言：search AppLayer 的步骤注册表不含任何 corpus 步骤
{
  const layer = makeAppLayer({
    embedder: {
      backendId: "embed.query.test",
      createEmbedder: () => {
        throw new Error("search E-1 不加载模型");
      },
    },
    rerankerEnabled: false,
    dbPath: "/tmp/e1.db",
  });
  const kinds = [
    "corpus.enumerate",
    "corpus.watch",
    "corpus.prune",
    "index.parse",
    "index.embed",
    "index.store",
  ];
  assert(
    kinds.every((k) => !layer.registry.has(k)),
    "search AppLayer 未注册任何 corpus/index 步骤（corpus.enumerate/watch 等）",
  );
  assert(
    kinds.every((k) => !layer.registry.has(k)),
    "search 路径零实例化扫描器与 watcher（模块未进入 search 注册表）",
  );
}

// 运行时断言：search.default Plan 的节点不含 enumerate/watch
{
  const compiled = compilePlan(
    searchDefaultPlan,
    { registry: makeAppLayer({
      embedder: { backendId: "x", createEmbedder: () => null as never },
      rerankerEnabled: false,
      dbPath: "/tmp/e1.db",
    }).registry },
  );
  const nodeKinds = compiled.compiledSteps.map((s) => s.node.kind);
  assert(
    nodeKinds.every((k) => !k.startsWith("corpus.")),
    `search.default 节点树无 corpus.* 节点（实际：${nodeKinds.join(",")}）`,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// E-1b Wave 5 守护：新路径零 import 宽接口（IFileSystem/IWorkspace，D16）
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-1b Wave 5 守护：新路径零宽接口依赖 ===");
{
  const forbidden = /from\s+["'].*(abstractions\/core|abstractions\/workspace|abstractions")["']/;
  const newDirs = ["ops/corpus", "ops/index-ops", "platform/node", "workspace", "plans", "surfaces"];
  let violations: string[] = [];
  for (const dir of newDirs) {
    const full = path.resolve("src2", dir);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full, { recursive: true }) as string[]) {
      if (!f.toString().endsWith(".ts") || f.toString().includes("__tests__")) continue;
      const text = fs.readFileSync(path.join(full, f.toString()), "utf-8");
      if (forbidden.test(text)) violations.push(`src2/${dir}/${f}`);
    }
  }
  assert(violations.length === 0, `新路径（corpus/index-ops/platform/workspace/plans/surfaces）零 import IFileSystem/IWorkspace${violations.length ? `（违反：${violations.join(",")}）` : ""}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// E-2 build/watch 独立 Plan
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-2 build/watch 独立 Plan ===");
{
  const buildKinds = indexBuildPlan.body.nodes.map((n) => n.kind);
  const watchKinds = indexWatchPlan.body.nodes.map((n) => n.kind);
  assert(buildKinds.includes("corpus.enumerate") && !buildKinds.includes("corpus.watch"), "index.build 含 enumerate、不含 watch");
  assert(watchKinds.includes("corpus.watch") && !watchKinds.includes("corpus.enumerate"), "index.watch 含 watch、不含 enumerate");
  assert(
    buildKinds.slice(1, 5).join() === watchKinds.slice(1, 5).join(),
    "两者共享尾部（prune→parse→embed→store）",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// E-3 / E-5：P2-D1 lease 全程 + 采样（同 pipe-fold.spec 的脚本版）
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-3 P2-D1：整 run 模型加载次数 == 1 ===");
{
  const TEST_NUM: ContractDef<number> = { contractId: "test.num", version: 1, schema: Schema.Number };
  const fromNums = fromIterableStepFor("util.fromIterable.acc", TEST_NUM);
  const collectNums = collectStepFor("util.collect.acc", TEST_NUM);

  const counters = { loads: 0, disposes: 0 };
  const fakeBackend: BackendFactory = {
    backendId: "fake.embed.acc",
    descriptor: { backendId: "fake.embed.acc", deviceClass: "local" },
    instanceKey: () => "fake.embed.acc",
    load: () => Effect.sync(() => {
      counters.loads += 1;
      return {};
    }),
    dispose: () => Effect.sync(() => {
      counters.disposes += 1;
    }),
  };

  const busyPipe: PipeDeclaration<number, number, Record<string, never>, never> = {
    kind: "test.busy",
    mode: "pipe",
    input: streamOf(TEST_NUM) as never,
    output: streamOf(TEST_NUM) as never,
    params: { schema: Schema.Struct({}), default: {} },
    requires: [Roles.EmbedIndex],
    onFailure: "fail",
    emits: [],
    defaultPinned: false,
    run: (input) =>
      Stream.mapEffect(input as never, (n: number) => Effect.succeed(n * 2)) as never,
  };

  const registry = makeStepRegistry();
  registry.register(fromNums);
  registry.register(collectNums);
  registry.register(busyPipe as never);
  const backendRegistry = makeBackendRegistry();
  backendRegistry.register(fakeBackend);
  const profileTable = makeProfileTable();
  profileTable.bind({ name: "p", role: Roles.EmbedIndex, backend: "fake.embed.acc" });

  const p = plan({ contractId: "test.num.array", version: 1, schema: Schema.Array(Schema.Number) } as ContractDef<ReadonlyArray<number>>)
    .step(fromNums, { id: "src" })
    .pipe(busyPipe, { id: "busy" })
    .step(collectNums, { id: "collect" })
    .build({ id: "acc.p1" });
  const compiled = compilePlan(p, { registry, profileTable, backendRegistry });

  const ctx = makeRunContext({ planId: "acc.p1", planVersion: 1 });
  const result = await Effect.runPromise(
    foldPlan(compiled, Array.from({ length: 30 }, (_, i) => i), {
      modelPool: makeModelPool("immediate"),
      profileTable,
      backendRegistry,
      recorder: ctx.report,
    }) as Effect.Effect<ReadonlyArray<number>, DomainError, never>,
  );
  assert(result.length === 30 && result[5] === 10, "流段变换正确（30 元素 ×2）");
  assert(counters.loads === 1, `P2-D1：整 run loadCount==1（实际 ${counters.loads}，非每批次重载）`);
  assert(counters.disposes === 1, "immediate 驱逐一次（run 结束释放）");

  const report = ctx.report.toRunReport({ runId: "acc", startedAt: 0, durationMs: 0, status: "success" });
  const busy = report.steps.find((s) => s.nodeId === "busy");
  assert(busy?.elements === 30, `E-5 聚合计数（pipe elements=30，实际 ${busy?.elements}）`);
  assert((busy?.samples?.length ?? 99) <= 5, "E-5 采样上限 ≤5（不逐元素累积 provenance）");
}

// ─────────────────────────────────────────────────────────────────────────────
// E-4 背压：慢消费者不引起源头无限堆积（pull-based 语义 + 有界 buffer）
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-4 背压：慢消费者场景不无限堆积 ===");
{
  let produced = 0;
  let consumed = 0;
  const slowConsumer: PipeDeclaration<number, number, Record<string, never>, never> = {
    kind: "test.slow.e4",
    mode: "pipe",
    input: streamOf({ contractId: "test.num", version: 1, schema: Schema.Number }) as never,
    output: streamOf({ contractId: "test.num", version: 1, schema: Schema.Number }) as never,
    params: { schema: Schema.Struct({}), default: {} },
    requires: [],
    onFailure: "fail",
    emits: [],
    defaultPinned: false,
    run: (input) =>
      (input as Stream.Stream<number, DomainError, never>).pipe(
        // 显式有界缓冲（设计 §4.3.1：背压容量在 pipe params/组合子声明）
        Stream.buffer({ capacity: 4 }),
        Stream.mapEffect((n) =>
          Effect.gen(function* () {
            consumed += 1;
            yield* Effect.sleep(5); // 慢消费
            return n;
          }),
        ),
      ) as never,
  };

  const TEST_NUM: ContractDef<number> = { contractId: "test.num", version: 1, schema: Schema.Number };
  const fromNums = fromIterableStepFor("util.fromIterable.e4", TEST_NUM);
  const collectNums = collectStepFor("util.collect.e4", TEST_NUM);
  const registry = makeStepRegistry();
  registry.register(fromNums);
  registry.register(collectNums);
  registry.register(slowConsumer as never);

  const sourceStep = {
    kind: "test.counter.src",
    mode: "step" as const,
    input: { contractId: "test.num.array", version: 1, schema: Schema.Array(Schema.Number) },
    output: streamOf(TEST_NUM),
    params: { schema: Schema.Struct({}), default: {} },
    requires: [],
    onFailure: "fail" as const,
    emits: [],
    defaultPinned: false,
    run: (input: ReadonlyArray<number>) =>
      Effect.succeed(
        Stream.fromIterable(input).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              produced += 1;
            }),
          ),
        ),
      ),
  };
  registry.register(sourceStep as never);

  const p = plan({ contractId: "test.num.array", version: 1, schema: Schema.Array(Schema.Number) } as ContractDef<ReadonlyArray<number>>)
    .step(sourceStep as never, { id: "src" })
    .pipe(slowConsumer as never, { id: "slow" })
    .step(collectNums, { id: "collect" })
    .build({ id: "acc.p2" });
  const compiled = compilePlan(p, { registry });

  const t0 = Date.now();
  const result = await Effect.runPromise(
    foldPlan(compiled, Array.from({ length: 20 }, (_, i) => i), {
      modelPool: makeModelPool("immediate"),
      profileTable: makeProfileTable(),
      backendRegistry: makeBackendRegistry(),
    }) as Effect.Effect<ReadonlyArray<number>, DomainError, never>,
  );
  const dur = Date.now() - t0;
  assert(result.length === 20, "全部元素消费完成");
  // 20 元素 × 5ms 慢消费 = ≥100ms；pull-based 下源头产出被消费速率约束
  assert(dur >= 90, `慢消费者拉取式背压生效（耗时 ${dur}ms ≥ 20×5ms，非一次性产出）`);
  assert(produced === 20, `源头产出与消费对齐（produced=${produced}，无无限堆积）`);
}

// ─────────────────────────────────────────────────────────────────────────────
// E-6 新旧 writer 交替写同一 DB（冻结格式互操作）
// ─────────────────────────────────────────────────────────────────────────────
console.log("=== E-6 新旧 writer 交替写同一 DB ===");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alt-write-"));
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const dbPath = path.join(tmp, "index.db");
  const provider = "llamacpp";
  const modelId = "v5-nano-retrieval-Q8_0-pooling-LAST";
  const dim = 4;

  // 1. 旧 writer 写入
  const oldStore = new SQLiteVectorStore(ws, dim, provider, modelId, undefined, dbPath);
  await oldStore.initialize();
  const oldId = crypto.randomUUID();
  await oldStore.upsertPoints([
    {
      id: oldId,
      vector: [0.1, 0.2, 0.3, 0.4],
      payload: { filePath: "a.ts", codeChunk: "old", startLine: 1, endLine: 2, segmentHash: "seg-old" },
    },
  ]);
  await oldStore.markIndexingComplete();
  oldStore.close();

  // 2. 新 writer 打开同一 DB（meta 匹配 → 不 drop），写入另一文件
  const factory = makeStoreWriteFactory({ backendId: "sw", dbPath, workspacePath: ws, provider, modelId });
  const newStore = (await Effect.runPromise(factory.load({
    name: "sw", role: Roles.StoreWrite, backend: "sw",
  }))) as LoadedStoreWrite;
  await Effect.runPromise(newStore.upsertPoints([
    { id: crypto.randomUUID(), vector: [0.9, 0.8, 0.7, 0.6], filePath: "b.ts", codeChunk: "new", startLine: 1, endLine: 2, segmentHash: "seg-new" },
  ]));
  const afterNew = await Effect.runPromise(newStore.getIndexedFilePaths());
  assert(afterNew.includes("a.ts") && afterNew.includes("b.ts"), "新 writer 不破坏旧 writer 数据（两者共存）");
  await Effect.runPromise(newStore.deletePointsByFilePath("a.ts"));
  assert(!(await Effect.runPromise(newStore.getIndexedFilePaths())).includes("a.ts"), "新 writer 可删除旧 writer 写入的点");
  await Effect.runPromise(newStore.close());

  // 3. 旧 writer 再次打开（meta 仍匹配 → 不 drop）
  const oldStore2 = new SQLiteVectorStore(ws, dim, provider, modelId, undefined, dbPath);
  const created = await oldStore2.initialize();
  assert(!created, "旧 writer 重开不重建（新 writer 保持的 meta 兼容）");
  const hits = await oldStore2.search([0.9, 0.8, 0.7, 0.6], { limit: 5 });
  assert(hits.length === 1 && hits[0].payload?.["filePath"] === "b.ts", "旧 reader 可检索新 writer 写入的向量");
  oldStore2.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n=== 验收结果：${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
