/**
 * 阶段 1 验收脚本（场景 A/B/D/F/G 编译期 + 资源池验证 + 维度对账）
 *
 * 不需要真实模型/DB，验证 Kernel + Patch + Compiler + ModelPool 的正确性。
 * 场景 D（新增后端）通过注册第二个 EmbedQuery backend 验证。
 * 维度对账验证 detectVecDimension/checkDimension（内存库 + sqlite-vec 虚拟表，无真实索引数据）。
 *
 * 运行：npx tsx scripts/evidence/260812-phase1-acceptance.ts
 */
import { Effect } from "effect";
import Database from "better-sqlite3";
import { getLoadablePath } from "sqlite-vec";
import { compilePlan } from "../../src2/kernel/compiler/compiler";
import { explain } from "../../src2/kernel/compiler/explain";
import { makeDefaultStepRegistry } from "../../src2/platform/node/app-layer";
import { makeModelPool } from "../../src2/capability/pool/model-pool";
import { searchDefaultPlan } from "../../src2/plans/search-default";
import { makeBackendRegistry } from "../../src2/capability/registry";
import { makeProfileTable } from "../../src2/capability/profiles";
import { Roles } from "../../src2/capability/roles";
import { ContractViolation } from "../../src2/probes/schema-proto";
import { detectVecDimension, checkDimension } from "../../src2/capability/backends/store-read";
import { makeRerankLlamacppFactory } from "../../src2/capability/backends/rerank";
import type { PlanPatch } from "../../src2/kernel/patch/schema";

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
// 公共：构建最小 CompileContext（fake backends，不加载真实模型）
// ─────────────────────────────────────────────────────────────────────────────
function makeTestContext() {
  const registry = makeDefaultStepRegistry();
  const backendRegistry = makeBackendRegistry();
  const profileTable = makeProfileTable();

  // 注册 fake backends（load 返回空对象，dispose noop）
  const fakeFactory = (id: string) => ({
    backendId: id,
    descriptor: { backendId: id, deviceClass: "local" as const },
    instanceKey: () => id,
    load: () => Effect.succeed({ embed: () => Effect.succeed([1]), rerank: () => Effect.succeed([]), dispose: () => Effect.succeed(undefined), search: () => Effect.succeed([]) }),
    dispose: () => Effect.succeed(undefined),
  });
  backendRegistry.register(fakeFactory("embed.fake"));
  backendRegistry.register(fakeFactory("rerank.fake"));
  backendRegistry.register(fakeFactory("store.fake"));
  profileTable.bind({ name: "eq", role: Roles.EmbedQuery, backend: "embed.fake" });
  profileTable.bind({ name: "rr", role: Roles.Rerank, backend: "rerank.fake" });
  profileTable.bind({ name: "sr", role: Roles.StoreRead, backend: "store.fake" });

  return { registry, backendRegistry, profileTable };
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 场景 A：关闭重排（remove('hit.rerank')）===");

{
  const ctx = makeTestContext();
  const patches: PlanPatch[] = [{ op: "remove", node: "hit.rerank" }];
  const compiled = compilePlan(searchDefaultPlan, ctx, patches);
  const hasRerank = compiled.compiledSteps.some((s) => s.node.kind === "hit.rerank");
  assert(!hasRerank, "remove('hit.rerank') 后 Plan 不含 rerank 节点");
  assert(compiled.patches.length === 1, "patch 被记录到 CompiledPlan");
  assert(compiled.compiledSteps.length === 5, "剩余 5 个节点（parse/template/embed/retrieve/assemble）");

  // 验证契约链仍完整（compile 通过即证明）
  assert(compiled.fingerprint.includes("hit.rerank") === false, "fingerprint 不含 hit.rerank");
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 场景 B：替换查询预处理 + 契约校验 ===");

{
  const ctx = makeTestContext();

  // B1: replace('query.template', 'query.parse') 应该编译失败
  //   query.parse 输出 query.spec，但 query.template 位置的下游 query.embed 期望 query.spec 输入
  //   query.parse 是 SearchInput -> QuerySpec，放在 query.template 位置（上游是 query.parse 输出 query.spec）
  //   query.parse 的 input 是 search.input，与上游 query.spec 不兼容 → compile 报错
  let caught = false;
  try {
    compilePlan(searchDefaultPlan, ctx, [{ op: "replace", node: "query.template", with: "query.parse" }]);
  } catch (e) {
    caught = e instanceof ContractViolation;
  }
  assert(caught, "replace 为契约不兼容的步骤 → 编译期 ContractViolation（运行副作用前报错）");

  // B2: patch 目标不存在 → 编译期报错
  let caught2 = false;
  try {
    compilePlan(searchDefaultPlan, ctx, [{ op: "remove", node: "nonexistent.node" }]);
  } catch (e) {
    caught2 = e instanceof ContractViolation;
  }
  assert(caught2, "patch 目标不存在 → 编译期 ContractViolation");

  // B3: setParams 工作正常
  const compiled3 = compilePlan(searchDefaultPlan, ctx, [
    { op: "setParams", node: "query.template", params: { provider: "ollama", modelId: "qwen3-embedding:0.6b" } },
  ]);
  const templateStep = compiled3.compiledSteps.find((s) => s.node.kind === "query.template");
  assert(
    (templateStep!.decodedParams as { provider: string }).provider === "ollama",
    "setParams 成功覆盖 query.template 参数",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 场景 D：新增嵌入后端（不改 ops 代码）===");

{
  const ctx = makeTestContext();
  // 新增第二个 EmbedQuery backend（场景 D 核心：只注册，不改 ops）
  ctx.backendRegistry.register({
    backendId: "embed.ollama",
    descriptor: { backendId: "embed.ollama", deviceClass: "remote", dimension: 1024 },
    instanceKey: () => "embed.ollama",
    load: () => Effect.succeed({ embed: () => Effect.succeed([1]), dispose: () => Effect.succeed(undefined) }),
    dispose: () => Effect.succeed(undefined),
  });
  ctx.profileTable.bind({ name: "eq.ollama", role: Roles.EmbedQuery, backend: "embed.ollama" });

  assert(ctx.backendRegistry.has("embed.ollama"), "新 backend 注册成功");
  // ProfileTable 按 role 存一个 profile；切换绑定后 resolve 返回新 backend
  ctx.profileTable.bind({ name: "eq", role: Roles.EmbedQuery, backend: "embed.ollama" });
  assert(ctx.profileTable.tryResolve(Roles.EmbedQuery)!.backend === "embed.ollama", "角色绑定可切换到新 backend（不改 ops 代码）");
  // compile 仍通过（ops 代码未改）
  const compiled = compilePlan(searchDefaultPlan, ctx);
  assert(compiled.compiledSteps.length === 6, "新 backend 不影响 Plan 编译");
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n=== 场景 F：GPU 自动切换（ModelPool 引用计数 + immediate 驱逐）===");

{
(async () => {
  const pool = makeModelPool("immediate");
  let loadCount = 0;
  let disposeCount = 0;
  const loader = () =>
    Effect.succeed({}).pipe(
      Effect.tap(() => Effect.sync(() => loadCount++)),
    );
  const disposer = () => Effect.sync(() => disposeCount++);

  // F1: 并发 acquire 同一 key 且 lease 重叠 → 只加载一次（Deferred 去重）
  // 用 sleep 制造重叠窗口：holdTask 先 acquire，overlapTask 在 holdTask 持有期间 acquire
  const holdTask = Effect.scoped(
    Effect.gen(function* () {
      const lease = yield* pool.acquire("model.a", loader as never, disposer as never);
      yield* Effect.sleep("30 millis"); // 持有 lease，制造重叠窗口
      return lease;
    }),
  );
  const overlapTask = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.sleep("5 millis"); // 稍晚开始，此时 holdTask 已 load 并持有 lease
      const lease = yield* pool.acquire("model.a", loader as never, disposer as never);
      yield* Effect.sleep("10 millis");
      return lease;
    }),
  );
  await Effect.runPromise(Effect.all([holdTask, overlapTask], { concurrency: 2 }));

  assert(loadCount === 1, "并发 acquire 同一 key 且 lease 重叠 → 只加载一次（Deferred 去重）");
  assert(disposeCount === 1, "两个 lease 都归还后 immediate 驱逐释放一次");
  assert(!pool.isLoaded("model.a"), "释放后 pool 不再持有实例");

  // F2: E13 场景——并发任务不会互相 dispose（引用计数保护）
  const task = (holdMs: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const lease = yield* pool.acquire("model.b", loader as never, disposer as never);
        yield* Effect.sleep(`${holdMs} millis`);
        return lease;
      }),
    );
  await Effect.runPromise(Effect.all([task(10), task(40)], { concurrency: 2 }));

  // 短任务先归还（refCount 2->1），长任务仍持有 → 不 dispose
  // 长任务归还后（refCount 1->0）→ dispose
  assert(loadCount === 2, "model.b 并发去重只加载一次（总 loadCount=2）");
  assert(disposeCount === 2, "E13 解决：短任务归还不触发 dispose，最后一个归还才释放");
  console.log(`\n  [ModelPool] loadCount=${loadCount} disposeCount=${disposeCount}`);

    // ─────────────────────────────────────────────────────────────────────────
    console.log("\n=== 场景 F-：instanceKey 实例身份（固化参数纳入 key）===");

    // minScore 在 load 时固化进 rerank 实例 → 必须纳入 instanceKey。
    // 否则不同阈值的 profile 静默共享实例，后加载者的阈值被忽略（2026-08-29 修复）
    const rf = makeRerankLlamacppFactory({ backendId: "rerank.test", ggufPath: "/dev/null" });
    const p = (minScore: number) => ({ name: `rr.${minScore}`, role: Roles.Rerank, backend: "rerank.test", params: { minScore } });
    assert(
      rf.instanceKey(p(0.2)) !== rf.instanceKey(p(0.5)),
      "不同 minScore 的 profile → 不同 instanceKey（各自加载实例）",
    );
    assert(
      rf.instanceKey(p(0.5)) === rf.instanceKey(p(0.5)),
      "相同 minScore 的 profile → 相同 instanceKey（共享实例）",
    );
    // 未设 minScore 的 profile 与设了的不共享
    const noMin = { name: "rr.none", role: Roles.Rerank, backend: "rerank.test" } as const;
    assert(
      rf.instanceKey(noMin) !== rf.instanceKey(p(0.2)) && rf.instanceKey(noMin) !== rf.instanceKey(p(0.5)),
      "未设 minScore → 独立 instanceKey",
    );

    // ─────────────────────────────────────────────────────────────────────────
    console.log("\n=== 场景 F+：维度自动探测与对账（磁盘 DDL 解析，配置 dimension 已移除）===");

    // 内存库 + sqlite-vec 虚拟表，模拟旧 writer 建表格式（embedding float[N]）
    const dimDb = new Database(":memory:");
    dimDb.loadExtension(getLoadablePath());
    dimDb.exec(
      "CREATE VIRTUAL TABLE vec_chunks USING vec0(embedding float[768] distance_metric=cosine)",
    );
    const detected = detectVecDimension(dimDb);
    assert(detected === 768, "detectVecDimension 从 vec_chunks DDL 解析出 768");

    const emptyDb = new Database(":memory:");
    emptyDb.loadExtension(getLoadablePath());
    assert(
      detectVecDimension(emptyDb) === undefined,
      "无 vec_chunks 表（无索引）→ undefined，对账跳过",
    );

    const okDim = await Effect.runPromise(Effect.either(checkDimension(Array(768).fill(0), detected)));
    assert(okDim._tag === "Right", "查询向量维度 = 索引维度 → 放行");
    const badDim = await Effect.runPromise(Effect.either(checkDimension(Array(1024).fill(0), detected)));
    assert(
      badDim._tag === "Left" && badDim.left instanceof ContractViolation,
      "查询向量维度 ≠ 索引维度 → ContractViolation（提示重建索引）",
    );

    // ─────────────────────────────────────────────────────────────────────────
    console.log("\n=== 场景 G：导出运行报告（explain + RunReport 结构）===");

    const ctx2 = makeTestContext();
    const compiled = compilePlan(searchDefaultPlan, ctx2, [{ op: "remove", node: "hit.rerank" }]);
    const exp = explain(compiled, ctx2);
    assert(exp.planId === "search.default", "explain.planId 正确");
    assert(exp.nodes.length === 5, "explain.nodes 反映 patch 后的节点数");
    assert(exp.patches.length === 1 && exp.patches[0].op === "remove", "explain.patches 记录生效 patch");
    assert(exp.bindings.length >= 2, "explain.bindings 含角色绑定（EmbedQuery + StoreRead）");

    const hasFingerprint = compiled.fingerprint.length > 0;
    assert(hasFingerprint, "CompiledPlan 有稳定 fingerprint");

    // ─────────────────────────────────────────────────────────────────────────
    console.log(`\n=== 验收结果：${passed} passed, ${failed} failed ===`);
    if (failed > 0) process.exit(1);
  })();
  }
