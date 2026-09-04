# 260904-phase3-region

> 类型：Task Doc - 阶段 3  
> 日期：2026-09-04  
> 状态：待实施（文档就绪）  
> 上游：[`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)  
> 设计：[`260801-composable-effect-kernel-design.md`](./260801-composable-effect-kernel-design.md)  
> 前序：[phase1](./260810-phase1-linear-kernel.md) · [phase2](./260810-phase2-index-watch-decouple.md)

---

## 主题/需求

Region：Loop / FanOut / SubPlan（阶段 3），交付场景 C 验收 + 多变体检索交付项：

- **场景 C**：两跳检索——通过配置（非写脚本）触发：检索 → 基于首跳结果改写查询 → 再次检索 → 合并，运行结束后能获取每跳的中间结果
- **多变体并发检索**（FanOutRegion，CR-S08；不占场景字母，主 tracker 明确为交付项）
- **SubPlanRegion 机制交付**（跨领域组合唯一机制，设计 §4.7/D14；完整场景 J 验收在阶段 4）

**交付物**（主 tracker 阶段 3 全清单）：

- LoopRegion、FanOutRegion、SubPlanRegion 与 RegionNode（PlanNode union 扩展）
- `focus` 的 adapter 生成与契约校验（D19：循环体复用与 `search.default` 相同的步骤实现，CR-S12）
- RunFacts 发布、读取与编译期可达性校验（`reads` 从恒空到真实语义；D17 stopgap 清偿）
- Generate 后端迁移（两跳 `summarize` / `rewrite` 需要）
- `setPolicy` patch（覆盖 Region 并发、循环次数、终止阈值和预算）
- Region 预算、取消、报告路径和 artifact（`regionId.iteration.stepId` 稳定命名）
- `search.two-hop` 与 `search.multi-query` Plan
- SubPlan 递归检测 + Region 嵌套深度限制（默认 4）

**完成标准**：场景 C 可验证；两跳与并发查询变体均能通过配置运行，终止原因和每轮结果可追溯。端到端能跑通并返回正确结果（不做性能对比）。

---

## 继承约束（必须遵守）

### phase0 约束在阶段 3 的适用

1. **fork/scope 语义（约束 #1）**：FanOut 并发分支是"同一请求内管理子 fiber"——普通 fork + 父 Fiber 监督，fork 与收敛在同一 scope/gen 内；父 Region 结束不得遗留子 Fiber（设计 §4.4）。**禁止**用 `forkDaemon`（那是 watch 类跨请求长生命周期专用）。取消父 Region 必须取消全部分支并归还 lease。
2. **native uninterruptible（约束 #3）**：Generate 后端（llamacpp native LLM completion）每个粗粒度出口逐个包 `uninterruptible`。LLM 生成的中断窗口比 embed 更长，漏包泄漏风险更高。
3. **ModelPool immediate（约束 #5）**：维持 `immediate`/`noop`。Loop 迭代间的 lease 语义见 P3-D1——**不做** Region 级 lease 提升，重载问题留阶段 5 `retain`。
4. **错误归并单点（约束 #4）**：Region 执行器处理的是领域错误分类（`BudgetExhausted`、failureMode 决策，§9.1 已有分类）；Effect 自有错误的归并仍只在 Surface 边界。

### phase1 / phase2 遗留输入

- **D17 stopgap**：`VectorBatch` 内嵌 `query`、`HitSet.query` 是 stopgap（phase1 修订记录明确"阶段 3 RunFacts 接管后移除并 bump @2"）——本阶段清偿，见 P3-D5；
- **BudgetLedger 缺 `iterations` 维度**：设计 §9.4 要求 Loop 迭代次数进预算账本，本阶段补；
- **RunReport `resources.peakConcurrency` / `cacheHits` 未接线**（phase1 已知缺口）：FanOut 并发观测正好接线 peakConcurrency；
- **Descriptor 已裁剪至 3 字段**（无 `maxConcurrency`）：FanOut 并发下实例级互斥需在 ModelPool 层补，见 P3-D7；
- **P2-D1 的类比警示**：phase2 证明"重复执行的段"若 lease 下沉到重复单元会导致每单元重载模型。Loop 与流段形似但决策相反（见 P3-D1 论证），实施时须在报告中观测 modelLoads 验证语义符合预期；
- **`hit.spanScore` provider 迁移在阶段 4**，本阶段不动其骨架状态。

---

## 代码背景

### 现有实现（扩展点）

| 文件 | 现状 | 阶段 3 动作 |
|---|---|---|
| `src2/kernel/step/node.ts` | `PlanNode = StepNode`；`reads` 恒空 | PlanNode 扩展为 StepNode ∪ RegionNode；`reads` 启用；StepDeclaration 增加 `publishes` 声明 |
| `src2/contracts/runfacts.ts` | 空占位（`EMPTY_FACTS`） | 真实实现：作用域链 + 发布/读取（P3-D3） |
| `src2/kernel/plan/{sequence,builder}.ts` | `.step()` / `.pipe()`，nodes 平铺 | + Region 节点构造与类型累积 |
| `src2/kernel/compiler/compiler.ts` | 线性契约校验、reads 空校验 | + Region 校验：单入单出、嵌套深度、SubPlan 递归检测、focus 契约、reads 可达性 |
| `src2/kernel/compiler/fold.ts` | 单值段 + 流段（`runStep` / `runStreamPhase`） | + `runRegion`（Loop / FanOut / SubPlan 执行器，递归复用 runStep） |
| `src2/kernel/patch/schema.ts` | remove / replace / insertAfter / setParams | + `setPolicy` |
| `src2/kernel/runtime/run-context.ts` | BudgetLedger（calls/tokens/cost/loads） | + `iterations` 维度；原子化消费对并发分支成立 |
| `src2/kernel/report/*` | steps 扁平 nodeId、artifacts 基础结构 | + Region 路径化 nodeId（`multi-hop[2]/body/rewrite`）、轮次 artifact、终止决策入 control |
| `src2/capability/roles.ts` | `Roles.Generate` 已定义，无 service/backends | + GenerateService tag；`requiresModelPool` 已覆盖 |
| `src2/capability/pool/model-pool.ts` | 引用计数 + Deferred 去重，无调用互斥 | + 实例级 Semaphore（P3-D7） |

### 迁移源（旧路径）

| 文件 | 迁移内容 | 去向 |
|---|---|---|
| `src/code-index/summarizers/llamacpp.ts` | native LLM 摘要（completion 出口，被 outline 摘要用） | `capability/backends/generate.ts` native 分支 |
| `src/code-index/summarizers/{ollama,openai-compatible}.ts` | remote LLM 摘要 | generate.ts remote 分支（`tryPromise`） |
| `scripts/hotpotqa-eval.ts`（`evaluateQueryTwoHop`） | 两跳检索逻辑：首跳 → top-N passages 截断拼接 → 二跳 → RRF 融合 | `summarize`/`rewrite` 步骤语义参考 + `hit.mergeRrf` 步骤 |
| `scripts/evidence/260618-debug-two-hop-search.ts` | 两跳过程可视化调试 | 验收脚本参考 |

注意：旧产品路径无 LLM 两跳（仅评测脚本有拼接式两跳）。设计 §12.2 的 body 是 `retrieve → summarize → rewrite → mergeState`（Generate 驱动）；拼接式扩展作为无 LLM 环境的参考语义，不作为交付形态。

### 新建/重构模块

```
src2/
├── kernel/
│   ├── plan/region.ts          # LoopRegion / FanOutRegion / SubPlanRegion 数据结构（纯数据）
│   ├── compiler/region.ts      # Region 编译校验（单入单出/深度/递归/focus adapter 生成）
│   └── compiler/focus.ts       # focus 投影 lens 与契约校验（D19）
├── capability/
│   ├── services.ts             # + GenerateService（Context.Tag）
│   └── backends/generate.ts    # Generate 后端（llamacpp native + openai-compatible/ollama remote）
├── contracts/
│   └── two-hop.ts              # TwoHopState（Loop State 契约）、SummaryContext 等领域契约
├── ops/
│   ├── generate/               # generate.summarize / query.rewrite / query.expand
│   └── hit/                    # + hit.mergeRrf（FanOut reduce）
├── plans/
│   ├── search-two-hop.ts       # search.two-hop（LoopRegion multi-hop）
│   └── search-multi-query.ts   # search.multi-query（FanOutRegion variants）
└── surfaces/cli-search2.ts     # + --plan 模板选择 + policy 覆盖入口
```

---

## 运行观测

_待实施后记录。观测模板：two-hop 每轮终止决策/耗时/artifact；multi-query 并发数与 RRF 合并；modelLoads（验证 P3-D1：two-hop 下 embed 重载次数 ≈ 迭代数，报告可见）；peakConcurrency 接线。_

---

## 归因分析

| spec 痛点 / 能力需求 | 阶段 3 解决点 |
|---|---|
| spec §1.1 + CR-S06/S07（查询变换后再检索、基于结果改写并继续检索） | LoopRegion（State→State body + focus 复用步骤实现） |
| CR-S07（循环次数、停止条件可配置） | TerminationRule 独立数据 + `maxIterations` 硬上限 + `setPolicy` 覆盖 |
| CR-S08（多变体并发、并发数可控） | FanOutRegion（expand/branch/reduce + 有界并发，三源最小值约束） |
| CR-S09（终止条件独立、终止原因可追溯） | 终止决策四元组（规则/观测值/迭代次数/剩余预算）入 RunReport control |
| CR-S11（多步骤共享同一模型能力） | Loop/FanOut 分支经 ModelPool 引用计数共享同一加载实例 |
| CR-S16/CR-S17（跨领域机制） | SubPlanRegion 机制本阶段交付（call→search 组合验收在阶段 4 场景 J） |
| spec §1.5 / 验收 C（每跳中间结果可获取） | 每轮 artifact `regionId.iteration.stepId` 稳定命名 + RunReport artifacts |
| phase1 stopgap 债（VectorBatch/HitSet 内嵌 query） | RunFacts 接管，契约 bump @2（P3-D5，D17 清偿） |

---

## 关键决策

### P3-D1: Loop body 步骤 lease 保持 per-step，不提升到 Region 作用域

**背景**：P2-D1 已证明流段必须 lease 全程持有（否则每批重载）。Loop body 与流段形似（重复执行的段），似乎应同理提升。

**决策：不提升**。理由：

- 若在 Region 入口统一持有 body 全部角色的 lease，`immediate` 下意味着 EmbedQuery + Generate 两模型在 Region 期间**同时驻留**——违反场景 F 的资源切换语义（互斥资源正是 spec §1.4 痛点，llamacpp 双模型可能 OOM）；
- 流段的"全程"是**单次消费语义**的自然延伸（一个流一次消费）；Loop 的多轮是**多次独立求值**，per-step 语义自洽；
- 代价：每轮迭代模型驱逐重载（two-hop ≈ 每轮一次 embed + 一次 generate 加载，每次 ~500ms）。这是 `immediate` 策略的已知代价，RunReport `resources.modelLoads` 可见；
- 根治在阶段 5 `retain` 策略：归还后不驱逐，跨轮复用天然成立——本阶段不为它提前引入复杂度。

验收不设 modelLoads 门槛（记录观测即可）。

### P3-D2: focus adapter 编译期生成（lens + 契约精确相等），单路径 FocusBinding 以 two-hop body 为试金石

- FocusBinding `{node, read, write}`：编译器生成 get/set lens，把 State 投影为节点声明的输入契约、输出写回指定字段；两端契约校验沿用 D12 **精确相等**；
- 字段路径不存在、契约不兼容、写入路径冲突（多节点写同一路径）→ 编译期错误（设计 §4.5）；
- **开放点（预判可行，Wave 2 试金石确认）**：设计是单 read/write 路径。预判方案：`summarize` 输出 `SummaryContext{originalQuery, summaryText}`（复合契约内嵌原查询），使 `rewrite` 单读 `$.summary` 即够——每节点保持单读单写。以 search.two-hop body 能否无妥协表达为判定标准；被推翻再扩展为映射表；
- body 尾节点输出必须回写完整 State（`mergeState` 的 write 路径为 State 根）。

### P3-D3: RunFacts 用作用域链实现 Region 失效；SubPlan 独立命名空间

- 实现为 immutable 层叠表：Region 开启时 push 新层、结束 pop，读取沿链向上——"Region 内发布的事实在 Region 结束后失效"（§5.5）由结构保证而非删除操作；
- 发布：StepDeclaration 声明 `publishes`（fact 键 + 从输出的投影路径），Fold 在步骤成功后统一写入；同键重复发布 → 编译期错误；
- 读取：步骤经 `reads` 声明，PlanCompiler 校验每个 reads 键在该节点之前必被发布（patch 删除唯一发布者 → 编译期报错而非运行期 undefined）；
- SubPlan：子计划 facts 初始化 = 父计划显式传入的键集合（SubPlanRegion 声明 imports），子内发布对父不可见；父子共享 RunContext、预算账本、ModelPool、根 trace，报告路径与 artifact 命名空间独立（§4.7）；
- **Region body/branch 内禁止 publishes**（启动前评审补，设计 §5.5 未覆盖的语义空白）：Loop 多轮重复发布同键、FanOut 并发分支竞态发布同键都与"同键重复发布是编译期错误"冲突——规则：body/branch 内步骤只允许 reads 进入 Region 前已发布的事实，轮间/分支间通信走 State 主值通道（focus write / reduce 输入）。对交付场景无损（two-hop 轮间数据全走 State）；
- 推论（写入语义而非副作用）：facts 不可变 ⇒ Loop 结束后尾部步骤（如 hit.rerank reads `query.spec@1`）读到的是**原始查询**而非末轮改写——这正是重排想要的语义（按用户原始意图打分）。

### P3-D4: 终止规则是声明式数据，评估归 Loop 执行器；终止决策入报告

- `TerminationRule` 为编译期数据：`hopLimit`（maxIterations 硬上限，必填 >0）、`enoughHits`（命中数阈值）、`gainBelow`（轮间增益阈值，State 携带上轮观测）；
- 评估时机：每轮结束后（do-while 语义，第一跳必执行）；
- `budget: LoopBudget`（§4.5 字段）不做独立账本：声明（迭代上限/每轮调用上限等）收敛为 BudgetLedger 维度消费（`iterations` 为本阶段新增维度），终止决策的"剩余预算"从同一账本读取；
- 每次终止记录四元组：命中规则、观测值、迭代次数、剩余预算；`BudgetExhausted` 是可追溯的正常终止（status=degraded 或 success + control 记录，不伪装成功也不静默丢弃原因，§4.5）。

### P3-D5: D17 stopgap 清偿与契约 bump @2

- `vector.batch@2`：移除内嵌 `query` 字段；`hit.set@2`：移除 `query` 字段；
- 改造为 facts：`query.parse` 发布 `query.spec@1`；`query.embed` 发布 `query.vector@1`；`retrieve.hybrid` reads `query.spec@1`（limit/minScore/pathFilters 来源）；`result.assemble` reads `query.spec@1`；`hit.rerank` 不再从 HitSet.query 取查询文本，reads `query.spec@1`；
- 契约是内存形状而非磁盘格式，索引数据不受影响；`search.default` 全链回归验证；
- 这是 RunFacts 机制的第一个真实消费者，先于 Region 交付（Wave 1），独立可回归。

### P3-D6: Generate 后端直接搬迁为最终形态，不 wrap 旧 ISummarizer

延续 D11 / P2-D2 模式：prompt 构造与 completion 调用搬进 `backends/generate.ts` 写成最终形态；旧 `summarizers/` 随阶段 5 壳层删除。native（llamacpp）出口逐个 uninterruptible（约束 #2），remote（openai-compatible/ollama）走 `tryPromise`。`instanceKey` 申报 load 时固化参数（如 temperature/maxTokens 若固化则纳入 key，phase1 规则）。

### P3-D7: 三层并发控制——Run 级上限做每层 clamp，实例 Semaphore 兜底

**三层模型**（每层控制变量、来源、生效点）：

| 层 | 变量 | 声明位置 | 来源链 | 生效点 |
|---|---|---|---|---|
| 1 Run 级上限 | `runMax` | `RunContext.maxConcurrency` | 内置默认 8 ← 配置 policy ← `setPolicy` ← CLI flag | ① 编译期 clamp 步骤 params；② FanOut 执行器入口 clamp 分支数 |
| 2 执行结构声明并发 | 2a `FanOutRegion.concurrency`；2b pipe 步骤 `params.concurrency` | Region 数据字段 / StepParams Schema | 模板/步骤 default ← `setPolicy`/`setParams` patch | FanOut 执行器 / 步骤 run 内 `mapEffect` options |
| 3 实例互斥 | permit 数 | BackendFactory 申报 | 后端实现写死（能力事实，**非用户配置**：native=1，远程可>1） | ModelPool 实例 entry 的 Semaphore（单次调用期间持有） |

**为什么 Run 级上限不做全局信号量（死锁论证）**：若所有并发单元（FanOut 分支 fiber + 分支内元素任务）acquire 同一个全局 gate——Run 上限 4 + FanOut 4 分支 → 名额全被分支 fiber 占满 → 分支内元素任务永远拿不到名额 → 循环等待。正确语义是**每层 clamp、不嵌套计费**：分支 fiber 占第 1 层名额，分支内元素任务占第 2 层名额，两层独立计数互不持有对方名额；嵌套 FanOut 逐层收敛，相乘基数被逐层压住。

**clamp 两点**：
- 步骤 `params.concurrency` 在**编译期**收敛（params 与 policy 都是数据，clamp 是纯函数，声明值 vs 生效值进 explain，副作用前可诊断）；
- FanOut 分支数在**执行器入口运行期**收敛（分支数可能由运行期 expand 产出，编译期 clamp 不了）；
- clamp 由 kernel（compiler/fold）执行，步骤只看到收敛后的 params——§4.3 禁止步骤自行决定全局并发，收敛对步骤透明。

**实例 Semaphore 防的是另一个问题**：lease 引用计数只管"谁能访问"（没人用时才 dispose），不管"同时几个调用在跑"；MCP 并发请求各起 Run，前两层全绿，调用仍可能同时打向同一池化实例。permit=1 时 native 调用粒度互斥（单 compute context 安全），三层兜底——前两层配错也不崩模型。

**观测**：clamp 事实（声明值 vs 生效值）进 explain/RunReport；`resources.peakConcurrency` 接 FanOut 分支计数与 Semaphore 峰值持有。phase2 `index.embed` 注释"受 Run 级上限约束"自本决策成真。

**failureMode**：`failFast`（首失败取消其余分支）、`collect`（收集失败进 reduce 输入）、`bestEffort`（忽略失败但**必须**写入报告，§4.6）；分支用 Effect 有界并发原语（父 Fiber 监督，约束 #1），不手写 fork 池。设计 §9.3 提到的 Descriptor `maxConcurrency` 因 phase1 Descriptor 裁剪改为 BackendFactory 申报。

### P3-D8: 场景 C 的配置触发方式 = CLI `--plan` + policy 覆盖

- `codebase search2 --plan two-hop`（或 `search.two-hop`）选模板；Region 参数（maxIterations、终止阈值、并发）经 `setPolicy` patch 或 CLI policy flag 覆盖；
- 三段式配置文件（backends/profiles/plans 段）的完整解析与迁移留阶段 5（主 tracker 配置迁移命令），本阶段只需 CLI flag + patch 路径即可满足"通过配置（非写脚本）触发"的验收口径；
- `--trace-content` 显式允许 artifact 内容落盘（§10.3），场景 C"获取每跳中间结果"经此验收。

---

## 实施计划

按依赖关系分 7 个 Wave，自底向上，每 Wave 完成后跑 type-check + src2 单测再进入下一个。

### Wave 1: RunFacts 落地 + D17 清偿（独立可回归）
- [ ] `contracts/runfacts.ts`：真实实现（作用域链 + EMPTY_FACTS 兼容导出移除计划）
- [ ] StepDeclaration 增加 `publishes` 声明；StepNode.`reads` 启用（compiler 撤销"reads 必空"校验，改为可达性校验）
- [ ] 契约 bump：`vector.batch@2` / `hit.set@2`（移除内嵌 query）；ops 改造（parse 发布 query.spec、embed 发布 query.vector、retrieve/assemble/rerank 改 reads）
- [ ] 单测：发布后可读、未发布 reads 编译期报错、patch 删除唯一发布者编译期报错、同键重复发布报错
- [ ] 回归：phase1 验收 + src2 单测全绿（search.default 无行为变化）

### Wave 2: Region 数据结构 + 编译校验
- [ ] `kernel/plan/region.ts`：LoopRegion / FanOutRegion / SubPlanRegion 数据结构（纯数据，§4.5-4.7 字段）
- [ ] `PlanNode = StepNode | RegionNode`；builder 支持构造 Region 节点（类型累积或显式构造函数）
- [ ] `compiler/region.ts` + `compiler/focus.ts`：单入单出校验、嵌套深度 ≤4（可配置）、focus lens 生成与契约精确相等校验、write 冲突检测、maxIterations 必填 >0、至少一条 TerminationRule
- [ ] SubPlan 引用解析 + 直接/间接递归检测（引用图 DFS，普通循环 = 编译错误）
- [ ] 稳定寻址：层级路径（`multi-hop/body/rewrite`、`variants/branch/retrieve`），patch 路径解析兼容
- [ ] 单测：各编译期错误路径全覆盖（含 P3-D2 单路径是否够用的试金石验证）

### Wave 3: Region 执行（fold 扩展）
- [ ] LoopRegion 执行器：迭代求值（per-step lease，P3-D1）、每轮后终止评估（P3-D4 四元组）、BudgetExhausted 正常终止路径、每轮 artifact `regionId.iteration.stepId`、project 投影（State → Out，§4.5 字段）、Facts 作用域 push/pop（body 内禁 publishes，P3-D3）
- [ ] FanOutRegion 执行器：expand → 有界并发分支（父监督）→ reduce；failureMode 三态；分支数 = min(Region 声明, runMax) 运行期 clamp（P3-D7）
- [ ] RunContext.maxConcurrency（runMax，默认 8）+ 编译期 clamp 步骤 params.concurrency；每层 clamp 不嵌套计费（禁做全局信号量，死锁论证见 P3-D7）；clamp 声明值 vs 生效值进 explain
- [ ] ModelPool 实例级 Semaphore（BackendFactory 申报 permit，native 默认 1、远程可更高；单次调用期间持有）；RunReport peakConcurrency 接线（FanOut 分支计数 + Semaphore 峰值）
- [ ] SubPlanRegion 执行器：递归编译执行（含 patches 透传，§4.7 可选字段）、共享 RunContext/预算/ModelPool、独立报告路径与 artifact 命名空间、facts imports 显式传入
- [ ] BudgetLedger + `iterations` 维度；Region 预算原子化消费（并发分支安全）
- [ ] 取消：父 Region 取消传播到全部子 Fiber，lease 归还，RunReport status=cancelled（四态报告回归）
- [ ] RunReport：nodeId 路径化（含轮次维度）、control 记录终止决策
- [ ] 单测：Fake Layer 全覆盖（不依赖真实模型）

### Wave 4: Generate 后端 + 领域 ops
- [ ] `capability/services.ts`：GenerateService tag
- [ ] `capability/backends/generate.ts`：llamacpp native（uninterruptible 出口）+ openai-compatible/ollama remote（tryPromise）；instanceKey 申报
- [ ] `contracts/two-hop.ts`：TwoHopState（currentQuery/accumulatedHits/iteration/上轮观测）、SummaryContext
- [ ] ops：`generate.summarize`（HitSet → SummaryContext，需 Generate）、`query.rewrite`（SummaryContext → QuerySpec，需 Generate）、`query.expand`（QuerySpec → 变体数组；规则式先行，Generate 驱动视需求——multi-query 无场景字母验收，交付口径是"可通过配置运行"）、`hit.mergeRrf`（多 HitSet → HitSet，RRF 迁移自评测脚本）
- [ ] 单测：后端 Fake + 契约测试（§15.2 conformance）

### Wave 5: Plans + CLI
- [ ] `plans/search-two-hop.ts`：query.parse → Loop[multi-hop]（body: query.embed → retrieve → summarize → rewrite → mergeState，focus 投影复用 search.default 同款 kind；比设计 §12.2 多 `query.embed` 是因为 `retrieve.hybrid` 输入契约是 `vector.batch@1`，嵌入必须显式成步）→ hit.rerank → result.assemble（§12.2）
- [ ] `plans/search-multi-query.ts`：query.expand → FanOut[variants]（branch: query.embed → retrieve；reduce: hit.mergeRrf）→ hit.rerank → result.assemble（§12.3）
- [ ] AppLayer 注册新步骤/后端/Plan；CLI `--plan` 模板选择
- [ ] focus 复用断言：two-hop body 内 query.embed/retrieve.hybrid 与 search.default 注册的是同一 StepRegistry kind（D19/CR-S12）

### Wave 6: setPolicy patch + policy 覆盖
- [ ] patch schema + `setPolicy`（目标 Region 路径，覆盖 concurrency/maxIterations/终止阈值/预算）；运行副作用前校验
- [ ] CLI policy 入口（flag 或配置）；explain 输出生效 policy
- [ ] 单测：非法 policy（超深度、maxIterations=0）编译期报错

### Wave 7: 验收

测试分层口径：正确性断言全部在 Fake 层（确定性——Fake Generate 返回预设改写、Fake StoreRead 按查询向量区分轮次）；e2e 只验证真实环境跑通与报告完整（LLM 改写非确定性，demo2 top 结果人工核对不设硬断言）；Musique 召回评测留阶段 4（评测脚本迁移）。

- [ ] 场景 C 断言组（验收脚本，Fake 后端 + 内存 store）：
  - C-1 配置触发：仅模板选择 + policy 编译出含 LoopRegion 的计划（脚本只是驱动器，断言对象是配置驱动行为，满足"非写脚本"口径）
  - C-2 两跳执行：第 2 轮 retrieve 收到改写后查询的向量；最终 HitSet 为两轮并集（mergeState 合并语义）
  - C-3 中间结果可获取：artifacts 含 `multi-hop.1.*` / `multi-hop.2.*` 每轮 QuerySpec 与 HitSet；`--trace-content` 内容可读
  - C-4 终止可追溯：control 含终止决策四元组（规则/观测值/迭代次数/剩余预算）
  - C-5 退化等价：setPolicy maxIterations=1 → 与 search.default 同 Fake 后端下结果一致（终止规则生效证据）
  - C-6 BudgetExhausted：iterations 预算=1 → 第 2 轮前正常终止，status 不伪装 success、control 记录原因
  - C-7 focus 复用：body 内 query.embed/retrieve.hybrid 与 search.default 为同一 StepRegistry kind（D19/CR-S12）
- [ ] 终止规则三分支各一例（hopLimit/enoughHits/gainBelow，body 步骤执行计数断言）+ 轮间取消（无 Fiber 遗留、lease 归还、status=cancelled）
- [ ] 多变体：`--plan multi-query` 并发分支 + RRF 合并排序正确；Run 上限 2 + 5 变体 → peakConcurrency ≤ 2；bestEffort 单分支 Fake 失败 → 结果仍返回且报告记录失败分支
- [ ] SubPlan 机制：注册 plan 引用执行正确、递归检测编译期报错、深度超限报错、子计划 facts 隔离与预算共享
- [ ] setPolicy：覆盖 maxIterations/concurrency 生效（非法值编译期报错）
- [ ] e2e：`npx tsx src/cli.ts search2 "<q>" --plan two-hop -p demo2 --report --trace-content`（真实 llamacpp embed + LLM generate）；P3-D1 观测 modelLoads ≈ 2×轮数，记录不设门槛
- [ ] 回归：phase1 27/27 + phase2 18/18 + src2 单测 + demo/demo2 e2e 不回归
- [ ] 验收脚本：`scripts/evidence/260904-phase3-acceptance.ts`

---

## 实施记录

_待实施。_

---

## 修订记录

- 2026-09-05（三）：启动前评审补强（对齐 phase2 惯例）：① P3-D3 补 Region body/branch 内禁止 publishes（Loop 多轮/FanOut 多分支与"同键重复发布编译期错误"的冲突是设计 §5.5 未覆盖的语义空白）及 facts 不可变 ⇒ 尾部步骤读原始查询的推论；② P3-D4 补 LoopBudget → BudgetLedger 收敛（不做独立账本）；③ Wave 3 补 Loop project 投影与 SubPlan patches 透传（设计 §4.5/§4.7 字段遗漏）；④ Wave 5 注明 body 比设计 §12.2 多 query.embed 的理由；⑤ P3-D2 开放点收窄为预判方案 + 试金石确认；⑥ query.expand 标注规则式先行。
- 2026-09-05（二）：P3-D7 扩充为三层并发控制设计——变量表（runMax / Region 声明 / params 声明 / 实例 permit，含来源链与生效点）、Run 级上限做每层 clamp 而非全局信号量的死锁论证（不嵌套计费）、两个 clamp 点（编译期收敛步骤 params、运行期收敛 FanOut 分支数）、实例 Semaphore 与 lease/前两层的职责区分；Wave 3 对应任务项细化。
- 2026-09-05：Wave 7 验收细化——补测试分层口径（正确性断言全部在 Fake 层，e2e 只验证跑通与报告完整）、场景 C 断言组 C-1~C-7、终止三分支/取消、multi-query 并发与 bestEffort 断言；Musique 召回评测明确留阶段 4。
- 2026-09-04：创建本文档。对照设计文档（§4.4-4.8 Region、§5.5 RunFacts、§9.3/9.4 并发预算、§12.2/12.3 领域计划）、主 tracker 阶段 3 清单、phase0-2 遗留输入（D17 stopgap、P2-D1 类比问题、BudgetLedger 缺维度、Descriptor 裁剪影响）形成 8 项关键决策与 7 个 Wave 计划。

---

## 总结

_待实施完成后填写。_
