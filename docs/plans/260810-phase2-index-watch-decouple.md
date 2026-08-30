# 260810-phase2-index-watch-decouple

> 类型：Task Doc - 阶段 2  
> 日期：2026-08-10  
> 状态：待开始  
> 上游：[`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)  
> 设计：[`260801-composable-effect-kernel-design.md`](./260801-composable-effect-kernel-design.md)

---

## 主题/需求

索引与监听解耦（阶段 2），交付场景 E 验收：

- **场景 E**：仅查询不建索引

**交付物**：
- 独立 `index.build`、`index.watch`、`search.*` Plan 与 Scope
- `Pipe` 与 `Stream<FileEvent>` 契约，流式尾部融合与背压（含 kernel 对 Pipe 的支持）
- 索引侧后端迁移（EmbedIndex、Store 写路径）
- 窄服务替代宽 `IFileSystem`/`IWorkspace`
- 全局状态拆分（Store 元数据、RunReport、进度事件）
- CLI 入口 `codebase index2`（与旧 `codebase index` 并存，阶段 5 切默认）

**完成标准**：场景 E 可验证；build/watch 可独立启停；仅查询不会构造扫描器或 watcher；索引端到端能跑通；新旧 writer 可交替写同一 DB（格式冻结验证）。

---

## 继承约束（必须遵守）

### phase0 约束在阶段 2 的适用

1. **forkDaemon（约束 #1）**：watch 是跨 `runPromise` 存活的长生命周期后台 Fiber，必须 `Effect.forkDaemon`（脱离父 scope）；启停由 Surface/服务器显式持有的 Scope 控制。**禁止**普通 `Effect.fork`（父 scope 关闭即被杀），**禁止**把 fork 与 cancel 拆到不同 `runPromise`。
2. **native uninterruptible（约束 #3）**：EmbedIndex 后端每个粗粒度出口逐个包 `uninterruptible`。索引批量比查询单条大得多，中断窗口更长，漏包的 sequence 泄漏风险更高。
3. **ModelPool immediate（约束 #5）**：阶段 2 维持 `immediate`/`noop`，`retain` 仍留阶段 5。但必须遵守 P2-D1 的 lease 作用域语义，否则 immediate 会让索引每批次重新加载模型。
4. **错误归并单点（约束 #4）**：不变，只在 Surface 边界归并。

### phase1 遗留输入

- **D11 精化**：新 writer 写冻结格式（表结构不变）；旧 `sqlite-store.ts` 的**删除时机修正为阶段 5**——它被旧 Orchestrator 依赖，提前删除会破坏"旧路径整体对照"能力（见 P2-D2）；
- **`embedderModelDimension` 配置项**：新路径透传已在 phase1 删除；配置项定义的删除条件自阶段 2 起具备（写路径迁移完成），但旧 service-factory 仍读取它，实际清理随阶段 5 壳层删除一并执行；
- **SourceRef 内容指纹（设计 §5.2）**：阶段 2 落地——FileEvent 契约携带内容指纹，watch 增量判断依赖它；
- **反模式提示**：phase1 的 `VectorBatch.query` / `HitSet.query` 是 D17 stopgap（阶段 3 RunFacts 接管）。索引侧 Stream 契约**不要**模仿这种内嵌上游上下文的做法，流内只传 Chunk 自身字段。

---

## 代码背景

### 现有实现（迁移源）

| 文件 | 迁移内容 | 去向 |
|---|---|---|
| `src/code-index/orchestrator.ts` | 全量/增量索引分支 | `index.build` / `index.watch` 独立 Plan |
| `src/code-index/processors/scanner.ts` | DirectoryScanner 文件发现（含 batchSegmentThreshold） | `enumerate` 步骤 → `Stream<FileEvent>` |
| `src/code-index/processors/file-watcher.ts` | 监听（debounce 500ms、事件累积、并发 10） | `watch` 步骤 → `Stream<FileEvent>` |
| `src/code-index/processors/parser.ts` | CodeParser（tree-sitter 40+ 语言 + markdown，含 chunk 切分） | `parse`/`chunk` 步骤 |
| `src/code-index/processors/batch-processor.ts` | 批处理限流与背压 | Stream buffer + 并发策略（设计 §14.1） |
| `src/code-index/vector-store/sqlite-store.ts` | 写路径（upsertPoints/delete*/clearCollection） | 新 Store 写后端（文件本身留阶段 5 删，见 P2-D2） |
| `src/code-index/state-manager.ts` | 全局错误状态 | Store 元数据 + RunReport + 进度事件 |
| `src/abstractions/workspace.ts` | 宽接口（multi-root、findFiles、IgnoreService getter） | WorkspaceContext（最小化）+ 独立 IgnoreService |

### 新建/重构模块

```
src2/
├── contracts/
│   ├── fileevent.ts      # FileEvent（SourceRef、added/changed/removed、内容指纹）
│   └── chunk.ts          # Chunk（Span、结构层级、语言、切分来源、惰性文本引用）
├── kernel/               # 扩展：Stream 契约种类、Builder/Fold 的 Pipe 支持（非新目录）
├── ops/
│   ├── corpus/           # enumerate / watch 步骤（输出 Stream<FileEvent>）
│   └── index/            # parse / chunk / embed / store / prune（共享尾部）
├── plans/
│   ├── index-build.ts
│   └── index-watch.ts
├── capability/backends/
│   ├── embed-index.ts    # EmbedIndex（大 batch、文档模板、late chunking）
│   └── store-write.ts    # Store 写路径（写冻结格式）
├── platform/node/
│   ├── watch.ts          # scoped 事件流
│   └── ignore.ts         # 独立 IgnoreService
├── workspace/
│   └── context.ts        # WorkspaceContext（最小化）
└── surfaces/
    └── cli-index2.ts     # codebase index2（并存子命令，阶段 5 切默认）
```

---

## 运行观测

_待补充：记录索引吞吐、监听响应延迟、模型加载次数（验证 P2-D1：整个 run 仅加载一次）_

---

## 归因分析

_待补充：映射设计文档 §1.2、§1.6 问题_

---

## 关键决策

### CR-S13: 构建/监听/查询独立启停（设计 §12.4）

三种活动不互为隐式副作用。启动 `search.*` 不得隐式启动 build 或 watch。

### D16: 窄端口取代平台镜像层（设计 §2.7、§14.1）

删除虚假的多平台抽象，只在真正发生 Node 副作用处建立窄服务。

### D18: `Stream<T>` 是一等契约（设计 §4.3.1、§5.2）

索引与监听是流式领域，`Pipe` 与 `Step` 并列，单值签名无法表达背压。`Stream<A>` 与 `A` 编译期不兼容，必须经显式 `collect` / `fromIterable` 转换节点。

### P2-D1: Pipe 步骤的 lease 作用域 = 流消费全程（阶段 2 局部决策）

**背景（phase1 实测暴露的风险）**：`immediate` 策略下 lease 归还即驱逐模型。搜索路径单次运行 modelLoads=2/evictions=2 无害（~1.8s 冷启动）。但索引路径 embed pipe 要消费整个文件流——**如果 lease 作用域下沉到元素/批次级，每个批次都会触发"归还 → 驱逐 → 重新加载"（每次 ~500ms），索引吞吐直接崩溃**。

规则：

- Fold 对 pipe 步骤同样 per-step scoped，但 pipe 步骤的 Effect 语义是**消费整个流**，因此其 lease 覆盖整个 run 期间，run/scope 结束才释放——`immediate` 下的正确语义是"每次索引运行加载一次模型，运行结束释放"；
- **禁止**把 acquire/release 下沉到元素或批次回调内部；
- 批大小、背压容量与并发在 pipe 节点 `params` 中声明，受 Run 级上限约束（设计 §4.3.1），不经由 lease 粒度调节。

### P2-D2: 新 writer 写冻结格式，旧 writer 保留到阶段 5（阶段 2 局部决策，精化 phase1 D11）

- 新 Store 写后端**直接搬迁** `upsertPoints`/`delete*`/`clearCollection` 为最终形态（延续 D11 模式：不 wrap 旧 `IVectorStore`）；
- 表结构冻结不变：新旧 writer 可交替写同一 DB，互不破坏（验收必须覆盖交替场景）；
- **旧 `sqlite-store.ts` 删除时机 = 阶段 5**：它被旧 Orchestrator 引用，而旧路径整体保留作对照到阶段 5。提前删除会使旧路径编译失败、丧失对照能力。phase1 D11 中"旧 sqlite-store.ts 删除是阶段 2 的内容"一句按此精化；
- 对照策略切换：阶段 1 是"旧 writer 写 → 新 reader 读"；阶段 2 起新路径端到端自洽（新 writer → 新 reader），旧路径整体作为行为对照。

---

## 实施计划

按依赖关系分 8 个 Wave，自底向上，每 Wave 完成后跑 type-check + src2 单测再进入下一个。

### Wave 1: 契约扩展 `contracts/`
- [ ] `fileevent.ts`：FileEvent（SourceRef、added/changed/removed、内容指纹——phase1 backlog 落地）
- [ ] `chunk.ts`：Chunk（Span、结构层级、语言、切分来源、惰性文本引用）
- [ ] Stream 契约种类注册（如 `fileevent.stream@1` / `chunk.stream@1`）：`Stream<T>` 与 `T` 编译期不兼容
- [ ] 显式转换节点：`collect` / `fromIterable`（设计 §5.2）

### Wave 2: Kernel 扩展——Pipe 支持
- [ ] Builder 支持 Pipe 步骤（类型累积处理 Stream 种类，接错 tsc 报错）
- [ ] Fold 融合执行：相邻 Pipe 融合不在中间物化；单值 ↔ Stream 经显式转换节点
- [ ] lease 作用域落实 P2-D1（禁止批次级 acquire，验收断言整 run loadCount==1）
- [ ] 流式 RunReport：只做聚合计数，逐元素 provenance/artifact 采样（设计 §4.3.1，不逐条累积）

### Wave 3: 索引侧后端 `capability/backends/`
- [ ] EmbedIndex 后端：大 batch、文档输入模板、late chunking（迁移现有 IEmbedder 索引侧配置；native 出口逐个包 uninterruptible，约束 #3）
- [ ] Store 写路径后端：搬迁写 SQL 为最终形态，写冻结格式（P2-D2）
- [ ] markComplete：Store 元数据写入（完整性、模型指纹、维度、上次完成时间，设计 §12.4）

### Wave 4: Ops——corpus 与共享尾部
- [ ] `corpus/enumerate`：DirectoryScanner 迁移 → `Stream<FileEvent>`
- [ ] `corpus/watch`：FileWatcher 迁移 → `Stream<FileEvent>`（保留 debounce/事件累积语义；forkDaemon，约束 #1）
- [ ] 共享尾部 `index/parse|chunk|embed|store`：CodeParser 迁移（含切分逻辑），embed 走 EmbedIndex 角色
- [ ] `store/prune`：removed 事件 → delete 分支（设计 §12.4 watch 尾部是 `store/prune`）
- [ ] 背压与并发：BatchProcessor 限流语义 → Stream buffer + 并发策略（设计 §14.1）

### Wave 5: 平台窄服务 `platform/node/`、`workspace/`
- [ ] `watch.ts`：scoped 事件流（Scope 关闭即停，不挂全局依赖袋）
- [ ] `ignore.ts`：独立 IgnoreService
- [ ] `workspace/context.ts`：WorkspaceContext 最小化（根目录、工作区标识、路径规范；不含 findFiles/multi-root）
- [ ] 断言新路径零 import `IFileSystem`/`IWorkspace`（lint 或测试守护）

### Wave 6: Plan + Surface
- [ ] `index.build`：enumerate → parse → chunk → embed → store → markComplete
- [ ] `index.watch`：watch → parse → chunk → embed → store/prune
- [ ] `search.*` 不隐式启动 build/watch（场景 E 断言：仅查询零实例化 scanner/watcher）
- [ ] `surfaces/cli-index2.ts`：`codebase index2`（含 `--watch`；并存子命令，阶段 5 切默认）+ 接入 `src/cli.ts`

### Wave 7: 状态拆分
- [ ] Store 元数据独立（StateManager 的完整性/指纹职责归 Store）
- [ ] RunReport 覆盖索引运行（成功/降级/失败/取消四态）
- [ ] 进度事件独立（CLI/MCP 订阅，不承担全局正确性状态，设计 §12.4）

### Wave 8: 验收
- [ ] 场景 E：仅查询不构造扫描器或 watcher
- [ ] build/watch 可独立启停（显式 Scope，start/stop 幂等）
- [ ] 索引端到端：`codebase index2` 全量索引 → `codebase search2` 查询结果正确
- [ ] 新旧 writer 交替写同一 DB 兼容（旧 index → 新 search2 读；新 index2 → 旧 search 读）
- [ ] P2-D1 断言：整 run 模型加载次数 == 1（不是每批次一次）
- [ ] 背压行为：慢消费者场景 buffer 容量生效，不无限堆积
- [ ] 流式报告采样正确（聚合计数 + 采样 provenance）

### 清理项记录（本阶段不执行）

- `embedderModelDimension` 配置项定义：删除条件已具备（写路径迁移完成），旧路径仍读取，随阶段 5 清理；
- `sqlite-store.ts` 及旧 Orchestrator 写路径职责：随阶段 5 壳层删除（P2-D2）。

---

## 实施记录

_待补充_

---

## 修订记录

### 2026-08-30：阶段 2 启动前评审补强

对照设计文档、主 tracker 与 phase1 退出状态评审本文档，补充：

- **P2-D1**（lease 作用域 = 流消费全程）：phase1 实测 immediate 策略下 per-step 驱逐对搜索无害，但索引批量场景若 lease 下沉到批次级会导致每批次重新加载模型——补为关键决策与验收断言；
- **P2-D2**（旧 writer 保留到阶段 5）：精化 phase1 D11 的"sqlite-store.ts 删除是阶段 2 内容"——该文件被旧 Orchestrator 依赖，提前删除破坏对照能力，删除时机修正为阶段 5；
- **kernel 扩展细化为 Wave 1-2**：Stream 契约种类、Builder/Fold 的 Pipe 支持、显式转换节点是全部索引工作的前置，原"落实 Pipe 签名"单条 checkbox 低估工作量；
- **补 CLI Surface**（`codebase index2` 并存子命令）："索引端到端跑通 + build/watch 独立启停"需要可执行入口；
- **补迁移源清单**：scanner/file-watcher/parser/batch-processor/sqlite-store 均为主要迁移对象，原"代码背景"仅列 3 个文件；
- **补共享尾部完整性**：prune（removed 删除分支）与 markComplete，对齐设计 §12.4；
- **补继承约束章节**：phase0 约束 #1（forkDaemon 对 watch）/#3（native uninterruptible 对 EmbedIndex）/#5（immediate + P2-D1）在阶段 2 的适用，及 phase1 遗留输入清单；
- 原关键决策 "D13" 编号与设计决策表错位（设计 D13 是配置优先级），改为直接引用 CR-S13。

---

## 总结

_阶段 2 完成后补充_
