Q: 能不能生成一个伪代码的整个系统示例，帮我理解这个系统

A: 好，用一条主线把整个系统串起来：**用户执行 `codebase search "用户认证"`，配置里关掉了 rerank**。下面按“这条命令的一生”走一遍每层的伪代码。

## 总览：一条命令的一生

```mermaid
graph TD
    A["CLI: codebase search 用户认证"]:::accent0 --> B["加载分层配置<br/>CLI > 项目 > 全局 > 默认"]
    B --> C["PlanCompiler 编译<br/>校验 patch/契约/角色绑定<br/>此时尚未加载任何模型"]
    C -->|"契约不兼容等错误"| C2["❌ 精确报错退出"]
    C --> D["Runtime 启动<br/>RunContext + Budget + 报告收集器"]
    D --> E["StepRunner 逐步执行"]:::accent1
    E --> F["ModelPool 租借能力"]:::accent2
    F --> G["Backend 真正干活<br/>Ollama / llama.cpp"]:::accent3
    G --> F
    F -->|"Step scope 关闭<br/>租约自动归还"| E
    E --> H["RunReport<br/>成功/失败/取消都生成"]:::accent1
    H --> I["渲染结果 + 关闭 Runtime"]
```

核心铁律先记住三条，后面所有代码都是它们的结果：

1. **步骤只描述“做什么”，不认识任何厂商、不碰任何资源**；
2. **所有连接错误在编译期（模型加载前）暴露**；
3. **谁持有资源谁数数（Lease），没人能直接 `dispose()`**。

---

## 1. 契约层：数据的形状（§5）

每个跨步骤的值 = Schema + 稳定 ID + 版本。`Stream<T>` 是独立种类。

```typescript
// ===== src/contracts =====
const QuerySpec = contract({
  id: "search.query-spec", version: 1,
  schema: Schema.Struct({
    raw: Schema.String,          // "用户认证"
    variants: Schema.Array(Schema.String),
    filters: Schema.optional(PathFilters),
    hop: Schema.Number,
  }),
})
type QuerySpec = Schema.Type<typeof QuerySpec>   // TS 类型自动推导

const VectorBatch = contract({ id: "search.vector-batch", version: 1, /* ... */ })
const HitSet      = contract({ id: "search.hit-set", version: 1, /* ... */ })

// 编译期比较的是 contractId + version，精确匹配（E1：不做子类型推断）
// "Stream<FileEvent>" 和 "FileEvent" 是两种契约，必须显式 collect/fromIterable 转换
```

## 2. 步骤层：干活的人（§4.3）

```typescript
// ===== src/ops/query =====
// 步骤声明：吃什么、吐什么、要什么能力、失败怎么办。
// 注意：没有 import Ollama，没有 new，没有 dispose
const embedQuery = step({
  kind: "query.embed",
  input: QuerySpec,
  output: VectorBatch,
  params: Schema.Struct({ batchSize: Schema.Number }),
  requires: [Roles.EmbedQuery],        // 我要"查询嵌入"这个角色，谁来干我不管
  onFailure: "fail",
  publishes: ["query.vector@1"],       // 向 RunFacts 发布事实（阶段 3 生效）

  run: (input, params, facts, caps) =>
    caps.EmbedQuery.embed([input.raw]).pipe(          // caps 是注入的能力服务
      Effect.map(vectors => ({ vectors, from: input })),
    ),
})

// 同型步骤 HitSet -> HitSet：可被 patch 安全删除
const rerank = step({
  kind: "hit.rerank",
  input: HitSet, output: HitSet,
  requires: [Roles.Rerank],
  onFailure: "degrade",                // 失败就直通，搜索还能用
  run: (hits, _p, _f, caps) => caps.Rerank.rerank(hits),
})
```

## 3. 计划层：流程图（§4、§12）

```typescript
// ===== src/plans =====
// 线性模板：builder 保证类型，接错了 tsc 直接红
const searchDefault = plan(QuerySpec)
  .step(parseQuery)         // QuerySpec   -> QuerySpec
  .step(applyTemplate)      // QuerySpec   -> QuerySpec
  .step(embedQuery)         // QuerySpec   -> VectorBatch
  .step(retrieveHybrid)     // VectorBatch -> HitSet
  .step(rerank)             // HitSet      -> HitSet     ← 可删
  .step(scoreSpans)         // HitSet      -> HitSet     ← 可删
  .step(assembleResult)     // HitSet      -> RunResult
  .build("search.default")
planRegistry.register(searchDefault)

// 多跳搜索 = LoopRegion（阶段 3 落地）
const twoHop = plan(QuerySpec)
  .step(parseQuery)
  .region(loop({
    id: "multi-hop",
    state: QueryState,                                  // body 契约 State -> State
    body: sequence(retrieve, summarize, rewrite, mergeState),
    focus: [{ node: "retrieve", read: "query", write: "hits" }],  // 投影复用 retrieve
    terminate: [hopLimit(2), gainBelow(0.05), enoughHits(50)],
    budget: { maxIterations: 3 },                       // 硬上限必填
  }))
  .step(assembleResult)
  .build("search.two-hop")

// 跨领域 = SubPlanRegion：call 图查询 → 代码切片 → 复用整个 search.default
const callToSearch = plan(CallQueryInput)
  .subPlan("call.query")        // -> CallGraphSelection（本质是 Span 集合）
  .step(sliceToQuerySpec)       // Span 集合 -> QuerySpec（靠 D7：Span 是通用货币）
  .subPlan("search.default")    // -> HitSet
  .step(assembleResult)
  .build("call-to-search")
```

## 4. 配置层：用户唯一要写的东西（§11）

```jsonc
// ===== autodev-config.json =====
{
  "backends": {
    "ollama.local": { "kind": "ollama", "baseUrl": "http://localhost:11434" }
  },
  "profiles": {
    "embed.query.default": {
      "role": "EmbedQuery",
      "backend": "ollama.local",
      "model": "qwen3-embedding"
    }
  },
  "plans": {
    "search": {
      "template": "search.default",
      "patches": [
        { "op": "remove", "node": "hit.rerank" }   // 关掉 = 真删节点，不是 enabled:false 空跑
      ]
    }
  }
}
```

## 5. 编译器：运行前抓住一切（§6.4）

```typescript
// ===== src/kernel/compiler =====
// 纯函数：不加载模型、不发网络请求
function compile(templateId: string, config): CompiledPlan {
  const template = planRegistry.get(templateId)

  // ① 应用 patch —— remove 命中 pinned 节点？报错
  //    remove 删掉了某事实的唯一发布者、而下游 reads 它？报错（D17 的价值）
  const nodes = applyPatches(template.body.nodes, config.plans.search.patches)

  validateParams(nodes)        // ② 每个节点参数过自己的 Schema
  validateContracts(nodes)     // ③ 相邻 contractId+version 逐对精确比较
  validateRegions(nodes)       // ④ 单入单出、深度≤4、Loop 必有 maxIterations
  validateSubPlans(nodes)      // ⑤ 检测递归引用（A 引 B 引 A = 编译错误）

  // ⑥ Role -> Profile -> Backend，缺绑定在这报错
  const bindings = resolveRoles(collectRoles(nodes), config.profiles)
  //    EmbedQuery → "embed.query.default" → "ollama.local" ✓
  //    Rerank     → 没有配置？好在它已被 remove，否则这里报错

  return { nodes, bindings, fingerprint: hash(nodes, bindings) }
}

// 用户写错了配置，得到的是这样的错误（而不是跑到一半崩）：
// ✗ [patch #1] remove "hit.spanScore" 失败：
//   下游 "result.assemble" 声明 reads "hit.spans@1"，唯一发布者是被删节点
```

## 6. 能力层：三段式绑定（§7）

```typescript
// ===== src/capability/backends =====
// Backend 是全系统唯一知道"厂商"这个词的地方
const ollamaBackend = backend({
  id: "ollama",
  capabilities: {
    "text.embed": {
      embed: (texts, opts) =>
        Effect.tryPromise({
          try: () => fetch(`${baseUrl}/api/embeddings`, {...}),
          catch: mapToDomainError,     // 401→Unauthorized, 429→RateLimited...
        }),
    },
  },
  descriptor: {                        // 对内核公开的只读事实（§7.3）
    dimension: 1024, maxBatchSize: 64,
    maxConcurrency: 4, deviceClass: "remote", exclusive: false,
  },
})

// 本地 llama.cpp：native 调用必须逐个包 uninterruptible（E19 的教训）
const llamacppBackend = backend({
  id: "llamacpp-llm",
  capabilities: {
    "text.embed": { embed: input =>
      Effect.uninterruptible(          // 不包这句：取消立刻返回，
        Effect.tryPromise(() => native.embed(input))  // 但 native 还在跑 → sequence 泄漏
      ) },
  },
  descriptor: { deviceClass: "local", exclusive: true, vramEstimate: 4_000 },
})
```

## 7. ModelPool：资源只有一个主人（§8）

```typescript
// ===== src/capability/pool =====
class ModelPool {
  private loaded = new Map<fingerprint, { model: LoadedModel, leases: number }>()

  acquire(profileId): Effect<Lease, never, Scope> =   // 需要 Scope = 必须在作用域内租
    Effect.gen(function* () {
      const key = profileFingerprint(profileId)  // key 是 Profile+配置指纹，不是厂商名
      let entry = this.loaded.get(key)
      if (!entry) {
        // 并发首次加载：后来的请求 await 同一个 Deferred，不重复加载、不泄漏
        entry = yield* this.loadWithInflightDedup(key)
      }
      entry.leases += 1
      return new Lease(entry)   // 步骤只拿得到 Lease，拿不到 model 本体
    })
}

// Lease 归还 ≠ 模型释放。归零后由驱逐策略决定（本地默认 immediate）
// ── 这就是根治 dispose bug 的方式 ──
// 旧世界：A 用完 embedder 就 dispose → B 正在用 → "Object is disposed" 进程永久 Error
// 新世界：步骤代码里根本没有 dispose 这个词，谁在用有计数，释放决策统一归口
```

## 8. 运行时：执行（§6.5、§9）

```typescript
// ===== src/kernel/runtime =====
// StepRunner：每个节点统一的七步动作
const runStep = (node: CompiledNode, input: unknown) =>
  Effect.gen(function* () {
    const span = yield* openStepSpan(node.id)                 // 1. 打开 span
    const out  = yield* Effect.scoped(function* () {           // 2. Step scope 开始
      const lease = yield* pool.acquire(node.profile)          // 3. 租能力
      const caps  = lease.capabilities                         //    注入 EmbedQuery 等服务
      budget.charge({ modelCalls: 1 })                         // 4. 记预算（原子）
      const result = yield* node.def.run(input, node.params, facts, caps)  // 5. 执行
      report.record(node.id, result)                           // 6. 计数/provenance
      return result
    })                                                        // 7. scope 关闭 → 租约自动归还
    yield* span.close()
    return out
  }).pipe(applyFailurePolicy(node.onFailure))   // fail / degrade(直通) / substitute

// 执行整个 Plan = 把 Sequence 左折叠成一条 Effect
const program = compiled.nodes.reduce(
  (acc, node) => acc.pipe(Effect.flatMap(out => runStep(node, out))),
  Effect.succeed(runInput),
)

// 取消：Ctrl-C / MCP 取消 → Fiber interruption 沿树传播
//   可中断部分：立即停；native 调用：等当前这一次跑完再停（保 sequence 归还）
// 预算耗尽：BudgetExhausted 是"正常终止"，记录原因进报告，不伪装成功
```

## 9. 报告：四种结局都产出（§10）

```typescript
// 本次运行自动生成的 RunReport（示意）：
{
  identity:  { runId: "r_01H...", plan: "search.default@3", fingerprint: "a1b2c3" },
  patches:   [{ op: "remove", node: "hit.rerank", source: "project:autodev-config.json" }],
  bindings:  { EmbedQuery: { profile: "embed.query.default", backend: "ollama", dim: 1024 } },
  timing:    { totalMs: 812, "query.embed": 240, "retrieve.hybrid": 380 },
  counts:    { candidates: 120, hits: 20, deduped: 12 },
  resources: { modelLoads: 1, peakConcurrency: 1, evictions: 0 },
  control:   { degraded: [], cancelled: false, budget: { modelCalls: 2, wallClockMs: 812 } },
}
```

## 10. Surface：唯一入口（§13）

```typescript
// ===== src/surfaces/cli =====
// runPromise 全项目只出现在这种边界处
async function cliSearch(query: string) {
  const config   = loadLayeredConfig()                     // CLI > 项目 > 全局 > 默认
  const compiled = compile("search.default", config)       // ← 错误在这死掉，零副作用
  const runtime  = await ManagedRuntime.make(AppLayer)     // 组合根：注册所有 Backend

  const result = await runtime.run(program(compiled, { query }))  // 唯一一次 runPromise
  render(result)
  await runtime.close()    // 显式关闭：watch fiber、ModelPool、native 上下文全归位
}

// MCP 服务器：长生命周期持有一个 ManagedRuntime + ModelPool
// 每个请求 = 独立 Run scope + Budget + 配置快照 → 并发请求互不串扰
```

---

## 心智模型：十个部件一句话

| 部件 | 一句话 |
|---|---|
| Contract | 步骤之间传的数据名片，带 ID 可校验 |
| Step / Pipe | 干活的人，只认识“角色”不认识厂商 |
| Plan / Region | 流程图，线性为主，三种受限控制流 |
| Patch | 用户对流程图的橡皮擦和插线板 |
| PlanCompiler | 开工前的质检员，错误全部前置 |
| Role → Profile → Backend | 我要什么 → 这场景用谁 → 谁来干 |
| ModelPool / Lease | 器材管理员，借出有数、归还自动 |
| Runtime / Budget | 工头 + 记账先生，管作用域和限额 |
| RunReport | 每次施工的验收单，成败取消都有 |
| Surface | 大门，Promise 世界和 Effect 世界的唯一口岸 |

阅读时的诀窍：**任何一行代码问三个问题**——它认识厂商吗（只有 Backend 认识）？它碰资源吗（只有 Pool/Backend 碰）？它的错误什么时候暴露（编译期还是执行前）？答案几乎总是这套设计想固定的那条边界。
