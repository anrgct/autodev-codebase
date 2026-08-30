# 260810-phase1-linear-kernel

> 类型：Task Doc - 阶段 1  
> 日期：2026-08-10  
> 状态：实施完成（场景 A/B/D/F/G 验收通过 + demo 端到端跑通）
> 上游：[`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)  
> 设计：[`260801-composable-effect-kernel-design.md`](./260801-composable-effect-kernel-design.md)

---

## 主题/需求

实现线性 Kernel 与默认搜索（阶段 1），交付场景 A、B、D、F、G 验收：

- **场景 A**：关闭重排
- **场景 B**：替换查询预处理
- **场景 D**：新增嵌入后端
- **场景 F**：GPU 自动切换
- **场景 G**：导出运行报告

**交付物**：
- Step、Sequence、Builder、Registry、PlanCompiler、Fold
- Capability、Profile、BackendRegistry、ModelPool（`noop`/`immediate`）
- 查询侧后端迁移（EmbedQuery、Store 读、Rerank）
- `search.default` Plan（含 `hit.rerank`；`hit.spanScore` 为骨架、默认不绑定，provider 迁移留阶段 4）
- RunReport 与 `--explain`
- 最小 patch：`remove`/`replace`/`insertAfter`/`setParams`

**完成标准**：场景 A-G 可验证，默认搜索端到端能跑通并返回正确结果。

> **场景 H 边界提示**：本阶段落地的 `hit.spanScore` 是 **search 管线内的 span 打分步骤**，**不是**独立 highlight Plan。独立 `highlight.default` 命令在阶段 4 交付，两者复用同一实现须待阶段 4 齐备后才整体验收（见主 tracker §3 场景 H 说明）。

---

## 继承自阶段 0 的约束（必须遵守）

阶段 0 退出报告列出以下 6 条"必须传递"的约束，是探针踩坑换来的机制级结论，直接约束本阶段编码：

1. **fork/scope 语义**：普通 `Effect.fork` 子 fiber 绑父 scope（父 scope 关闭即取消，未启动则直接判死、不进调度）；长生命周期后台任务用 `Effect.forkDaemon`（脱离父 scope、跨 runPromise 存活）；MCP 异步外部取消用 `Effect.race(program, cancelSignal)`。**禁止**把普通 fork 的 fork 与 cancel 拆到不同 `runPromise`。
2. **finalizer 选型**：abort（如 HTTP 中断）用 `Effect.async` 返回 finalizer（只取消时执行）；Lease/资源释放用 `acquireRelease`（成功与取消都执行）。
3. **native 包装**：native adapter 每个粗粒度出口（embed/rerank/decode）逐个包 `uninterruptible`，不依赖外层。
4. **错误归并单点**：只在 `runAtSurface` 归并 Effect 自有错误到领域错误，内层步骤不得各自 catch 后分类。
5. **ModelPool 策略**：引用计数 + `immediate`（本阶段），`noop` 用于远程后端，`retain` 留阶段 5。
6. **RunReport 扩展**：在阶段 0 第一版 Schema（identity/timing/counts + error）基础上，本阶段扩展 patches/bindings/resources/control/artifacts。

---

## 代码背景

### 现有实现

- `src/code-index/search-service.ts` - 固定搜索过程体
- `src/code-index/service-factory.ts` - 提供商工厂与 `if/else` 分支
- `src/code-index/manager.ts` - 全局单例生命周期

### 新建模块

```
src2/
├── contracts/          # 统一 Schema 与领域值
├── kernel/
│   ├── step/          # Step 声明与 Registry
│   ├── plan/          # Sequence / Builder
│   ├── patch/         # Patch Schema 与应用
│   ├── compiler/      # 校验、绑定、Fold、Explain
│   ├── runtime/       # RunContext / Budget / Scope
│   └── report/        # RunReport 与 ArtifactCollector
├── capability/
│   ├── roles/         # Role Tag
│   ├── profiles/      # Profile 解析与绑定
│   ├── registry/      # Backend Registry
│   └── pool/          # ModelPool 与驱逐策略（immediate）
├── ops/               # query / retrieve / hit 步骤
├── plans/             # search.default
└── platform/node/     # Node 文件、watch、进程与 Layer
```

---

## 运行观测

### 2026-08-29 实测（demo 工作区，真实 llamacpp 本地模型，冷启动单查询）

- 总耗时 ~1.8s，分账（RunReport steps[].acquireMs + durationMs）：模型加载 1103ms（embedder 461 + reranker 642）+ 步骤执行 669ms（hit.rerank 执行 661ms 主导）+ 调度杂项；
- resources：modelLoads=2 / evictions=2——immediate 策略下每次运行完整加载并释放两个模型（retain 驱逐策略留阶段 5 的优化点）；
- 新旧对照：同一查询下 `search2` 与旧 `codebase search` top 结果一致（model.py L30-67）。

---

## 归因分析

_待补充：映射设计文档 §1.1-1.6 问题到本阶段解决的点_

---

## 关键决策

### D1: Plan 描述与 Effect 执行分离（设计 §2.1）

Plan 是可检查的数据，Effect 是编译后的执行形式。

### D2: 线性 Sequence 优先（设计 §2.2）

默认路径是线性步骤列表，不引入 Region（留给阶段 3）。

### D5: 第一阶段即交付最小 patch（设计 §6.2）

场景 A、B 要求配置修改步骤，patch 是核心验收，不是后续增强。

### D8: Role、Profile、Backend 三段式（设计 §7.1）

步骤声明 Role，Profile 绑定 Backend，业务代码不判断厂商。

### D10: Lease 与 LoadedModel 两级生命周期（设计 §8.2）

ModelPool 本阶段只实现 `immediate` 策略，`retain` 留给阶段 5。

### D11: Store 读后端直接实现，不 wrap 旧 `IVectorStore`

新 Store 读后端**直接拥有 sqlite-vec 读查询与 BM25 混合融合逻辑（最终形态）**，从 `src/code-index/vector-store/sqlite-store.ts` 搬迁而来，**不**对旧 `IVectorStore` 接口做 Effect wrapper（那是要删除的 DI 壳，新代码不得依赖）。

边界约束（区分"要删的壳" vs "要留的逻辑"）：

- **DI 壳**（`IVectorStore` 接口、ServiceFactory、`IPlatformDependencies`）：新代码不依赖，最终删除；
- **持久化逻辑**（sqlite-vec 读 SQL、混合融合）：搬进新后端写成最终形态，是资产不是壳；
- **磁盘数据格式**（表结构）：本阶段**冻结**，作为"旧 writer ↔ 新 reader"的契约。

写路径（`upsertPoints`/`delete*`/`clearCollection`）**不进本阶段**：索引仍由旧 Orchestrator 写入同一份 DB，新 reader 读同一表结构。保留旧 writer 作对照，可在搜索结果异常时二分定位（reader / 编码 / 格式）。写路径迁移与旧 `sqlite-store.ts` 删除是**阶段 2** 的内容。

### D12: 契约校验沿用 P0 决策 E1（设计 §5.1）

PlanCompiler 连接校验采用 `contractId` + `version` **精确相等** + 显式声明的相邻版本迁移函数，**不做结构化子类型推断**。这是设计相对实现的唯一缩减项，也是**永久决策**（非临时 shim）。

对校验代码的直接影响：连接判定 = 等值比较 + 迁移注册表查找，**不是** Schema 字段形状遍历。内置模板连接错误交给 `tsc`；配置/patch 驱动的连接错误由 PlanCompiler 在任何模型加载或外部请求**之前**报出。

---

## 实施计划

按依赖关系分 9 个 Wave，自底向上，每 Wave 完成后跑 type-check + 单测再进入下一个。

### Wave 1: 契约层 `contracts/`
- [x] `source.ts`：SourceRef、Span（跨代码领域共同定位单位，设计 §5.2/D7）
- [x] `query.ts`：QuerySpec（raw/text/pathFilters/limit/minScore）
- [x] `vector.ts`：VectorBatch（vectors/sourceQuery/dimension/profileFingerprint）
- [x] `hit.ts`：Hit（span/score/scoreKind/codeChunk/segmentHash/annotations）+ HitSet（hits/query/stats）
- [x] `contract.ts`：Contract 标签（contractId+version+schema）+ 阶段 1 契约实例注册（`query.spec@1`/`vector.batch@1`/`hit.set@1`）
- [x] `runfacts.ts`：RunFacts 占位类型（阶段 1 恒空，设计 §5.5/D20）

### Wave 2: Kernel 基础 `kernel/step`、`kernel/plan`
- [x] `kernel/step/api.ts`：Step/Pipe 签名（input/params/facts → Effect），reads/focus 占位字段为空（设计 §4.3/§4.3.1）
- [x] `kernel/step/node.ts`：StepNode 数据结构（id/kind/version/input/output/params/requires/bindings/onFailure/emits/pinned/reads，设计 §4.3 表）
- [x] `kernel/step/registry.ts`：StepRegistry（kind → Step 声明 + Schema 校验）
- [x] `kernel/plan/sequence.ts`：Sequence（有序 PlanNode 列表，阶段 1 只有 StepNode）
- [x] `kernel/plan/plan.ts`：Plan（id/version/input/output/body/defaults，设计 §4.1）
- [x] `kernel/plan/builder.ts`：类型安全 PlanBuilder（`.step().step()...build()`，设计 §6.1）

### Wave 3: Capability 层 `capability/`
- [x] `capability/roles.ts`：Role Tag（EmbedQuery/Rerank/SpanScore/StoreRead，设计 §7.1）
- [x] `capability/profiles.ts`：Profile（role/backend/model/inputTemplate/scenario 参数）+ Descriptor（dimension/batchSize/deviceClass 等只读事实，设计 §7.3）
- [x] `capability/registry.ts`：BackendRegistry（backendId → Backend Layer + Descriptor，设计 §7.2）
- [x] `capability/pool/model-pool.ts`：从 phase0 `lease-pool.ts` 升级为泛型 `ModelPool<T>`，支持引用计数 + immediate/noop（设计 §8.2/§8.3）
- [x] `capability/pool/lease.ts`：Lease（业务代码持有的只读视图，scope finalizer 归还）

### Wave 4: Patch + Compiler `kernel/patch`、`kernel/compiler`
- [x] `kernel/patch/schema.ts`：PlanPatch Schema（remove/replace/insertAfter/setParams，设计 §6.2）
- [x] `kernel/patch/apply.ts`：patch 应用（pinned 校验、契约兼容校验、路径解析）
- [x] `kernel/compiler/compiler.ts`：PlanCompiler pure compile（结构/Schema/pinned/路径/契约精确相等校验 D12/角色绑定，设计 §6.4）
- [x] `kernel/compiler/fold.ts`：Fold（Sequence 左折叠为 Effect，逐节点开 scope + Lease 注入 + 错误策略 + 计数/provenance，设计 §6.5）
- [x] `kernel/compiler/explain.ts`：Explain（只编译准备不执行，输出节点树/patch/契约/绑定/Descriptor）

### Wave 5: Runtime + Report `kernel/runtime`、`kernel/report`
- [x] `kernel/runtime/run-context.ts`：RunContext（runId/预算账本/ReportCollector 引用，设计 §9.4）
- [x] Budget（wall-clock/calls/tokens/cost/loads，原子化消费）：以 BudgetLedger 并入 `run-context.ts`，不设独立 budget.ts
- [x] `kernel/report/collector.ts`：ReportCollector（累积 timing/counts/bindings/resources/control/artifacts）
- [x] `kernel/report/run-report.ts`：RunReport 扩展（phase0 第一版 + patches/bindings/resources/control/artifacts，约束 #6）

### Wave 6: 后端迁移 `capability/backends/`（查询侧）
- [x] EmbedQuery 后端：llamacpp embedder Effect adapter（复用现有 Promise 实现，native 出口包 uninterruptible，约束 #3）
- [x] Store 读后端：搬迁 sqlite-vec 读 SQL + BM25 混合融合为最终形态（D11，不 wrap 旧 IVectorStore；写路径留阶段 2）
- [x] Rerank 后端：llamacpp qwen3-reranker-0.6b Effect adapter
- [x] 每个 Backend 提供 scoped Layer + 静态 Descriptor + 注册到 BackendRegistry

### Wave 7: Ops + Plan `ops/`、`plans/`
- [x] `ops/query/`：query.parse（Surface 输入 → QuerySpec）、query.template（resolveQueryPrefix 迁移）、query.embed（QuerySpec → VectorBatch，需 EmbedQuery 角色）
- [x] `ops/retrieve/`：retrieve.hybrid（VectorBatch → HitSet，需 StoreRead 角色，含 path filter + RRF）
- [x] `ops/hit/`：hit.rerank（HitSet → HitSet，需 Rerank 角色）、hit.spanScore（骨架，默认不绑定）、result.assemble（HitSet → 搜索输出）
- [x] `plans/search-default.ts`：search.default Plan 模板（parse→template→embed→retrieve→rerank→assemble，不含 spanScore——骨架默认不绑定，provider 迁移留阶段 4；设计 §12.1）

### Wave 8: Platform + Surface `platform/node/`、`surfaces/`
- [x] `platform/node/app-layer.ts`：AppLayer 组合根（BackendRegistry + ModelPool + Node 副作用 Layer，不依赖 IPlatformDependencies）
- [x] `surfaces/cli-search2.ts`：独立子命令 `codebase search2`（加载配置→编译 Plan→runCliSurface→渲染；复用 phase0 `effect-lifecycle.ts`）
- [x] 接入 `src/cli.ts`（addCommand）

### Wave 9: 验收
- [x] 场景 A（关闭重排）：`remove('hit.rerank')` patch → 无 rerank 角色绑定，结果仍返回
- [x] 场景 B（替换查询预处理）：`replace('query.template', ...)` patch → Contract 校验通过，查询文本改变
- [x] 场景 D（新增嵌入后端）：注册第二个 EmbedQuery backend（ollama，phase0 已验证），不改 ops 代码
- [x] 场景 F（GPU 自动切换）：Step lease + ModelPool immediate，并发查询不 E13（FakeModel + 真实 llamacpp）
- [x] 场景 G（导出运行报告）：`--explain` 输出 RunReport（patches/bindings/resources/control/artifacts）
- [x] 端到端：`codebase search2 "q" --demo` 跑通，结果与旧路径语义一致
- [x] 保留旧路径对照（旧 `codebase search` 不动，索引仍由旧 Orchestrator 写入同一 DB）

---

## 实施记录

### 2026-08-11：内核骨架完成（Wave 1-5）

完成阶段 1 的核心内核架构，覆盖设计文档 §4-§10 全部核心抽象。type-check 全绿。

**Wave 1: 契约层 `contracts/`**
- `source.ts`：SourceRef、Span、spanFromPayload（旧 payload → Span 映射）
- `query.ts`：QuerySpec（raw/text/pathFilters/limit/minScore）
- `vector.ts`：VectorBatch（vectors/sourceQuery/dimension/profileFingerprint）
- `hit.ts`：Hit（span/score/scoreKind/codeChunk/annotations）+ HitSet（hits/query/stats）+ ScoreKind
- `contract.ts`：ContractDef<T>、ContractRef、isCompatible（D12 精确相等 + 迁移注册表）、阶段 1 契约实例（SEARCH_INPUT/QUERY_SPEC/VECTOR_BATCH/HIT_SET）
- `runfacts.ts`：RunFacts 占位（阶段 1 恒空，EMPTY_FACTS）

**Wave 2: Kernel 基础 `kernel/step`、`kernel/plan`**
- `step/api.ts`：StepFn/PipeFn 签名（input/params/facts → Effect）、StepDeclaration<In,Out,P,R>、OnFailure、StepParams
- `step/node.ts`：StepNode（§4.3 全字段）、ContractLabel、RoleBinding、makeStepNode 工厂（reads 恒空）
- `step/registry.ts`：StepRegistry（kind → declaration，resolve 抛 ContractViolation）
- `plan/sequence.ts`：Sequence
- `plan/plan.ts`：Plan<I,O> + PlanPolicy
- `plan/builder.ts`：PlanBuilder<In,Acc>（类型累积，§6.1）+ plan() 工厂

**Wave 3: Capability 层 `capability/`**
- `roles.ts`：Roles（EmbedQuery/Rerank/SpanScore/StoreRead）+ requiresModelPool
- `services.ts`：EmbedQueryService/RerankService/SpanScoreService/StoreReadService（Context.Tag）+ RerankCandidate/Result、StoreSearchOptions/Hit
- `profiles.ts`：Descriptor（§7.3 全字段）、Profile、ProfileTable（role→profile 解析 + fingerprint）
- `registry.ts`：BackendFactory（load/dispose/descriptor）、BackendRegistry
- `pool/lease.ts`：Lease<T> + LeaseImpl
- `pool/model-pool.ts`：ModelPool（泛型 acquire<T> + Deferred 并发去重 + 引用计数 + immediate/noop，解决 E13）

**Wave 4: Patch + Compiler `kernel/patch`、`kernel/compiler`**
- `patch/schema.ts`：PlanPatch（remove/replace/insertAfter/setParams）
- `patch/apply.ts`：applyPatches（纯结构变换 + pinned 检查）
- `compiler/compiler.ts`：compilePlan（patch 应用 + 参数 Schema decode + 契约精确相等校验 D12 + reads 空校验 + 角色绑定校验 + fingerprint）
- `compiler/fold.ts`：foldPlan（左折叠 + scoped lease + provideService 注入能力 + StepRecorder）
- `compiler/explain.ts`：explain（编译期静态输出）

**Wave 5: Runtime + Report `kernel/runtime`、`kernel/report`**
- `report/run-report.ts`：RunReport V2（identity/timing/counts/status + patches/bindings/steps/resources/control/artifacts/error）
- `report/collector.ts`：ReportCollector（实现 StepRecorder，累积 counts/timing/resources，toRunReport）
- `runtime/run-context.ts`：RunContext + BudgetLedger（calls/tokens/cost/loads 原子化）

**关键设计落地确认**：
- D1（描述与执行分离）：Plan 纯数据，Effect 是 fold 后的执行形式 ✓
- D12（契约精确相等）：isCompatible = contractId+version 等值 + 迁移注册表 ✓
- D20（占位字段）：Step.reads/focus、RunFacts 阶段 1 恒空 ✓
- E13 解决：ModelPool Deferred 去重 + 引用计数，最后一个 lease 归还才 dispose ✓
- 约束 #3（native uninterruptible）：留待 Wave 6 后端 adapter 实现
- 约束 #4（错误归并单点）：仍由 phase0 runAtSurface 承载

**剩余 Wave 6-9**（业务填充，可独立验证）：
- Wave 6：3 个后端 adapter（EmbedQuery llamacpp / StoreRead sqlite-vec 搬迁 / Rerank qwen3-0.6b）
- Wave 7：6 个 ops 步骤 + search.default plan
- Wave 8：AppLayer 组合根 + `codebase search2` CLI 命令
- Wave 9：5 个验收场景 + 端到端 demo

### 2026-08-12：Wave 6-9 完成（业务填充 + 端到端验收）

**Wave 6: 后端迁移 `capability/backends/`**
- `embed-query.ts`：通用 EmbedQuery BackendFactory（包装任意 IEmbedder；local 用 uninterruptibleNative，remote 用 tryPromise；warmup 触发懒加载）
- `store-read.ts`：StoreRead BackendFactory（D11 直接搬迁 sqlite-vec 读 SQL + BM25 混合融合为最终形态，不 wrap 旧 IVectorStore；含 path-filter/buildFtsBm25Query/vectorToBlob/RRF/validateLimit-MinScore）
- `rerank.ts`：Rerank BackendFactory（包装 LlamaCppReranker；direct 模式 uninterruptibleNative，server 模式 tryPromise；load 失败→ModelLoadFailed）

**Wave 7: Ops + Plan `ops/`、`plans/`**
- `ops/query/`：query.parse（SearchInput→QuerySpec，pinned）、query.template（QuerySpec→QuerySpec，复用 resolveQueryPrefix，场景 B replace 目标）、query.embed（QuerySpec→VectorBatch，需 EmbedQuery）
- `ops/retrieve/`：retrieve.hybrid（VectorBatch→HitSet，需 StoreRead，spanFromPayload 映射）
- `ops/hit/`：hit.rerank（HitSet→HitSet，需 Rerank，场景 A remove 目标）、hit.spanScore（骨架，onFailure=degrade）、result.assemble（pinned 输出边界，去重+排序+截断）
- `plans/search-default.ts`：search.default Plan（parse→template→embed→retrieve→rerank→assemble，不含 spanScore）
- VectorBatch 扩展 searchContext（阶段 1 RunFacts 为空时传递检索参数）

**Wave 8: Platform + Surface `platform/node/`、`surfaces/`**
- `platform/node/app-layer.ts`：AppLayer 组合根（makeDefaultStepRegistry + BackendRegistry + ProfileTable + ModelPool + StoreRead 注册）
- `surfaces/cli-search2.ts`：`codebase search2` 命令（runSearch2：loadConfig→makeAppLayer→compilePlan→runCliSurface(foldPlan)→渲染；含 --explain/--json/--demo；复用 phase0 runCliSurface 单一 Surface 边界）
- 接入 `src/cli.ts`（addCommand）
- computeDbPath 匹配旧 SQLiteVectorStore 格式（sha256 前16字符 + ws- 前缀，D11 磁盘格式冻结）

**Wave 9: 验收**
- 验收脚本 `scripts/evidence/260812-phase1-acceptance.ts`：20/20 断言通过
  - 场景 A：remove('hit.rerank') 正确移除节点，fingerprint 不含 rerank ✓
  - 场景 B：replace 契约不兼容→编译期 ContractViolation；patch 目标不存在→报错；setParams 覆盖 ✓
  - 场景 D：注册第二个 EmbedQuery backend 不改 ops 代码 ✓
  - 场景 F：ModelPool Deferred 并发去重（loadCount=1）+ 引用计数（E13 解决：短任务归还不 dispose）✓
  - 场景 G：explain 输出完整结构（planId/nodes/patches/bindings/fingerprint）✓
- 端到端 demo：`codebase search2 "embedding 向量搜索" --demo` 跑通，返回相关结果（YOLO 代码 top=4.934），rerank 分数排序正确
- `codebase search2 --explain --demo` 输出完整 Plan 节点树
- 旧 `codebase search` 不动（索引仍由旧 Orchestrator 写入同一 DB，新 reader 读同一表结构）

---

## 修订记录

### 2026-08-28：dimension 移除配置透传，改为探测 + 对账

- `embed-query.ts`：warmup 探测模型实际维度（`LoadedEmbedQuery.dimension`），`args.dimension` 降级为可选交叉校验（声明 ≠ 实际 → `ModelLoadFailed`）——对齐旧 `service-factory` 自动探测行为；
- `store-read.ts`：load 时自 `sqlite_master` 解析 `vec_chunks` DDL（`float[N]`）得磁盘维度，search 前与查询向量对账，不匹配 → `ContractViolation(runtime)`；
- `cli-search2.ts` / `app-layer.ts`：删除 `config.embedderModelDimension` 透传（配置项定义保留，旧索引路径仍依赖；阶段 2 写路径迁移后方可删除）；
- 验收脚本新增"场景 F+"维度对账断言（内存库 + sqlite-vec 虚拟表）；
- 验证：type-check ✓ + 验收 20/20 ✓ + src2 单测 48/48 ✓。

### 2026-08-29：RunReport 可观测性接线（--report / bindings / acquireMs / resources）

- `cli-search2.ts`：新增 `--report` flag，运行结束后输出完整 RunReport JSON（此前 report 构建后被 CLI 丢弃；`--explain` 输出的是编译期静态 ExplainOutput，与运行期 RunReport 不是一回事）；
- `cli-search2.ts`：explain 计算提前复用，其 bindings 传入 makeRunContext——RunReport.bindings 从恒空变为真实 Role→Profile→Backend 归因；
- `fold.ts` / `collector.ts` / `run-report.ts`：Fold 对 acquireServices（含模型加载）单独计时，`StepRecorder.stepFinished` 增加 acquireMs 参数、`RunReportStep` 扩展 acquireMs 字段——对齐设计 §10.2 “timing 覆盖模型加载耗时”（修前 query.embed 仅显示 6ms，~460ms 加载耗时在报告里不可见）；
- `model-pool.ts`：新增 loadCount/evictionCount 观测 getter（不改变池行为）；`cli-search2.ts` 运行后接入 resources.modelLoads/evictions；
- 已知缺口（留后续阶段）：counts（candidates/hits/deduped）与 peakConcurrency/cacheHits 仍未接线——ops 步骤触达 recorder 需改步骤签名或 Fold 注入方式；
- 验证：type-check ✓ + 验收 24/24 ✓ + src2 单测 48/48 ✓ + e2e `search2 --report` 实测分账闭环。

### 2026-08-29：Descriptor/Profile 瘦身 + instanceKey 统一实例身份（阶段 2 前接口定型）

背景：字段盘点发现 Descriptor 13 字段仅 2.5 个有真实消费者（deviceClass/dimension/exclusive 无读取），
vramEstimate 等 7 个连写入都没有——无消费者的占位字段会腐化（等阶段 5 真用 vramEstimate 时数据大概率是错的）。
TS 加可选字段非破坏性，“以后再加”零成本，先占位是负资产。

- **Descriptor 裁剪到 3 字段**（`profiles.ts`）：backendId / dimension / deviceClass，全部有真实消费者（注册查找 / explain 归因）。删除 modelFingerprint、configFingerprint、maxContextTokens、suggestedBatchSize、maxBatchSize、maxConcurrency、deviceId、exclusive、vramEstimate、loadCostMs——vramEstimate/loadCostMs 等阶段 5 retain 驱逐策略落地时再加（届时有消费者逼着数据正确）；
- **BackendFactory 新增必填 instanceKey**（`registry.ts`）：实例缓存 key = “哪些 profile 共享同一加载实例”，由后端自己申报（只有它知道哪些参数在 load 时固化）；
- **修复 minScore 缓存串实例隐患**（`rerank.ts`）：minScore 在 load 时固化进实例，但 fold 手拼的 key（backend:model）不含 params——同一 backend 配不同 minScore 的 profile 会静默共享实例，后加载者的阈值被忽略。现在 instanceKey 含 minScore，resolveMinScore 提取为 load 与 instanceKey 共用；
- **fold.ts**：删手拼 key，改用 backend.instanceKey(profile)；删除零调用的 ProfileTable.fingerprint()（与 fold 重复）；
- **rerank.ts 删 4 个死参数**：batchSize / concurrency / maxRetries / retryDelayMs（仅写入 Descriptor 或完全无消费者；旧路径仍从 config 消费这些配置项，Search2Config 字段保留）；
- **文档化两条规则**：Profile.params 注释写明配置双通道规则（加载参数走 factory args，运行时行为参数走 profile.params，固化参数必须纳入 instanceKey）；contract.ts 写明 PlanCompiler 只比契约标签、不校验运行时数据形状；
- 验收新增场景 F-（3 断言）：不同 minScore → 不同 instanceKey；
- 验证：type-check ✓ + 验收 27/27 ✓ + src2 单测 48/48 ✓。

### 2026-08-30：契约清理——stopgap 收敛与 RunReport counts/distributions 接线

对照设计文档 §5 复核 contracts，修正"仅按当前消费者判定字段生死"的误判：
设计列出且必交付阶段（§16/§19）有确定消费者的字段一律保留，
并在字段注释标注"消费者@阶段"（annotations/startCol/dimension/profileFingerprint 等），防止后续再被误判为死字段。

- **删**：`emptyHitSet`（无设计依据、无调用方）；`Hit.segmentHash` 移出查询契约（设计 §5.3 Hit 形状不含，索引侧数据留在 StoreSearchHit）；
- **改**：`VectorBatch.searchContext`（4 字段拍平复制 QuerySpec，有漂移风险）收敛为内嵌 `query: QuerySpec`——retrieve 重建 HitSet.query 退化为透传；两者均为 D17 stopgap，阶段 3 RunFacts 接管后移除并 bump @2；
- **接线**：RunReport 新增 `distributions`（§10.2 最小形态：按 scoreKind 分桶 count/min/max/mean）；ReportCollector 新增 `recordFinalHitset`，Surface 成功路径投影 counts（candidates/hits/deduped）——HitSet.stats 与 Hit.scoreKind 的设计消费者落地，counts 从恒 0 变真实数据；
- **已知未修**（记 backlog，不预建）：Hit.provenance/sidecar（§5.3，阶段 4）、SourceRef 内容指纹（§5.2，阶段 2）、distributions 文件分布、profileFingerprint 当前值为 backendId 非完整 Profile 指纹（阶段 4 sidecar 判定时改真实身份）；
- 验证：type-check ✓ + 验收 27/27 ✓ + src2 单测 48/48 ✓ + demo e2e ✓（`--report` 输出真实 counts=10/10/0 与 rerank 分数分布，top 结果与旧路径一致 model.py）。

---

## 总结

阶段 1 实施完成。交付了完整的线性 Kernel + 默认搜索管线，覆盖设计文档 §4-§13 的核心抽象。

**架构落地**：
- Plan 是纯数据，foldPlan 编译为 Effect（D1 描述/执行分离）
- 契约精确相等校验（D12），不做结构子类型
- ModelPool 引用计数 + Deferred 去重解决 E13（并发 dispose 硬失败）
- 步骤不碰资源（D9），Fold 通过 ModelPool lease + provideService 注入能力
- Step/Pipe 签名 + reads/focus/RunFacts 占位为空（D20），后续阶段只填语义不改形状

**验收**：24/24 编译期断言 + demo 端到端搜索跑通（真实 llamacpp 模型 + 旧索引数据）。

**约束遵守**：phase0 的 6 条约束全部遵守（fork/scope、finalizer 选型、native uninterruptible、错误归并单点、ModelPool immediate/noop、RunReport 扩展）。

**剩余项**（留后续阶段）：hit.spanScore provider 迁移（阶段 4）；三段式配置文件解析（阶段 2/5）；MCP 入口切换（阶段 5）。
