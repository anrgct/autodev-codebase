# 可组合代码分析内核：分阶段实施与验收

> 类型：任务与验收（Task / Acceptance）
> 日期：2026-08-10
> 上游设计：[`260801-composable-effect-kernel-design.md`](./260801-composable-effect-kernel-design.md)
> 适用范围：search、index、watch、outline、call、highlight、MCP 与评测入口

---

## 0. 文档定位

本文承载内核重构的**执行顺序**与**验收口径**，从设计文档的原 §16、§17 抽出后单独维护。设计文档只描述目标架构与语义，本文只描述"分几步落地、每步做完算什么、最终怎么验收"。

分工与冲突裁定：

- 架构、契约、执行与资源语义以设计文档为准；
- 阶段边界、完成标准与验收场景以本文为准；
- 阶段划分只决定交付顺序，不改变最终架构与验收范围；
- 每阶段必须能独立运行与回归。**不要求与重构前做性能对比**，端到端能跑通并返回正确结果即可；性能数据如有记录仅供参考，不作为阶段门槛。

---

## 1. 阶段总览

| 阶段 | 主题 | 交付重心 | 覆盖场景 |
|---|---|---|---|
| 0 | 基线与技术探针 | 验证 Effect 可行性与单一 Surface 边界 | — |
| 1 | 线性 Kernel 与默认搜索 | Step/Sequence/Compiler/Fold + 查询侧能力 | A、B、D、F、G |
| 2 | 索引与监听解耦 | 独立 build/watch/search Plan + 流式尾部 | E |
| 3 | Region | Loop/FanOut/SubPlan + RunFacts/focus | C |
| 4 | 统一代码分析领域 | outline/call/独立 highlight + 跨领域组合 | H、I、J |
| 5 | 切换与清理 | 默认入口切换、删除旧壳层、可选 retain | 全量回归 |

场景字母定义见 §3 验收矩阵。

**任务文档拆分方案（5+1）**：

本重构按阶段垂直切分为 5 个主线 task doc，外加 1 个横切补充文档：

| 文档 | 范围 | 验收场景 | 状态 |
|---|---|---|---|
| [`260810-phase0-baseline-probe.md`](./260810-phase0-baseline-probe.md) | 阶段 0：基线与技术探针 | — | ✅ 已完成 |
| [`260810-phase1-linear-kernel.md`](./260810-phase1-linear-kernel.md) | 阶段 1：线性 Kernel + 默认搜索 | A、B、D、F、G | ✅ 已完成 |
| [`260810-phase2-index-watch-decouple.md`](./260810-phase2-index-watch-decouple.md) | 阶段 2：索引监听解耦 | E | ✅ 已完成 |
| [`260904-phase3-region.md`](./260904-phase3-region.md) | 阶段 3：Region（Loop/FanOut/SubPlan） | C | ✅ 已完成 |
| [`YYMMDD-phase4-unified-code-analysis.md`](./YYMMDD-phase4-unified-code-analysis.md) | 阶段 4+5：统一代码分析 + 切换清理 | H、I、J | 待开始 |
| [`YYMMDD-contract-schema-registry.md`](./YYMMDD-contract-schema-registry.md) | 补充：契约注册表（按需） | — | 按需 |

阶段 5"切换与清理"并入阶段 4 文档作为收尾章节，不单独成 doc。

后端能力的迁移分布在多个阶段，避免"所有后端"这类含糊表述，逐类落地。下表是后端迁移的**唯一进度记录**（原计划的独立 backend-migration-tracker 文档已取消，不单独成 doc）：

| 后端能力 | 迁移阶段 | 说明 | 状态 |
|---|---|---|---|
| Store 读路径 | 1 | 默认搜索 `retrieve.hybrid` 需要 | ✅ 已迁移（`src2/capability/backends/store-read.ts`） |
| EmbedQuery | 1 | 查询侧编码 | ✅ 已迁移（`src2/capability/backends/embed-query.ts`） |
| Rerank | 1 | `hit.rerank` 步骤需要 | ✅ 已迁移（`src2/capability/backends/rerank.ts`） |
| Store 写路径 | 2 | `index.build` / `index.watch` 落库 | ✅ 已迁移（`src2/capability/backends/store-write.ts`，冻结格式与旧 writer 双向交替写兼容） |
| EmbedIndex | 2 | 索引侧编码，含 late chunking | ✅ 已迁移（`src2/capability/backends/embed-index.ts`；批语义=文件，见 phase2 P2-D3） |
| Generate | 3 | 两跳 `summarize` / `rewrite`，阶段 4 摘要复用 | ✅ 已迁移（`src2/capability/backends/generate.ts`；llamacpp native uninterruptible + openai-compatible/ollama remote tryPromise，P3-D6） |
| CodeParse | 4 | outline / call 解析 | 待开始 |

---

## 2. 分阶段任务

### 阶段 0：基线与技术探针

- 固化 §15.3 的观测口径（作为参考数据，非验收门槛）；
- 验证 Effect 版本、CLI 启动开销、source map 与打包体积；
- 用一个远程能力和一个 native 能力验证 Layer、Scope、取消与测试体验；
- 定义 Contract、错误与 RunReport 的第一版 Schema。

退出条件：探针不能证明单一 Surface 边界与资源释放可靠时，不进入全量迁移。

### 阶段 1：线性 Kernel 与默认搜索

- 实现 Step、Sequence、Builder、Registry、PlanCompiler 与 Fold；
- 固化 `Step` / `Pipe` 签名以及 `reads`、`focus` 占位字段（本阶段空实现，编译器校验为空；后续阶段只填语义，不再改这三处形状）；
- 建立 `platform/node` 与 Surface 组合根，新代码不得依赖 `IPlatformDependencies`；
- 实现最小 patch：`remove/replace/insertAfter/setParams`；
- 实现 Capability、Profile、BackendRegistry 与 ModelPool `noop/immediate`；
- 迁移**查询侧**能力：EmbedQuery、Store 读路径、Rerank 后端；
- 迁移默认 `search.default` Plan，含 `hit.rerank` 与 `hit.spanScore`（search 管线内的 span 打分步骤，**不是**独立 highlight Plan。实际落地：`hit.spanScore` 为骨架、默认不绑定，provider 迁移移至阶段 4，见 §3 场景 H 说明）；
- 产出 RunReport 与 `--explain`；
- 保留旧路径作对照（索引仍由旧 Orchestrator 构建，阶段 1 搜索读取其产出的索引），不要求兼容旧公共 API。

完成标准：场景 A、B、D、F、G 可验证，默认搜索端到端能跑通并返回正确结果。

### 阶段 2：索引与监听解耦

- 将 build、watch、search 拆成独立 Plan 与 Scope；
- 迁移文件、workspace、ignore 和 watch 使用点到窄服务，删除新路径对宽 `IFileSystem/IWorkspace` 的依赖；
- 用 `Pipe` 与 `Stream<FileEvent>` 契约迁移 enumerate/watch 后的共享处理尾部，落实融合、背压与流式报告采样语义；
- 迁移**索引侧**能力：EmbedIndex、Store 写路径；
- 将全局状态拆为 Store 元数据、RunReport 和进度事件。

完成标准：场景 E 可验证；build/watch 可独立启停；仅查询不会构造扫描器或 watcher；索引端到端能跑通。

### 阶段 3：Region

- 实现 LoopRegion、FanOutRegion、SubPlanRegion；
- 落实 `focus` 的 adapter 生成与契约校验，使循环体复用与 `search.default` 相同的步骤实现；
- 落实 RunFacts 的发布、读取与编译期可达性校验；
- 迁移 Generate 后端（两跳 `summarize` / `rewrite` 需要）；
- 实现 `setPolicy`，允许通过配置覆盖 Region 并发、循环次数、终止阈值和预算；
- 实现 Region 预算、取消、报告路径和 artifact；
- 实现 `search.two-hop` 与 `search.multi-query`；
- 增加 SubPlan 递归检测和嵌套深度限制。

完成标准：场景 C 可验证；两跳与并发查询变体均能通过配置运行，终止原因和每轮结果可追溯（多变体检索为交付项，无独立场景字母）。

### 阶段 4：统一代码分析领域

- 将 outline、call 和**独立 highlight**（`highlight.default`，对应无需索引的 `codebase highlight` 管线）迁移为 Plan；
- 迁移 CodeParse 后端；
- 统一使用 Span、CodeParse、Generate、ModelPool 和 RunReport；
- 实现至少一个 call → slice → search 的跨领域组合计划；
- 迁移评测脚本为"应用 patch → 运行 → 读取 RunReport"。

完成标准：场景 H、I、J 可验证，所有既有 CLI 能力和后端均可由新架构表达。

### 阶段 5：切换与清理

- 切换 CLI、MCP 和 Library 默认入口；
- 删除旧 Manager、ServiceFactory、SearchService 和 Orchestrator 中已被替代的职责；
- 删除 `src/abstractions`、`src/adapters/nodejs`、`createNodeDependencies` 及只验证这些壳层的测试；
- 提供配置迁移命令和破坏性变更说明；
- 可选：实现并按需启用 `retain` 驱逐策略（§8.3）。此项非必需，缺省保持 `immediate`；如实现，用 FakeDevice 覆盖驱逐决策；
- 全量运行单元、E2E 和资源泄漏测试。

完成标准：阶段 0 至 5 全部完成才算完成本次重构。Region 与跨领域组合不是可选增强项。

---

## 3. 验收矩阵

每个场景都有自动化验收，判定口径为"端到端能跑通并返回正确结果"，不含性能对比。

| 场景 | 描述 | 设计落点 | 最迟阶段 |
|---|---|---|---|
| A | 关闭重排 | `remove('rerank')` + HitSet 同型主干 | 1 |
| B | 替换查询预处理 | `replace('query.template', ...)` + Contract 校验 | 1 |
| C | 两跳检索 | LoopRegion + 独立 TerminationRule + artifacts | 3 |
| D | 新增嵌入后端 | BackendRegistry + Profile + conformance suite | 1 |
| E | 仅查询不建索引 | 独立 Plan 和惰性 Layer | 2 |
| F | GPU 自动切换 | Step lease + ModelPool eviction（`immediate` 即可） | 1 |
| G | 导出运行报告 | ReportCollector + RunReport + artifacts | 1 |
| H | 高亮在搜索管线与独立命令中复用 | `hit.spanScore` 步骤 + `highlight.default` Plan 共享同一实现（CR-S12） | 4 |
| I | 大纲/调用共享底层 | Span + CodeParse/Generate Role + 同一 Kernel | 4 |
| J | 跨领域串联 | SubPlanRegion + Span 契约 | 4 |

场景 H 说明：搜索管线内的结果高亮步骤在阶段 1 落地为骨架（`hit.spanScore` 默认不绑定），其 provider 迁移与独立 `highlight.default` 命令封装均在阶段 4 落地；两者复用同一实现这一点须待阶段 4 两侧齐备后才能整体验收，故最迟阶段记为 4。

多变体并发检索（FanOutRegion）在阶段 3 交付并可通过配置运行，但 spec 未把它列为独立验收场景，故不占场景字母，仅作为阶段 3 的交付项与 CR-S08 覆盖。

需求能力覆盖：

| 能力组 | 设计落点 |
|---|---|
| 步骤组合与外部修改 | Step、Sequence、Builder、Patch、PlanCompiler |
| 查询变换、循环、分支与终止 | LoopRegion、FanOutRegion、TerminationRule、Budget |
| rerank/highlight 独立与共享 | HitSet 同型主干、Role、Profile、ModelPool |
| 索引生命周期解耦 | 独立 build/watch/search Plan 与 Scope |
| 跨领域机制 | Span 契约、统一 Plan、SubPlanRegion |
| 后端注册 | Capability、Role、Profile、BackendRegistry、Descriptor |
| 统一资源调度 | StepRunner、Lease、ModelPool、EvictionPolicy |
| 可观测性 | Effect telemetry、ReportCollector、RunReport、Artifact |
| 可测试性 | Fake Layer、FakeDevice、TestClock、契约测试 |

---

## 4. 完成定义

满足以下条件后，重构才算实施完成：

1. 所有已有 CLI 能力和后端均可通过新 Plan、Role 和 Backend 表达；
2. search、index、watch、outline、call、highlight 不再各自管理模型和报告生命周期；
3. 场景 A–J 均有自动化验收；
4. 配置 patch 能在运行副作用前给出精确契约诊断；
5. 业务步骤中不存在模型 `new`、`dispose()` 或厂商判断；
6. build、watch、search 可独立启动和停止；
7. 成功、降级、失败和取消均产生符合 Schema 的 RunReport；
8. 默认搜索、索引、outline、call、highlight 端到端能跑通并返回正确结果；
9. MCP 并发请求不存在配置串扰、Fiber 遗留或资源泄漏；
10. 旧聚合式 Manager、Factory、SearchService 和 Orchestrator 的被替代职责已删除；
11. `src/abstractions`、`src/adapters/nodejs` 和 `createNodeDependencies` 已删除，测试通过 Fake Layer 覆盖必要副作用。
