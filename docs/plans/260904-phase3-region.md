# 260904-phase3-region

> 类型：Task Doc - 阶段 3  
> 日期：2026-09-04  
> 状态：✅ 已完成（2026-09-05，验收 35/35 + src2 单测 138/138 + e2e 跑通）  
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

**Fake 层验收（`scripts/evidence/260904-phase3-acceptance.ts`，38/38）**：

- two-hop（hopLimit=2，Fake Generate 预设改写）：第 2 轮 retrieve 收到改写后查询向量（[1]→[2]）；终止四元组 `{rule: hopLimit, observed: 2/2, iterations: 2, remainingBudget}`；每轮 artifact `multi-hop.{1,2}.*` 命名稳定，`--trace-content` 下 rewrite artifact 可读出预设改写文本；
- P3-D1 观测：`modelLoads=7`（2轮 × (embed 1 + generate 2) + rerank 1）——per-step lease 语义下 summarize/rewrite 两次独立加载 generate 模型（immediate 驱逐的已知代价，报告可见，不设门槛）；
- C-5 退化等价：maxIterations=1 与 search.default 同 Fake 后端命中集合完全一致；
- C-6：iterations 预算=1 → 第 2 轮前正常终止，control.degraded=true（不伪装 success），terminations 记录 `budget.iterations`；
- 取消：race 外部信号中断于第 2 轮，loads=disposes（lease 全归还）、pool 引用计数 0、四态报告（cancelled）可生成；
- multi-query：runMax=2 + 声明 8 → clamp {declared:8, effective:2} 入 control，peakConcurrency ≤ 2；bestEffort 失败分支剔除但报告记录 `variants.branch.N.failed`。

**e2e（demo2，真实 llamacpp embed + Qwen3.5-0.8B generate + reranker）**：

- `search2 "索引与向量检索" --plan two-hop --report --trace-content`（2026-09-18 复跑刷新；路径写法按 2026-09-20 寻址语法改写）：status=success，durationMs=11491；`modelLoads=7`、`evictions=7`、`peakConcurrency=1`（2 轮 × (embed 1 + generate 2) + rerank 1，per-step lease 可见）；结果 10 命中 / 4 文件；steps 路径化（`multi-hop[1]:body/query.embed`…`multi-hop[2]:body/twohop.mergeState` → `hit.rerank` → `result.assemble`）；artifacts 与 step 同名（`multi-hop[1]:body/{query.embed,retrieve.hybrid,generate.summarize,query.rewrite,twohop.mergeState}`、`multi-hop[2]:body/…`；`--trace-content` 下内容可读）。
  - 终止决策：`{rule: gainBelow, observed: "0.0000<0.1", iterations: 2, remainingBudget: "unlimited", kind: "normal"}`——第 1 轮不再触发 enoughHits（修复前为 `{rule: enoughHits, observed: "10>=10", iterations: 1}`，阈值 10 ≤ limit，第 1 轮即收敛、循环退化为单跳；2026-09-10 已修为模板默认 `2×DEFAULT_LIMIT=40` + Surface 按实际 limit 派生 `2×validateLimit`），第 2 轮无新增命中（gain=0）由 gainBelow 正常终止。~~本机 embed 环境故障：查询向量维度 0 ≠ 索引 768，与本次改动无关~~ —— 实为 two-hop 第 2 轮空改写（Qwen3.5 thinking 截断），2026-09-11 已修复（见修订记录）。
- `search2 "semantic search" -p demo --plan two-hop --max-iterations 2 --report --trace-content`（2026-09-20，寻址语法变更后 e2e 复验）：EXIT=0，status=success；termination `{rule: hopLimit, iterations: 2}`；`modelLoads=7`；steps 与 artifacts **同名**（`multi-hop:init`、`multi-hop[1]:body/*`、`multi-hop[2]:body/*`、`hit.rerank`、`result.assemble`）。同批复验 `--plan multi-query`：status=success，`variants:expand` / `variants[0]:branch/{query.embed,retrieve.hybrid}` / `variants[1]:branch/*` / `variants:reduce`。
- `search2 "semantic search" --plan multi-query --report`：status=success，peakConcurrency=2，branch 步骤 `variants[i]:branch/query.embed`；
- demo（search.default / two-hop --max-iterations 1）均跑通无回归。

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
- [ ] 稳定寻址：层级路径（`multi-hop:body/rewrite`、`variants:branch/retrieve`，`:` 标记槽位），patch 路径解析兼容
- [ ] 单测：各编译期错误路径全覆盖（含 P3-D2 单路径是否够用的试金石验证）

### Wave 3: Region 执行（fold 扩展）
- [ ] LoopRegion 执行器：迭代求值（per-step lease，P3-D1）、每轮后终止评估（P3-D4 四元组）、BudgetExhausted 正常终止路径、每轮 artifact `regionId[轮次]:body/stepId`、project 投影（State → Out，§4.5 字段）、Facts 作用域 push/pop（body 内禁 publishes，P3-D3）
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

**2026-09-05 实施（7 个 Wave 一次性连续交付，每 Wave 过 type-check + src2 单测门）**：

### 交付清单对照

| 任务项 | 落点 | 状态 |
|---|---|---|
| Loop/FanOut/SubPlan + RegionNode | `kernel/plan/region.ts`、`step/node.ts`（PlanNode union）、`plan/builder.ts`（.loop/.fanOut/.subPlan） | ✅ |
| focus adapter 生成与契约校验 | `compiler/focus.ts`（lens + D12 精确相等 + write 冲突） | ✅ |
| RunFacts 发布/读取/可达性 | `contracts/runfacts.ts`（作用域链）、compiler 可达性校验、fold 统一发布 | ✅ |
| Generate 后端 | `capability/backends/generate.ts`（llamacpp native uninterruptible / remote tryPromise） | ✅ |
| setPolicy patch | `patch/schema.ts` + `patch/apply.ts`（applyRegionPolicy）+ CLI flags | ✅ |
| Region 预算/取消/报告/artifact | `compiler/exec.ts`（runLoop/runFanOut/runSubPlan）、`report/*`（terminations/clamps/peakConcurrency/artifact content） | ✅ |
| search.two-hop / search.multi-query | `plans/search-two-hop.ts`、`plans/search-multi-query.ts` | ✅ |
| SubPlan 递归 + 深度限制 | compiler 编译栈递归检测 + baseDepth 累计（默认 4） | ✅ |
| BudgetLedger iterations | `runtime/run-context.ts` | ✅ |
| 三层并发控制 | exec（FanOut 运行期 clamp）+ compiler（params.concurrency 编译期 clamp）+ ModelPool（实例 Semaphore，BackendFactory.permits） | ✅ |

### 实施裁定与设计偏离（均为可追溯决策）

1. **P3-D3 语义精化——body 内 publishes 为 inert 而非编译期错误**：启动前评审的"body/branch 内禁止 publishes"若实现为硬错误，则 query.embed（声明发布 query.vector@1）无法进入循环体，与 D19/CR-S12（复用 search.default 同款步骤实现）直接冲突。裁定：**复用优先，发布惰性化**——带 publishes 声明的步骤可在 body/branch 内使用，但其发布不进入 facts（执行器 suppressPublish）；编译器保证 body 内发布不进入顶层可达性集（外部 reads 它仍报"reads unpublished"，不产生运行期 undefined）。FanOut 分支执行经 runUnits(suppressPublish=true)，Loop body 语义同理。
2. **LoopRegion 增加 init 字段（设计 §4.5 未列）**：two-hop 的 Region 输入是 query.spec@1 而 State 是 twohop.state@1，需要显式初始化步骤（`twohop.init`）。mergeState 以 focus `{read:"$.", write:"$."}` 表达"回写完整 State"（P3-D2 的根路径语义）。project 为 State 字段路径（输出契约精确相等校验）。
3. **enoughHits 观测字段兼容两种形状**：数组（.length）或 HitSet（.hits.length）——two-hop 的累计命中是 HitSet 形状。
4. **FanOut expand 按设计 §4.6 结构落地**（Region 数据字段/单步槽位，报告路径 `variants:expand`），§12.3 图中 query.expand 在 Region 外的画法是概念层表达。
5. **SubPlan 深度累计**：引用层计入 Region 嵌套深度（compilePlan baseDepth 链传）；纯步骤子计划链同样受深度约束（compilePlan 入口检查）。Loop body / FanOut branch 内允许嵌套 Region（lens 对 RegionNode 的 input/output 同样做精确相等校验）。
6. **two-hop 状态步骤布局**：task doc 模块树未列状态步骤文件；实现在 `ops/two-hop/index.ts`（twohop.init / twohop.mergeState，含 gain 计算语义：gain = 本轮新增不重复命中/本轮命中数，无新增 → 0）。
7. **ModelPool 实例 Semaphore 经 Proxy 包装**：模型对象上 Effect 返回的方法包 `withPermits(1)`（permit 获取/释放点记账 peakCalls）；非函数属性透传；dispose 收原始实例。native 缺省 permits=1，generate remote 申报 4。
8. **编译期 clamp 泛型化**：步骤 params 含数值 `concurrency` 字段且 > runMax → 收敛并记入 CompiledPlan.clamps（进 explain）。当前无步骤声明该参数，机制就位并有单测（P3-D7 ① 的前瞻实现）。

### 已知缺口（不阻塞阶段 3 验收，记录待清偿）

- **BudgetLedger 的 calls/tokens 记账未接线**：iterations 维度已接线（Loop 每轮消费，C-6 验收口径），calls/tokens/cost 维度无人记录（后端调用包装处未埋点）。阶段 4/5 需要预算验收时在 ModelPool 调用代理处接线。
- **Musique 召回评测**：留阶段 4（评测脚本迁移为 patch→运行→读 RunReport 模式）。
- **hit.spanScore**：保持骨架状态（provider 迁移在阶段 4，本阶段未动）。

### 回归结果

- src2 单测：**138/138**（新增 runfacts 14 + region 21 + region-exec 20 + generate-ops 16 + policy 9，修正若干）
- phase1 验收：**27/27**；phase2 验收：**18/18**；阶段 3 验收：**35/35**
- type-check 全绿；demo/demo2 e2e（default/two-hop/multi-query）跑通

---

## 修订记录

- 2026-09-20（遗留清偿）：修掉「2026-09-18（补）」条目里记录的两处缺口（方向相反：一个“设计说不许、实现拦不住”，一个“设计说能、构造不出来”）。

  ① **Region 结构保护**：`LoopRegion`/`FanOutRegion`/`SubPlanRegion` 增加 `readonly pinned: true`（结构恒真，不是可配置项），
  由 `loopRegionNode`/`fanOutRegionNode`/`subPlanRegionNode` 统一置位；`explain` 改为读 `r.pinned` 而不再硬编码。
  现在 `remove`/`replace` 打 Region（顶层或嵌套路径）一律报 `cannot modify pinned node: <id>`；`setPolicy`/`setParams`（含 `<region>:<slot>`）不受影响。
  修前实测：同型链 `passA → call-inner(subPlan) → passB` 上 `remove`/`replace call-inner` 均静默生效，`remove multi-hop` 只靠契约链报错。

  ② **Region 嵌 Region 可构造**：`loop.body` / `fanOut.branch` 的参数类型从 `ReadonlyArray<AnyStepDeclaration>` 放宽为
  `ReadonlyArray<RegionChild>`（`AnyStepDeclaration | PlanNode`，已是节点则原样收下）：新增 `bodyNodes` 归一化，
  并把 Region 节点构造抽为模块级 `loopRegionNode` / `fanOutRegionNode` / `subPlanRegionNode`（`builder` 三个方法委托同一实现，
  input 由调用方显式给出即可在 body 里嵌套）。修前：`body: [fanOutRegionNode]` 在 tsc 报
  `Type 'PlanNode' is not assignable to type 'AnyStepDeclaration'`；修后：Loop body 内嵌 FanOut 能编译 *且能执行*。

  **验证**：type-check 绿；src2 单测 **455/455**（`region.spec.ts` +4：嵌套编译 / Region remove·replace 拒绝 / 嵌套 Region remove 拒绝 /
  嵌套 Region 的 setPolicy·setParams；`region-exec.spec.ts` +1：Loop body 内嵌 FanOut 执行，artifact `outer[1]:body/variants`、
  步骤名 `outer[1]:body/variants[0]:branch/t.embed`）；阶段 3 验收 **38/38**（phase1 27/27、phase2 18/18）；demo e2e `--plan two-hop` EXIT=0/status=success。

- 2026-09-20（寻址语法 + 报告名统一）：patch 层级路径改为**冒号标记槽位**——`multi-hop/body/rewrite` → `multi-hop:body/rewrite`，
  `multi-hop/terminate/gainBelow` → `multi-hop:terminate/gainBelow`，`variants/expand` → `variants:expand`。动机：
  节点 id 是点分命名（`query.rewrite` / `twohop.mergeState`），原语法里 `body` 作为独立分段容易被误读为节点 id，
  而点号后缀（`multi-hop.body/x`）与 id 自身的 `.` 同形；`:` 不出现在 id、契约标签（`query.spec@1`）、投影路径
  （`$.currentQuery`）中，故“段里带 `:` ⇒ `<regionId>:<slot>`”无歧义（非尾段必带槽位；尾段带槽位即槽位本身是目标）。

  **实现**：新增 `src2/kernel/patch/path.ts`（`parsePlanPath` 唯一语法来源 + `regionSlotPath`/`terminateRulePath` 生产者 helper，
  槽位闭集校验在解析期报错并列合法集合）；`patch/apply.ts` 三个入口（node op / setParams / setPolicy）改为消费解析结果，
  去掉原先分散在 3 处的 `split("/")`（含 join 与错误消息）；`search-two-hop.ts` 的 `disableRules` 改用 `terminateRulePath` helper。

  **报告名统一**（同一语法，不留两套写法）：`explain` 的 `node.path` 与运行期报告路径同时改为寻址语法，
  轮次/分支下标写为 `<regionId>[i]:<slot>/…`：
  - steps nodeId：`multi-hop[1]:body/query.embed`、`variants[0]:branch/retrieve.hybrid`、`multi-hop:init`、`call-to-search:subplan/query.parse`；
  - artifacts 名字与**同一步骤的 nodeId 完全相同**（原先 `multi-hop.1.query.embed` 是第三种写法，现合并为一种，报告内可直接关联）；
  - bestEffort 失败分支 artifact：`variants[0]:branch.failed`（非步骤产出，保留 `.failed` 标记）。
  `explain` 的 `path` 因此可直接复制为 `patch.node`（顶层步骤仍是纯 id）。

  **顺带收紧**：`setParams` 直接落在 Region 上（如 `{node:"multi-hop"}`）原先静默给 Region 塞一个 `params` 字段，
  现在报 `needs a slot`；`setPolicy` 目标是槽位、`remove <region>:init` 这类“把槽位当节点”的写法全部有直白错误。

  **迁移成本**：设计 §6.2 的“配置文件写 patches”（`plans.search.patches`）尚未实现，磁盘无存量路径，patch 只来自
  代码/CLI flags，因此无需兼容层；设计 §6.3 已改为新语法并补动机说明。

  **验证**：type-check 绿；src2 单测 **450/450**（`region.spec.ts` +6：未知槽位 / 旧斜杠语法拒绝 / 尾段停在槽位 /
  setParams 落在 Region / setPolicy 落在槽位 / SubPlan 透传 setParams）；阶段 3 验收 **38/38**（phase1 27/27、phase2 18/18 无回归）；`--explain` 实测
  `search2 x -p demo --plan two-hop --explain --disable-rule "gainBelow,enoughHits"` → patches `setPolicy,remove,remove`，
  policy 只剩 `maxIterations=3`（gainBelow 已删），路径输出 `multi-hop:body/query.embed`；e2e（demo 真实模型）two-hop 与 multi-query 均 EXIT=0/status=success，报告名见「运行观测」。

- 2026-09-18（观测）：刷新「运行观测」的 demo2 two-hop e2e 记录。原 `modelLoads=4 / iterations=1` 是 enoughHits 阈值修复前的观测，本次复跑实测 `{rule: gainBelow, observed: "0.0000<0.1", iterations: 2, kind: normal}`、`modelLoads=7 / evictions=7 / peakConcurrency=1`、10 命中/4 文件，去除 `**待复跑刷新**` 标记。

- 2026-09-18（修复）：修复 two-hop e2e 的 native SIGSEGV（exit 134）——`generate` 后端 `complete()` 在 `prompt` 后立即销毁 sequence/context，与 `LlamaChatSession` 在 `prompt` 的 `finally` 里 **fire-and-forget** 的 `void sequence.takeCheckpoint()` 后台 worker 竞态。SWA/hybrid 模型（`needsCheckpoints=true`，demo 的 Qwen3.5-0.8B 属此类）的该 worker 在 libuv-worker 线程执行 `llama_context::state_seq_get_data` 时访问已被释放的 context → use-after-free → SIGSEGV，被 `cli.ts` 的 SIGSEGV handler `process.abort()`（exit 134）。

  **证据**：macOS 崩溃报告（`~/Library/Logs/DiagnosticReports/node-*.ips`）crashing thread `libuv-worker` → `AddonContextSequenceCheckpointInitWorker::Execute()` → `llama_context::state_seq_get_data` → `llama_io_write_host::~llama_io_write_host()`（`cli.ts` 的 handler 只打印 node 帧，真实 addon 帧只在 `.ips` 可见）；另用“仅存内存、SIGSEGV 时同步写出”的调用历史定位到崩溃前最后一条为 `summarize: seq-disposed → generate.llamacpp:model-dispose-start`，即崩在 **summarize**（每轮第一个 generate 调用）的 `context.dispose()`，此时 rewrite 尚未开始。**非** ModelPool 异步驱逐（`Effect.runFork(dispose)`）所致——按该方向修改并复现失败后已回退（该改动未保留）。

  **修复**：`src2/capability/backends/generate.ts` `complete()` 在 `prompt` 之后、dispose 之前 `await sequence.takeCheckpoint()`——它与那句 fire-and-forget 走同一把 context `withLock`，排队在后台任务之后，从而排空在途 checkpoint 再销毁；`hasCheckpoint` 命中时该方法早返回，不新建也不清除任何 checkpoint。排空失败不阻断生成（try/catch，非关键路径）。

  **验证**：`search2 "semantic search" -p demo --plan two-hop --max-iterations {2,3} --report --trace-content` 连续多次 EXIT=0（修复前稳定复现 134）；src2 单测 429/429；阶段 3 验收脚本 38/38；`--plan default` 无回归。

  **说明（前缀缓存 / retain）**：当前每次 `complete()` 后即 `sequence.dispose()`，叠加 ModelPool `immediate` + per-step lease（P3-D1），context 每次重建并销毁，**不存在跨调用前缀缓存**（RunReport `modelLoads` 每轮 generate +2 即为证）；本修复不失效任何缓存（真正清缓存的 `clearAllCheckpoints` 只发生在既有的 `sequence.dispose()` 路径）。前缀缓存需 `retain`（阶段 5，尚未实现，本阶段不处理）加会话/sequence 跨调用复用；届时本排空是前提而非阻碍。

- 2026-09-18（补）：patch 层级路径两处修正 —— ①**修 bug**：`applyOne` 的变异闭包捕获 `patch.node`（完整路径）而非叶子 id，导致 `multi-hop/body/x`、`variants/branch/x` 这类嵌套路径的 `remove`/`replace`/`insertAfter` **恒报** `patch target node not found: <完整路径>`（`setParams`/`setPolicy` 走另一条逐段收窄的路径，不受影响，所以既有测试没暴露）。改为 `patchNodeList` 递归到底层时把**叶子 id** 交给 mutate。②**终止规则寻址**：新增 `<region>/…/terminate/<kind>` 路径（终止规则是 Region 上的数据数组而非节点，单独一种目标），**仅 remove**；`removeTerminationRule` 在 patch 层拒绝删 `hopLimit`（P3-D4 循环必须有上界）并列出已声明规则；非 remove op 走该路径报 `termination rules only support remove`。③ Surface/模板：`PolicyInputs` 加 `disableRules`，`twoHopPolicyPatches` 翻译为 `remove multi-hop/terminate/<kind>`（Region id 仍在模板内），CLI 加 `--disable-rule gainBelow,enoughHits`。

  **已知限制**：Loop body 内的 remove/replace/insertAfter 需同步调整 focus 绑定，而 patch 不支持改 focus（focus 是 loop 声明数据）——编译器会以 `body node has no focus binding` / `focus binding references unknown body node` 拒绝，这是正确的（不是静默破坏）；FanOut branch 无此约束。

  **遗留（已知未处理）**：Region 节点没有 `pinned` 字段，`ensureNotPinned` 拦不住 `remove multi-hop`（`explain` 却投影 `pinned: true`，“Region 结构不可 remove/replace”目前只靠契约链校验兜底；若某 Region 的 I/O 恰好与邻居兼容则会被静默删/换）。**2026-09-20 探针实证**：同型链 `passA → call-inner(subPlan) → passB` 上 `remove call-inner` / `replace call-inner` 均静默通过且编译成功；`remove multi-hop` 报的是 `query.template output query.spec@1 incompatible with next node hit.rerank`（契约链），而非 pinned 守卫。另一处同向缺口：`PlanBuilder.loop/fanOut` 的 `body`/`branch` 只收 `AnyStepDeclaration`（`nodesOfDecls`），Region 嵌 Region 无法用 builder 构造（tsc: `Type 'PlanNode' is not assignable to type 'AnyStepDeclaration'`），而编译器侧已支持（手工构造 `body.nodes=[fanOutRegionNode]` 的 Loop 编译通过）。**（两处已于 2026-09-20 清偿，见上方修订记录）**

  **验证**：`region.spec.ts` +11（嵌套 replace/remove/insertAfter 回归 + 终止规则寻址 8 例）、`policy.spec.ts` +4（模板策略派生：2×limit / disableRules / hopLimit 拒绝）；src2 单测 **444/444**、阶段 3 验收 **38/38**、type-check 绿；`--explain` 实测 `--disable-rule "gainBelow,enoughHits"` → policy 只剩 `maxIterations`。

- 2026-09-18（重构）：把 Region 策略派生从 Surface 移回领域模板——`cli-search2.ts` 直接 `setPolicy { node: "multi-hop", policy: { enoughHitsThreshold: effectiveLimit * 2 } }` 的做法让 Surface 知道了 Region id 与阈值语义，且把 `maxIterations`/`gainThreshold`/`concurrency` 的归属写成 `if (planId === ...)` 分支。新增 `src2/plans/template.ts`（`PlanTemplate` + `PolicyInputs`）：`PLAN_TEMPLATES` 的值由裸 Plan 变为 `{ plan, policyPatches? }`，`search-two-hop.ts` / `search-multi-query.ts` 各自导出 `twoHopPolicyPatches` / `multiQueryPolicyPatches`，把运行输入翻译为作用于自身 Region 的 patch；Surface 只做配置读取与 `validateLimit` 归一化后调用钩子。行为不变（`--explain` 实测 demo two-hop 仍派生 `enoughHitsThreshold=20`，`--branch-concurrency`/`--max-iterations`/`--gain-threshold` 覆盖照旧）。验证：type-check 绿、src2 单测 429/429、阶段 3 验收 38/38。

- 2026-09-11（补）：阶段 3 验收脚本加固 summarize → rewrite 因果链——Fake Generate 的 rewrite 分支改为必须看到 summarize 产出（否则返回 `SUMMARY-MISSING`），使 C-2 的 `[1]→[2]` 断言传递性地要求数据流打通；C-2 新增「summarize 产出进入 rewrite 提示」断言，C-3 补 `multi-hop.1.generate.summarize` artifact 存在性与内容断言。验收 **38/38**（原 35；旧脚本下 summarize 被调用但输出可任意、不影响结果，是盲区）。

- 2026-09-11：**定位并修复“查询向量维度 0 ≠ 索引 768”真正的根因**（2026-09-10 记录中误判为“本机 embed 环境故障”）——两跳第 2 轮得到空改写查询；同时补上四处防御缺口。

  **根因链（已实证）**：
  1. demo 配置 `summarizerProvider: llamacpp` + `summarizerLlamaCppModelPath` 指向 Qwen3.5-0.8B（thinking 模型）；`capability/backends/generate.ts` 默认 `maxTokens=512`，`query.rewrite` 的 prompt 思考段吃光预算，`session.prompt` 返回 `responseText=""`（`stopReason=maxTokens`；summarize 恰好 512 内收敛所以有输出）。
  2. `ops/generate` 的 `query.rewrite` 无空值保护 → 产出空 `QuerySpec`。
  3. `ops/two-hop` 的 `mergeTwoHopState` `s.rewrittenQuery ?? s.currentQuery`（空对象 truthy）→ 空查询推进到下一轮。
  4. 第 2 轮 `query.embed` 对 `""` 嵌入得空向量；`embed-query.ts` 只检查 `if (!vec)`（`[]` truthy 放过）。
  5. `store-read.checkDimension` 0 ≠ 768 → ContractViolation；`cli-search2` 直接 `process.exit(1)` 触发 Metal 静态析构 GGML_ASSERT。

  **修复**：
  - `capability/backends/generate.ts`：`LlamaChatSession` 改带 `chatWrapper`，经 `resolveChatWrapper(model, { type: "jinjaTemplate", customWrapperSettings: { jinjaTemplate: { additionalRenderParameters: { enable_thinking: false } } } })` 注入（等价模板内 `{%- set enable_thinking = false %}`；模型模板第 150 行 `{%- if enable_thinking is defined and enable_thinking is true %}` → 走空 think 分支）。**`type` 必须显式 `jinjaTemplate`**：`auto` 模式会解析成专用 `QwenChatWrapper` 并丢弃 `additionalRenderParameters`，思考照旧（实测）。
  - 防御缺口 4 处：① `ops/generate/index.ts` `query.rewrite` 空输出（空/纯空白）回退原查询；② `ops/two-hop/index.ts` `mergeTwoHopState` 对 `raw.trim()===""` 的改写不推进；③ `capability/backends/embed-query.ts` `embed` 拒绝空向量（`!vec || vec.length===0`），与 index 侧 warmup 校验对齐；④ `surfaces/cli-search2.ts` 失败/异常路径改用 `exitWith(800ms)`（对齐 `cli-index2`），避免 native abort。

  **测试**：`ops/__tests__/generate-ops.spec.ts` +2（rewrite 空串回退、mergeState 空改写不推进）；新增 `capability/__tests__/embed-query.spec.ts` 3 用例（warmup 维度 / 正常向量 / 空文本被拒）。

  **验证**：src2 单测 **143/143**；`npx tsx src/cli.ts search2 "semantic search" -p demo --plan two-hop --max-iterations 2` → EXIT=0 出结果（修复前为该维度 ContractViolation）；`generate.ts`/四个改动文件类型检查均无错。

- 2026-09-10：修复 `enoughHits` 默认阈值导致 two-hop 退化为单跳。累积口径下阈值必须严格大于检索 limit，否则第 1 轮（accumulatedHits === 本轮命中 ≈ limit）即触发。模板默认 `10 → 2×DEFAULT_LIMIT=40`（`src2/plans/search-two-hop.ts`）；Surface 按实际 limit 派生 `2×validateLimit(args.limit ?? config.vectorSearchMaxResults)`（`src2/surfaces/cli-search2.ts`，与 StoreRead 的钳制/缺省对齐），第 1 轮命中上界 ~1.46×limit（hybrid RRF 的 BM25 追加波）因此永不触发。验证：type-check 绿、src2 单测 138/138、阶段 3 验收 35/35、`--explain` 实测 demo2 派生 `enoughHitsThreshold=20`；真实 e2e 当时未复跑（该失败 2026-09-11 查明实为 two-hop 第 2 轮空改写查询，非 embed 环境问题，见上一条）；运行观测已由 2026-09-11 复跑刷新。
- 2026-09-05（四）：实施完成。记录 8 项实施裁定（P3-D3 inert 语义、init 字段、enoughHits 形状兼容、expand 内置、SubPlan 深度链传、two-hop ops 布局、Semaphore Proxy 实现、编译期 clamp 泛型化）与已知缺口（calls/tokens 记账、Musique 评测）；运行观测填充（Fake 层 35/35 + demo2 e2e）。
- 2026-09-05（三）：启动前评审补强（对齐 phase2 惯例）：① P3-D3 补 Region body/branch 内禁止 publishes（Loop 多轮/FanOut 多分支与"同键重复发布编译期错误"的冲突是设计 §5.5 未覆盖的语义空白）及 facts 不可变 ⇒ 尾部步骤读原始查询的推论；② P3-D4 补 LoopBudget → BudgetLedger 收敛（不做独立账本）；③ Wave 3 补 Loop project 投影与 SubPlan patches 透传（设计 §4.5/§4.7 字段遗漏）；④ Wave 5 注明 body 比设计 §12.2 多 query.embed 的理由；⑤ P3-D2 开放点收窄为预判方案 + 试金石确认；⑥ query.expand 标注规则式先行。（实施时 ① 裁定为 inert 语义，见实施记录裁定 1）
- 2026-09-05（二）：P3-D7 扩充为三层并发控制设计——变量表（runMax / Region 声明 / params 声明 / 实例 permit，含来源链与生效点）、Run 级上限做每层 clamp 而非全局信号量的死锁论证（不嵌套计费）、两个 clamp 点（编译期收敛步骤 params、运行期收敛 FanOut 分支数）、实例 Semaphore 与 lease/前两层的职责区分；Wave 3 对应任务项细化。
- 2026-09-05：Wave 7 验收细化——补测试分层口径（正确性断言全部在 Fake 层，e2e 只验证跑通与报告完整）、场景 C 断言组 C-1~C-7、终止三分支/取消、multi-query 并发与 bestEffort 断言；Musique 召回评测明确留阶段 4。
- 2026-09-04：创建本文档。对照设计文档（§4.4-4.8 Region、§5.5 RunFacts、§9.3/9.4 并发预算、§12.2/12.3 领域计划）、主 tracker 阶段 3 清单、phase0-2 遗留输入（D17 stopgap、P2-D1 类比问题、BudgetLedger 缺维度、Descriptor 裁剪影响）形成 8 项关键决策与 7 个 Wave 计划。

---

## 总结

阶段 3（Region）实施完成：Loop / FanOut / SubPlan 三种 Region 从数据结构、编译校验（focus lens、递归检测、深度限制、facts 可达性）到执行器（per-step lease、终止评估四元组、有界并发父监督、imports 投影）全链落地；RunFacts 从占位实现为作用域链并清偿 D17 stopgap（vector.batch@2 / hit.set@2）；Generate 后端以最终形态迁移（native uninterruptible / remote tryPromise）；三层并发控制（编译期 clamp / 运行期 clamp / 实例 Semaphore）与 peakConcurrency 观测接线；setPolicy patch + CLI `--plan`/policy flags 实现配置触发（非脚本触发）。

**验收**：场景 C 断言组 C-1~C-7 全过（Fake 层 38/38），多变体检索（RRF 合并 + clamp + bestEffort）与 SubPlan 机制（引用执行/递归检测/深度限制/预算共享）交付；e2e 在 demo2 真实模型环境跑通（two-hop 终止决策与每轮 artifact 完整、multi-query 并发分支与 RRF 排序）；phase1/phase2 验收与 src2 单测全绿无回归。

**关键裁定**：body 内 publishes 为 inert 而非错误（复用优先，CR-S12）；LoopRegion 增加 init 步骤引用（State 初始化）；SubPlan 引用层计入嵌套深度。

**遗留**：calls/tokens 记账接线（阶段 4/5）、Musique 召回评测（阶段 4）、hit.spanScore provider（阶段 4）、retain 策略（阶段 5）。
