# 可组合代码分析内核：Effect 执行底座与受限结构化编排

> 类型：架构设计文档（Design）  
> 日期：2026-08-01  
> 状态：提案  
> 上游需求：[`260712-composable-search-spec.md`](./260712-composable-search-spec.md)  
> 适用范围：search、index、watch、outline、call、highlight、MCP 与评测入口

---

## 0. 文档定位

本文给出代码分析系统重构后的完整目标架构。文档可独立阅读：现状问题、核心抽象、执行与资源语义、配置模型、领域落地和测试均在本文定义。分阶段实施顺序、每阶段完成标准与验收矩阵抽出到独立任务文档 [`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)。

设计的核心选择是：

1. 用**线性步骤列表**承载默认流程，使常见搜索和索引路径保持简单、可解释；
2. 用受限的 **Region** 表达循环、并发分支和跨领域子计划，不引入通用 DAG；
3. 用 **Effect** 提供依赖注入、类型化错误、并发、背压、取消、资源作用域和遥测基础设施；
4. 用自有的 Step、Plan、Capability、ModelPool、RunReport 和配置契约保留领域控制权；
5. 实施可以分阶段，但完成重构前必须交付 Region 与跨领域组合，不把明确需求降为非目标。

本文不是通用工作流引擎设计。系统不提供任意图编辑、持久化恢复、跨进程调度或不受预算约束的 Agent 自主循环。

---

## 1. 问题与目标

### 1.1 当前结构的主要问题

当前搜索服务把查询嵌入、向量检索、排序、过滤、重排和高亮组织在一个固定过程体中。步骤能否启用、执行顺序和失败降级都由业务方法里的条件分支决定。新增或替换步骤必须修改核心服务。

索引侧把构建索引、监听文件变更和查询所需服务放进同一个管理器生命周期。初始化会创建当前命令不需要的服务，配置变化需要重建大块对象图，查询失败还可能污染全局索引状态。

后端工厂集中处理提供商选择、配置验证、模型参数和本地资源共享。随着嵌入、重排、高亮和摘要后端增加，业务能力、厂商差异和 GPU 生命周期逐渐耦合。

现有日志适合人读，但不能稳定提供阶段耗时、候选数量、分数分布、资源加载和中间产物。评测脚本因此重复实现计时和统计，容易与生产路径漂移。

### 1.2 重构目标

重构后的系统必须具备以下能力：

- 步骤可独立定义、测试、插入、删除和替换；
- 配置可以选择计划并修改其步骤，不要求改核心代码；
- 默认流程简单且高效，同时支持有预算的循环、受控并发和跨领域串联；
- search、index、watch、outline、call、highlight 共享契约、能力、资源和报告机制；
- 后端通过注册接入，业务步骤不判断厂商；
- 删除没有第二种实现的历史多平台抽象，Node 专属能力在组合根显式提供；
- 索引构建、监听和查询可独立启动与停止；
- 模型资源统一加载、复用、驱逐和释放，业务步骤没有 `dispose()`；
- 每次运行都产生结构化 RunReport，并可按需导出中间产物；
- 默认搜索延迟和索引吞吐不低于重构前基线；
- 不要求兼容旧 API 和旧配置，但不能丢失已有命令能力与后端。

### 1.3 非目标

- 不做可执行任意表达式的配置语言；
- 不做任意连边、任意回边的通用 DAG；
- 不做跨进程或跨机器资源调度；
- 不统一与本次重构无关的 glob、ignore、ripgrep 和 Tree-sitter query 实现；
- 不要求一次性改写成熟的 Promise/native 后端内部实现；
- 不默认启用多跳搜索，Loop 必须有硬预算上限。

---

## 2. 核心原则

### 2.1 描述与执行分离

Plan 是可检查、可解释的数据；Effect 是 Plan 编译后的执行形式。不能用一段写死的 Effect 组合代码同时冒充外部编排描述，否则关闭步骤仍会退化成业务方法里的 boolean 与 `if`。

```text-chart
[描述与执行] (配置到运行结果的完整路径)
内置模板 + 配置 patch
  ↓ PlanCompiler
已校验 Plan
├── Sequence：默认线性步骤
└── Region：Loop / FanOut / SubPlan
  ↓ fold
Effect program
  ↓ Runtime + Layer + ModelPool
Result + RunReport + Artifacts
```

### 2.2 简单路径优先

绝大多数生产路径是线性的。线性计划应当是第一等模型，而不是只有两个节点也必须表示成图。控制流只在确有需要的位置通过 Region 出现。

### 2.3 结构化控制流

Region 只能嵌套，不能任意连边。每个 Region 有单一入口和单一出口，因此整个 Plan 是树而不是图。该约束让验证、资源分析、报告归因和取消语义保持可控。

### 2.4 能力与实现分离

步骤声明需要 `EmbedQuery`、`Rerank` 或 `CodeParse` 等能力角色，不指定 OpenAI、Ollama、llama.cpp 或其他厂商。Profile 把角色绑定到后端及参数，Backend 提供实际实现。

### 2.5 资源管理属于内核

步骤不能加载、释放或驱逐模型。PlanCompiler 根据步骤的 `requires` 得到能力需求，StepRunner 在步骤作用域内向 ModelPool 获取租约并注入能力服务。

### 2.6 静态与运行期校验并用

内置模板由 TypeScript builder 保证连接类型；配置 patch 在 Plan 编译期通过 Schema 和契约标签校验。动态配置无法获得完整的 TypeScript 静态证明，不应声称它可以。

### 2.7 窄端口取代平台镜像层

项目运行环境是 Node.js，不再维护“通用 `I*` 接口目录 + 只有一套 Node adapter”的镜像式平台架构。平台边界仍然存在，但只在真正发生 Node 副作用的位置建立窄服务，例如文件读写、目录监听和进程信号。

测试替换通过 Effect Layer 或靠近消费者定义的最小端口完成，不通过包含文件系统、日志、事件、配置、工作区和存储的全局依赖容器完成。删除的是虚假的多平台扩展点，不是依赖注入和可测试性。

---

## 3. 分层架构

```text-chart
[目标分层] (Promise 边界、Effect 内核与现有后端的关系)
L4 Surfaces：CLI / MCP / Library / Eval
  ↓ 每次命令或请求仅运行一次 Effect
L3 Plans 与 Ops
├── 内置计划模板与注册表
├── search / index / code 等步骤
└── Loop / FanOut / SubPlan Region
  ↓
L2 Kernel
├── Step / Sequence / Region / Builder
├── Patch / Compiler / Fold / Explain
├── Budget / Error Policy
└── RunReport / Artifact Collector
  ↓
L1 Capability 与 Resource
├── Role Tag / Profile / Backend Registry
├── Descriptor / Layer
└── ModelPool / Eviction Policy
  ↓
L0 Node Platform 与既有实现
├── Node 文件、路径、进程信号与目录监听
├── HTTP 客户端与向量存储
└── Tree-sitter / llama.cpp
```

依赖规则：

- Ops 只能依赖契约、能力角色和 Kernel API，不得导入具体后端；
- Kernel 不得导入具体领域步骤，步骤通过 Registry 注册；
- Surfaces 只能选择计划、应用运行级覆盖并渲染结果；
- 仅 Backend 和 ModelPool 可以出现资源加载与释放；
- Node 标准库副作用只能出现在 `platform/node`、Backend 或明确的 Surface 边界；
- 不允许重新建立覆盖全项目的 `IPlatformDependencies` 式依赖袋；
- `runPromise` 只允许出现在 Surface 边界；
- native 后端内部可以继续使用 Promise，但统一由 Backend Adapter 包装成 Effect。

---

## 4. 执行计划模型

### 4.1 Plan

Plan 是一次可执行流程的完整描述：

```typescript
interface Plan<I, O> {
  id: string
  version: number
  input: Contract<I>
  output: Contract<O>
  body: Sequence<I, O>
  defaults: PlanPolicy
}
```

Plan 本身是纯数据，不持有模型、连接、缓存句柄、Fiber 或 span。编译后的 Plan 有稳定指纹，用于 RunReport、缓存键和问题复现。

### 4.2 Sequence

Sequence 是有序节点列表。相邻节点的输出契约必须与输入契约兼容。

```typescript
type PlanNode<I, O> = StepNode<I, O> | RegionNode<I, O>

interface Sequence<I, O> {
  nodes: ReadonlyArray<PlanNode<unknown, unknown>>
}
```

类型安全 builder 在代码中累积真实的 `I/O` 泛型；序列化后的节点列表保留运行期契约标签，供 patch 后重新校验。

### 4.3 StepNode

StepNode 引用一个已注册步骤，并携带该实例的参数、角色绑定与失败策略：

| 字段 | 语义 |
|---|---|
| `id` | Plan 内稳定且唯一的实例路径 |
| `kind` | StepRegistry 中的实现标识 |
| `version` | 实现契约版本 |
| `input` / `output` | 运行期契约标签 |
| `params` | 已通过步骤 Schema 校验的参数 |
| `requires` | 能力角色集合 |
| `bindings` | 可选的角色到 Profile 覆盖 |
| `onFailure` | `fail` / `degrade` / `substitute` |
| `emits` | 可导出的 artifact 名称 |
| `pinned` | 是否禁止删除或替换 |
| `reads` | 声明读取的 RunFacts 键，见 §5.5 |

步骤实现的概念签名：

```typescript
type Step<In, Out, Err, Requirements> = (
  input: In,
  params: unknown,
  facts: RunFacts,
) => Effect.Effect<Out, Err, Requirements>
```

步骤只读取输入、已验证参数、声明过的 RunFacts 和注入的能力服务。它不能读取全局配置、自行决定全局并发、访问 ModelPool 或管理资源。

`facts` 入参在阶段 1 恒为空实现，语义在 §5.5 定义、阶段 3 起真正填充。提前占位是为了避免后续为跨步骤上下文改动所有已迁移步骤的签名。

### 4.3.1 Pipe：流式步骤

索引与监听领域处理的是文件事件流而非单值。`Pipe` 是 `Step` 的兄弟类型，签名对齐但作用在 Stream 上：

```typescript
type Pipe<In, Out, Err, Requirements> = (
  input: Stream.Stream<In, Err, Requirements>,
  params: unknown,
  facts: RunFacts,
) => Stream.Stream<Out, Err, Requirements>
```

规则：

- `Stream<T>` 是一等契约种类，`Stream<A>` 与 `A` 不兼容，需要显式的 `collect` / `fromIterable` 转换节点；
- Sequence 中相邻的 `Pipe` 直接融合，不在中间物化；
- `Pipe` 的背压容量、批大小与并发在节点 `params` 中声明，受 Run 级上限约束；
- 流式路径的 RunReport 只做聚合计数，逐元素 `provenance` 与 artifact 必须采样，不得逐条累积。

具体的融合与背压语义在阶段 2 随索引领域落地，本节只固定类型区分。

### 4.4 RegionNode

Region 是受限结构化组合节点。第一版且长期保证支持三种类型：

```typescript
type RegionNode<I, O> =
  | LoopRegion<I, O>
  | FanOutRegion<I, O>
  | SubPlanRegion<I, O>
```

所有 Region 必须满足：

- 单一输入、单一输出；
- 子体仍是 Sequence 或已注册 Plan（子体项可以是步骤声明，也可以是已构造的 Region 节点）；
- 嵌套深度有配置上限，默认 4；
- 没有任意 `goto`、回边或跨 Region alias；
- 结构上恒为 `pinned`（`pinned: true`）：Region 是模板骨架，patch 的 `remove`/`replace` 不得改动它（策略/参数仍可经
  `setPolicy` 与 `<regionId>:<slot>` 寻址覆盖）；
- 预算、错误传播和 artifact 归属在 Region 边界明确；
- 编译后对应结构化 Fiber 树，父 Region 结束时不能遗留子 Fiber。

### 4.5 LoopRegion

Loop 用于多跳检索等“根据本轮结果继续下一轮”的流程。

```typescript
interface LoopRegion<State, Out> {
  type: "loop"
  id: string
  state: Contract<State>
  body: Sequence<State, State>
  focus: ReadonlyArray<FocusBinding>
  terminate: ReadonlyArray<TerminationRule<State>>
  budget: LoopBudget
  project: StepRef<State, Out>
}
```

`focus` 解决循环体内的步骤复用问题。Loop 的 body 契约是 `State -> State`，但循环内使用的步骤本身不是——`retrieve.hybrid` 在 `search.default` 中是 `VectorBatch -> HitSet`。若不提供聚焦机制，循环内要么重写一份 State 版实现，要么手工插入大量 adapter 节点，两者都违反 CR-S12。

```typescript
interface FocusBinding {
  node: string   // Loop body 内的节点路径
  read: string   // State 上的输入字段路径
  write: string  // State 上的输出字段路径
}
```

编译器据此生成 adapter，把 `State` 投影为节点声明的输入契约、再把输出写回指定字段，并校验两端契约兼容。字段路径不存在、契约不兼容或写入路径冲突都是编译期错误。

`focus` 字段在阶段 1、2 不实现（此时无 Region），语义随 LoopRegion 在阶段 3 落地。此处占位是为了让阶段 1、2 迁移的步骤契约无需为循环场景做任何妥协。

硬性规则：

- `maxIterations` 必填且必须大于 0；
- 至少存在一个终止规则；
- 每轮状态必须满足同一 State 契约；
- 终止决策包含规则、观测值、迭代次数和剩余预算；
- 每轮 artifact 使用 `regionId[轮次]:body/stepId` 稳定命名（与同一步骤的报告 nodeId 同名，见 §6.3 寻址语法）；
- `BudgetExhausted` 是可追溯的正常终止结果，不伪装成成功且不静默丢弃原因。

### 4.6 FanOutRegion

FanOut 对输入生成多个工作项，并发执行同一个子计划，再通过显式 reducer 合并。

```typescript
interface FanOutRegion<I, Item, BranchOut, O> {
  type: "fanOut"
  id: string
  expand: StepRef<I, ReadonlyArray<Item>>
  branch: Sequence<Item, BranchOut>
  reduce: StepRef<ReadonlyArray<BranchResult<BranchOut>>, O>
  concurrency: number
  failureMode: "failFast" | "collect" | "bestEffort"
}
```

并发数必须受 Region 配置、能力 Descriptor 和 Run 全局上限三者的最小值约束。`bestEffort` 仍需把失败分支写入报告，不能只返回成功结果。

### 4.7 SubPlanRegion

SubPlan 是跨领域组合的唯一机制。它按名称引用另一个已注册 Plan，并在编译时验证输入输出契约：

```typescript
interface SubPlanRegion<I, O> {
  type: "subPlan"
  id: string
  plan: string
  input: Contract<I>
  output: Contract<O>
  patches?: ReadonlyArray<PlanPatch>
}
```

SubPlan 不共享可变局部状态。父子计划共享 RunContext、预算账本、ModelPool 和根 trace，但拥有独立的报告路径与 artifact 命名空间（子计划内步骤的报告名以 `<regionId>:subplan/` 为前缀，如 `call-to-search:subplan/query.parse`）。

编译器必须检测直接或间接递归引用。普通 SubPlan 循环是错误；需要循环时必须使用带硬预算的 LoopRegion。

### 4.8 为什么不使用通用 DAG

受限树结构已经覆盖：

- 默认顺序处理；
- 多查询变体的并发检索；
- 有终止规则的多跳；
- search、outline、call 等领域串联；
- 子流程复用。

通用 DAG 还会引入共享节点求值、任意条件边、拓扑调度、复杂端口连接、图级资源活跃区间和图优化规则。这些复杂度不是当前验收场景的必要条件。若未来出现无法由三种 Region 表达的真实案例，应先记录案例与代价，再通过架构决策扩展，而不是预先建设图引擎。

---

## 5. 数据契约

### 5.1 契约机制

每个跨步骤值同时具备：

- TypeScript 静态类型，供 builder 和步骤实现使用；
- Effect Schema，供配置、patch、持久化边界和动态连接校验；
- 稳定的 `contractId` 与版本，供 PlanCompiler 比较；
- 可选迁移函数，只处理明确声明的相邻契约版本。

内置模板连接错误由 `tsc` 捕获；配置产生的连接错误由 PlanCompiler 在任何模型加载或外部请求之前报告。

**与实现的一处有意偏离（P0 决策 E1）**：兼容性判定只做 `contractId` + 版本的精确匹配与显式声明的相邻版本迁移，
**不实现结构化子类型推断**（即不尝试自动判断"字段更多的契约可以喂给要求字段更少的步骤"）。三条理由：
Effect Schema 没有提供结构化子类型比较的 API，要自己写等于维护一套类型系统；内置模板的连接错误 `tsc` 已经覆盖；
而配置驱动的连接只需要一行显式 adapter 声明，代价远低于"推断错了却静默传了错数据"。
这是当前实现相对本设计唯一的缩减项，其余机制按设计落地。

### 5.2 统一领域契约

| 契约 | 关键内容 |
|---|---|
| `SourceRef` | 工作区、相对路径、内容指纹 |
| `Span` | SourceRef、行区间、可选字符区间 |
| `Chunk` | Span、结构层级、语言、切分来源、惰性文本引用 |
| `QuerySpec` | 原始查询、变体、过滤器、hop 信息 |
| `VectorBatch` | 向量、来源身份、维度与 Profile 指纹 |
| `Hit` | Span、当前分数、scoreKind、annotations、provenance、sidecar |
| `HitSet` | 有序 Hit 集合及集合级统计 |
| `Outline` | Span 与结构节点树 |
| `CallGraph` | 以 Span 标识节点的调用图 |
| `FileEvent` | SourceRef、added/changed/removed 与指纹 |
| `RunResult<T>` | 输出值、runId、termination 与 report 引用 |

`Span` 是代码领域的共同定位单位。搜索结果、调用图节点、大纲节点、highlight 区间和索引 Chunk 都能转换或引用 Span，因此 SubPlan 不需要依赖来源领域的私有对象。

上表中的每个契约都可以被提升为流形态。`Stream<T>` 是独立的契约种类而非 `T` 的别名：`Stream<FileEvent>` 与 `FileEvent` 在编译期不兼容，两者之间必须经过显式转换节点。索引与监听领域的主干由 `Stream<FileEvent>` 贯穿，消费它的是 `Pipe` 而非 `Step`（见 §4.3.1）。

### 5.3 Hit 的扩展通道

`payload: Record<string, unknown>` 不再承担所有内部协议：

| 通道 | 用途 |
|---|---|
| `score` / `scoreKind` | 当前排序依据及其来源 |
| `annotations` | 有名字、有 Schema 的公开附加结果 |
| `provenance` | 步骤历史、分数变化、关键决策 |
| `sidecar` | 后端私有且可复用的数据 |

Sidecar 必须带 `ownerProfile`、输入指纹和 Schema 版本。下游只有在三者匹配时才能复用，从结构上避免 reranker 与 highlighter 后端不一致时误用 token 级缓存。

### 5.4 同型主干

搜索的可配置后处理主干统一为 `HitSet -> HitSet`：

```text-chart
[搜索契约主干] (异型准备段与可自由 patch 的同型后处理段)
QuerySpec → QuerySpec → VectorBatch → HitSet
                                      ↓
HitSet → HitSet → HitSet → HitSet
rerank   spanScore filter   assemble
```

同型主干允许安全删除、插入和替换。并非所有前置步骤都必须 pinned；例如 `QuerySpec -> QuerySpec` 的 query template 可以替换。只有 Surface 输入解析、必要的契约转换和最终输出边界默认 pinned。

### 5.5 RunFacts：跨步骤只读事实

Sequence 是单值左折叠，但后段步骤常需要前段的产物：`result.assemble` 需要原始 `QuerySpec` 组织输出，`hit.spanScore` 需要查询向量。如果只有主值通道，这些上游产物只能塞进 `HitSet`，同型主干就是靠契约膨胀换来的，而且 patch 删除某个上游节点后，下游拿到的是哪个版本的上游事实将无法定义。

RunFacts 是与主值分离的只读事实表：

- 键是有 Schema 的命名事实，例如 `query.spec@1`、`query.vector@1`、`plan.policy@1`；
- 步骤通过 StepNode 的 `reads` 声明依赖，未声明的键在运行期不可见；
- 事实由步骤显式发布（在步骤 Schema 中声明 `publishes`），一经写入不可修改，同键重复发布是编译期错误；
- PlanCompiler 校验每个 `reads` 在该节点之前必然已被发布；patch 删除了唯一发布者时，编译期报错而不是运行期拿到 undefined；
- Region 内发布的事实在 Region 结束后失效；SubPlan 拥有独立的事实命名空间，只能读取父计划显式传入的键。

RunFacts 不是可变的全局作用域，也不承担步骤间的数据流——主值仍然只走 Sequence。它只承载"上游确定发生过的、下游需要引用的"少量事实。

阶段 1 提供空实现：`facts` 入参存在、`reads` 字段存在但必须为空，编译器校验为空。发布与读取语义随 Region 在阶段 3 落地。

---

## 6. Builder、Patch 与编译

### 6.1 内置模板 Builder

内置 Plan 使用类型安全 builder：

```typescript
const searchDefault = plan(QuerySpec)
  .step(parseQuery)
  .step(applyQueryTemplate)
  .step(embedQuery)
  .step(retrieveHybrid)
  .step(rerank)
  .step(scoreSpans)
  .step(assembleSearchResult)
  .build("search.default")
```

Builder 的输出是唯一 Plan 表示，不另外维护一份手写执行代码。下一节点的输入必须与当前累积输出兼容，否则模板无法通过类型检查。

### 6.2 最小 Patch 语言

第一阶段即支持以下 patch：

| 操作 | 语义 |
|---|---|
| `remove` | 删除非 pinned 节点 |
| `replace` | 用契约兼容节点替换目标 |
| `insertAfter` | 在目标后插入契约兼容节点 |
| `setParams` | 修改并重新校验步骤参数 |

后续按明确需求增加：

| 操作 | 语义 |
|---|---|
| `bindRole` | 覆盖节点所需角色的 Profile |
| `setPolicy` | 覆盖失败、并发、预算或 artifact 策略 |
| `patchSubPlan` | 对指定 SubPlan 实例应用嵌套 patch |

Patch 不支持条件表达式、变量、脚本和任意连边。条件行为应由已注册 Step、Plan 模板或受限 Region 表达。

`remove` / `replace` 只对**非 pinned**节点生效；Region 节点结构上恒为 `pinned`（§4.4），对它一律拒绝（`cannot modify pinned node`）——
改 Region 的策略用 `setPolicy`，改其内部节点/槽位用 `<regionId>:<slot>/…` 寻址（§6.3）。

配置示例：

```jsonc
{
  "plans": {
    "search": {
      "template": "search.default",
      "patches": [
        { "op": "remove", "node": "rerank" },
        { "op": "replace", "node": "query.template", "with": "query.hyde" },
        { "op": "insertAfter", "node": "retrieve", "step": "hit.dedupe" },
        { "op": "setParams", "node": "span-score", "params": { "topK": 30 } }
      ]
    }
  }
}
```

### 6.3 稳定寻址

节点使用层级路径寻址，斜杠 `/` 分段，冒号 `:` 标记 Region 槽位：

- `retrieve`
- `multi-hop:body/query.rewrite`
- `variants:branch/retrieve`
- `call-to-search:subplan/search/rerank`
- `multi-hop:init`（槽位本身是目标）、`multi-hop:terminate/gainBelow`（终止规则，仅 remove）

槽位名是闭集：`body`、`branch`、`init`、`expand`、`reduce`、`terminate`、`subplan`。

为什么槽位不写成独立分段（`multi-hop/body/rewrite`）：节点 id 是点分命名（`query.rewrite`、
`twohop.mergeState`），独立分段会让 `body` 看起来像一个节点 id，点号后缀（`multi-hop.body/rewrite`）
又与 id 自身的 `.` 同形。`:` 不出现在节点 id、契约标签（`query.spec@1`）与投影路径（`$.currentQuery`）中，
所以「段里带 `:` ⇒ `<regionId>:<slot>`」无歧义：非尾段必须带槽位，尾段带槽位即槽位本身是目标。
语法与分析器实现在 `src2/kernel/patch/path.ts`（唯一来源，生产者用其 helper 构造路径）。

模板升级不得无提示地改变已有路径。Plan 的 major version 变化允许破坏路径；minor version 只能新增非冲突节点或参数。

### 6.4 PlanCompiler

```text-chart
[Plan 编译] (所有错误在运行副作用之前暴露)
选择模板
  ↓ 应用分层配置与 patch
解析节点和 SubPlan 引用
  ↓
校验 Schema / pinned / 路径 / 参数
  ↓
校验相邻契约与 Region 单入单出
  ↓
检测 SubPlan 递归与 Region 深度
  ↓
解析 Role → Profile → Backend
  ↓
校验 Descriptor 与能力完整性
  ↓
生成 CompiledPlan + 指纹 + explain
```

编译分为纯编译和后端准备两个步骤：

1. **Pure compile** 不加载模型、不访问网络，完成结构、Schema、角色绑定和静态 Descriptor 校验；
2. **Prepare** 仅对实际需要的 Backend 做惰性探测。需要发请求或读取模型元数据的动态 Descriptor 在此产生，并明确记入报告。

不能承诺路径、凭据或远程维度错误在完全无 I/O 时被发现；可以承诺它们在业务步骤执行前、且只针对实际使用的后端被发现。

### 6.5 Fold 与 Explain

Fold 将 Sequence 左折叠成 Effect，并递归编译 Region。每个节点统一执行：

1. 打开 step span；
2. 建立 Step scope；
3. 通过 ModelPool 获取所需能力租约并注入 Layer；
4. 执行步骤及错误策略；
5. 记录计数、provenance 和可选 artifact；
6. 关闭 Step scope，保证租约归还；
7. 把输出传给下一节点。

`--explain` 只编译和准备，不执行 Plan，输出最终节点树、patch 来源、契约、角色绑定、后端 Descriptor、预算和资源区间提示。

---

## 7. Capability、Profile 与 Backend

### 7.1 三段式模型

```text-chart
[能力绑定] (业务需求到具体实现的映射)
Step requires Role
  ↓ Plan 配置绑定
Profile
├── capability 类型
├── backend 引用
├── 输入模板与批量参数
└── 使用场景参数
  ↓ BackendRegistry
Backend Layer + Descriptor
```

| 概念 | 示例 | 稳定性 |
|---|---|---|
| Capability | `text.embed`、`text.rerank`、`code.parse` | 稳定开放集合 |
| Role | `EmbedIndex`、`EmbedQuery`、`Rerank`、`Generate` | 代码定义的有限集合 |
| Profile | `embed.query.default`、`rerank.fast` | 配置定义 |
| Backend | `ollama`、`openai-compatible`、`llamacpp-llm` | 插件式注册 |

Role 使用独立 Tag，使内置 Plan 缺少必需角色时能在装配代码中得到静态提示。动态 Plan 和动态 Profile 仍需运行期验证，不能依赖 `R` 类型完成不存在的静态证明。

### 7.2 Backend 契约

新增后端只需要：

1. 实现一种或多种 Capability 的核心方法；
2. 声明配置 Schema；
3. 提供静态 Descriptor，并按需实现动态探测；
4. 提供 scoped Layer 或 native adapter；
5. 注册到 BackendRegistry；
6. 通过对应 Capability 的契约测试套件。

业务步骤、PlanCompiler 和 Surface 不允许增加 `provider === ...` 分支。

### 7.3 Descriptor

Descriptor 是后端对内核公开的只读事实：

| 类别 | 字段示例 |
|---|---|
| 能力 | dimension、maxContextTokens、pooling、lateChunking |
| 批处理 | suggestedBatchSize、maxBatchSize、maxConcurrency |
| 资源 | deviceClass、deviceId、exclusive、vramEstimate、loadCostMs |
| 身份 | backendId、modelFingerprint、configFingerprint |
| 计费 | token/call 成本估算规则 |

远程后端通常是 `deviceClass=remote`、`exclusive=false`；本地模型通常是 `deviceClass=local`，并声明设备、显存和独占限制。ModelPool 依据 Descriptor 决策，不判断厂商名称。

### 7.4 Profile

Profile 表达同一能力在不同场景的差异。例如：

- `EmbedIndex` 使用大 batch、文档输入模板和 late chunking；
- `EmbedQuery` 使用查询输入模板和较低延迟参数；
- `Rerank` 使用默认后端；
- `RerankPro` 供精排或 substitute 策略使用。

Pooling、instruction prefix、层选择和 batch size 属于 Profile 或 Descriptor，不应继续扩张通用 Embedder 接口。

---

## 8. ModelPool 与资源语义

### 8.1 责任边界

ModelPool 管理“能力实现实例”的加载、共享、并发和驱逐；后端内部仍可管理更细粒度的 context、sequence 或 HTTP 连接池。

步骤不直接访问 ModelPool。StepRunner 根据 CompiledStep 的角色集合申请租约，再把服务注入步骤 Effect。这样 CR-S22 由结构保证，而不是编码纪律。

**定位：ModelPool 是正确性设施，不是性能优化（P0 探针 E13 确认）**。现状代码里 `search-service` 在查询编码后
dispose 掉 embedder 以释放显存；并发查询时，这个 dispose 会释放掉其他 in-flight 请求正在用的同一个实例，
直接产生 `Object is disposed` 硬失败，并且进程此后永久停在 `Current state: Error`——不是降级，是不可恢复。
换句话说，"谁可以释放实例"这个问题在没有单一所有者时无法用编码纪律解决：任何持有方都无法知道别人是否还在用。
Lease 引用计数与驱逐策略分离正是为了消除这类判断，因此 ModelPool 不能作为"以后再做的优化项"推迟，
它和 E10（dispose 丢弃 promise 导致 Metal 断言退出 134）、E11（dispose 后下次查询重新从磁盘加载约 2.5s）、
E20（dispose 不摘 `beforeExit` 监听器，每轮 +1）是同一根因的四个面。

### 8.2 两级生命周期

```text-chart
[模型生命周期] (租约与已加载实例分离)
Process scope：BackendRegistry + ModelPool
  ↓
Run scope：RunContext + ReportCollector + Budget
  ↓
Step scope：Lease 引用计数
  ↓ 步骤结束、失败或取消
Lease 自动归还
  ↓
EvictionPolicy 决定 LoadedModel 保留或释放
```

| 对象 | 生命周期 | 释放机制 |
|---|---|---|
| `Lease` | 单步骤或 Region 分支 | Step scope finalizer |
| `LoadedModel` | ModelPool scope | 驱逐策略 |
| `RunContext` | 一次请求或命令 | Run scope |
| `ManagedRuntime` | CLI 命令或 MCP 进程 | Surface 显式关闭 |

Pool 按 Profile 身份和配置指纹作为 key，不能只按 Capability 或厂商缓存。并发首次加载用 Deferred 记忆 in-flight 结果，避免重复加载和实例泄漏。

### 8.3 驱逐策略

统一接口支持三种策略：

| 策略 | 行为 | 默认场景 |
|---|---|---|
| `noop` | 保留连接或无本地资源需要驱逐 | 远程后端 |
| `immediate` | 最后一个 Lease 归还后卸载 | 本地后端保守默认 |
| `retain` | 保留到冲突、TTL 或资源压力发生 | 经基准证明有收益后启用 |

`retain` 的驱逐决策是纯函数：输入 Pool 状态、设备容量、独占约束、最后使用时间和后续能力区间提示，输出加载/保留/驱逐动作。使用 FakeDevice 即可测试，不依赖真实 GPU。

### 8.4 能力区间

PlanCompiler 对线性 Sequence 精确计算能力首次与最后使用位置；对 Loop 和 FanOut 采用保守区间；SubPlan 在编译时展开需求摘要但保留报告边界。

区间只是 `retain` 的优化提示，不参与正确性。资源正确性始终由 Lease、Descriptor 和设备约束保证。

### 8.5 native 后端

现有 llama.cpp 等 Promise 实现内部不强制改写。统一 adapter 使用粗粒度 `Effect.tryPromise` 包装，并把异常映射成类型化 BackendError。

native 调用默认不可中断：取消在调用前后生效，不在一次 decode/embed/rerank 中途强行终止。这样可以避免上下文或 sequence 未归还。代价是 Ctrl-C 最多等待当前粗粒度调用完成。

**实现方式（P0 探针 E19 确认）**："默认不可中断"不是 `Effect.tryPromise` 的自带语义，必须显式写成
`Effect.uninterruptible(Effect.tryPromise(...))`。只写 `tryPromise` 时，Effect 会在 await 边界立刻响应中断并返回，
而底层 native 调用仍在后台继续跑到结束——此时 Lease 的 finalizer 已经执行完毕，sequence 归还与真实使用发生重叠。
观测值：不包 `uninterruptible` 时取消延迟约为单次调用耗时的 0.06 倍（即几乎立刻返回，证明没等）；包上之后取消延迟与单次调用耗时同阶。
因此 native adapter 的每一个粗粒度出口（embed / rerank / decode）都必须逐个包，不能依赖调用方在外层包一次。

---

## 9. 错误、并发、预算与取消

### 9.1 错误分类

| 错误 | 默认策略 |
|---|---|
| `Unauthorized` | 不重试，给出配置诊断 |
| `RateLimited` | 尊重 retry-after，有限退避 |
| `Transient` | 指数退避与抖动 |
| `MalformedResponse` | 有限重试，按需导出原响应 |
| `ContextLengthExceeded` | 拆分，再按策略截断 |
| `ResourceUnavailable` | 等待槽位、降并发或失败 |
| `ModelLoadFailed` | 不重试，报告 Descriptor 与配置路径 |
| `ContractViolation` | Plan 编译期失败；运行期视为缺陷 |
| `BudgetExhausted` | 终止 Region 或 Run，记录原因 |
| `Cancelled` | 沿 Fiber 树传播 |

后端负责把厂商异常映射成稳定的领域错误；步骤按 tag 精确恢复，不能对所有异常盲目重试。

**Effect 自有错误的归并（P0 探针 E17 确认）**：Effect 运行时自己会抛出带 `_tag` 的错误，典型是
`Effect.timeout` 的 `TimeoutException` 和 `Schema.decode` 的 `ParseError`。它们**不新增分类**——上表 10 类是封闭集合，
新增会让每个步骤的错误处理面持续膨胀。做法是在 Surface 边界统一归并：`TimeoutException` → `Transient`，
`ParseError` → `ContractViolation`（`phase: 'runtime'`），其余未识别 tag → `Transient` 并在 message 前缀保留原始 tag 以便排查。
这条边界必须是**唯一**的归并点，内层步骤不得各自 catch 后自行分类，否则同一个 Effect 错误会在不同步骤得到不同策略。

### 9.2 步骤失败策略

- `fail`：失败终止当前结构化作用域；
- `degrade`：跳过步骤并直通输入，只允许 `T -> T` 同型步骤；
- `substitute(role)`：显式切换到备用角色/Profile 后重试一次策略链。

任何降级都会进入 RunReport。系统不自动猜测备用后端。

### 9.3 并发与背压

- 普通 Sequence 严格顺序执行；
- FanOut 使用有界并发并由父 Fiber 监督；
- Stream 使用 buffer 容量形成背压；
- Backend Descriptor 的 `maxConcurrency` 由 ModelPool Semaphore 强制；
- Run 级并发上限约束所有 Region，防止嵌套 FanOut 相乘失控。

### 9.4 预算

RunContext 提供共享预算账本，至少支持：

- wall-clock 时间；
- 模型调用次数，按角色统计；
- token 数；
- 成本估算；
- 模型加载次数；
- Loop 迭代次数。

并发分支消费预算必须原子化。预算耗尽后的决策和未执行节点进入报告。

### 9.5 取消

CLI 信号、MCP 请求取消和超时统一映射为 Fiber interruption。结构化 Region 保证取消父节点会取消所有可中断子任务并归还 Lease。不可中断 native 调用在当前调用结束后观察取消。

---

## 10. 可观测性

### 10.1 三个独立出口

| 出口 | 用途 | 默认行为 |
|---|---|---|
| Log | 人读事件 | 开启，带 runId/spanId |
| Trace | 时间线和父子关系 | 无 exporter 时仅保留最小收集 |
| RunReport | 稳定机器可读摘要 | 每次 Run 产生 |

Effect 提供 span、metric 和上下文传播原语；项目仍需自有 ReportCollector，把稳定的领域指标和 artifact 索引投影成 RunReport。RunReport 不是假设能从任意 tracer 自动还原的对象。

### 10.2 RunReport

| 区域 | 内容 |
|---|---|
| identity | runId、Plan id/version/fingerprint、代码版本 |
| patches | 生效 patch、来源配置层 |
| bindings | Role → Profile → Backend → Descriptor |
| timing | Plan、Region、Step、后端调用、排队与模型加载耗时 |
| counts | 候选、命中、去重、缓存跳过、失败数量 |
| distributions | 按 scoreKind 的分数分布和文件分布 |
| resources | 模型加载、命中、驱逐、峰值并发和等待 |
| control | 终止、重试、降级、取消和预算消费 |
| artifacts | 中间产物的名称、Schema、大小和存储位置 |

报告必须在成功、降级、失败和取消四种结果下都能生成。敏感配置值和 API key 永远不进入报告。

### 10.3 Artifacts

默认只记录元数据，不记录代码、prompt 或模型原始响应。调用方通过配置选择 `stepId`、Region 轮次和 artifact 类型；`--trace-content` 显式允许内容落盘。

artifact 写入失败不能改变业务结果，但必须在报告中记录。大对象采用文件引用，不能全部驻留在 RunReport JSON 中。

---

## 11. 配置模型

### 11.1 分层优先级

继续保持：

```text-chart
[配置优先级] (从高到低合并)
CLI / Run overrides
  ↓
项目 autodev-config.json
  ↓
全局 autodev-config.json
  ↓
内置默认值
```

现有 JSONC 合并器保留其优先级语义；Effect Schema 用于验证合并后的新配置，不强行用 Effect Config 重写自定义合并规则。

### 11.2 三段式配置

```jsonc
{
  "backends": {
    "ollama.local": {
      "kind": "ollama",
      "baseUrl": "http://localhost:11434"
    },
    "llamacpp.embed": {
      "kind": "llamacpp-llm",
      "modelPath": "...",
      "gpuLayers": -1
    }
  },
  "profiles": {
    "embed.query.default": {
      "role": "EmbedQuery",
      "backend": "ollama.local",
      "model": "qwen3-embedding",
      "inputTemplate": "query"
    },
    "embed.index.default": {
      "role": "EmbedIndex",
      "backend": "llamacpp.embed",
      "pooling": "late-chunking"
    }
  },
  "plans": {
    "search": {
      "template": "search.default",
      "patches": [],
      "policy": {
        "concurrency": 4,
        "budget": { "wallClockMs": 30000 }
      }
    }
  }
}
```

- `backends` 只保存实现连接、凭据引用和模型路径；
- `profiles` 把 Role 绑定到 Backend 并表达场景参数；
- `plans` 选择模板、应用 patch 并设置运行策略。

旧扁平配置允许通过一次性 `codebase config migrate` 转换。迁移器必须用 JSONC parser 修改并尽量保留注释，不能把 JSONC 当普通 JSON 字符串处理。

### 11.3 配置安全边界

配置只能引用 Registry 中已注册的 Plan、Step、Role 和 Backend。远程 MCP 请求不能注册或执行任意 JavaScript；是否允许请求级 patch 由服务器策略控制，并设置允许操作与节点白名单。

---

## 12. 领域计划

### 12.1 默认搜索

```text-chart
[search.default] (单跳搜索的默认线性计划)
query.parse
  ↓
query.template
  ↓
query.embed
  ↓
retrieve.hybrid
  ↓
hit.rerank
  ↓
hit.spanScore
  ↓
result.assemble
```

`hit.rerank` 与 `hit.spanScore` 均为 `HitSet -> HitSet`，可通过 patch 删除或替换。默认关闭某能力时，应通过模板或 patch 使对应节点不存在，而不是在步骤内部读取 `enabled` boolean 后空跑。

### 12.2 两跳搜索

```text-chart
[search.two-hop] (LoopRegion 驱动的有预算迭代检索)
query.parse
  ↓
LoopRegion multi-hop
├── state：QueryState
├── body：retrieve → summarize → rewrite → mergeState
├── terminate：hopLimit / gainBelow / enoughHits
└── artifacts：每轮 QuerySpec 与 HitSet
  ↓
hit.rerank → hit.spanScore → result.assemble
```

配置通过选择 `search.two-hop` 并设置 `maxIterations`、终止阈值和预算触发，不要求用户编写脚本。

### 12.3 多变体搜索

```text-chart
[search.multi-query] (FanOutRegion 并发处理查询变体)
query.expand
  ↓
FanOutRegion variants
├── branch：query.embed → retrieve.hybrid
├── concurrency：受 Run 与 Backend 共同限制
└── reduce：hit.mergeRrf
  ↓
hit.rerank → result.assemble
```

### 12.4 索引与监听

构建、监听和查询是三个独立 Plan：

```text-chart
[索引活动] (独立入口，共享 Stream 尾部与能力)
index.build：enumerate → parse → chunk → embed → store → markComplete
index.watch：watch     → parse → chunk → embed → store/prune
search.*：query        → embed → retrieve
```

`enumerate` 与 `watch` 都输出 `Stream<FileEvent>`，下游解析、切块、嵌入和存储步骤复用同一实现。启动 `search.*` 不得隐式启动 build 或 watch。

索引状态拆分为：

- VectorStore 元数据：完整性、模型指纹、维度、上次完成时间；
- RunReport：本次运行成功、失败和进度；
- 进度事件：供 CLI/MCP 订阅，不承担全局正确性状态。

### 12.5 outline、call 与 highlight

- `outline.default`：SourceRef/Span → CodeParse → Outline；可选 Generate 摘要步骤；
- `call.build`：SourceRef 流 → CodeParse → CallGraph；
- `call.query`：CallGraph + 查询 → Span 集合；
- `highlight.default`：QuerySpec + Span/文本 → SpanScore → annotations。

它们使用相同 Step、Plan、Capability、ModelPool 和 RunReport 机制，而不只是共享一个 Parser 实例。

### 12.6 跨领域组合

```text-chart
[call-to-search] (SubPlan 通过 Span 契约串联不同领域)
SubPlan call.query
  ↓ CallGraphSelection<Span>
code.slice
  ↓ QuerySpec + SpanSet
SubPlan search.default
  ↓ HitSet
result.assemble
```

`call.query` 输出的节点通过 Span 定位代码；`code.slice` 转换为搜索可消费的 QuerySpec 或过滤条件；`search.default` 作为 SubPlan 复用。整个过程共享一个 runId、预算和资源池，报告中仍保留各子计划边界。

---

## 13. Runtime 与公共入口

### 13.1 CLI

每个 CLI 命令执行：加载分层配置 → 编译 Plan → 准备实际需要的 Layer → 运行一次 Effect → 渲染结果 → 关闭 Runtime。Commander、终端输出和文件打开等保持在 Promise Surface。

### 13.2 MCP

MCP 服务器持有长生命周期 ManagedRuntime 和 ModelPool。每个请求创建独立 Run scope、Budget 和 ReportCollector；请求级配置使用不可变快照，不能修改其他并发请求。

watch 是由服务器显式持有的独立 Fiber，具有 start/stop 状态和 Scope。它不是任何 search 请求的隐式副作用。

### 13.3 Library API

库同时提供两个清晰边界：

- 高层 Promise API：接收 plan 名和运行参数，适合普通嵌入方；
- 高级 Effect API：导出 Plan、Capability 和 Layer 类型，允许已经采用 Effect 的调用方组合。

不得要求所有库调用方理解 Effect，也不得在同一调用链中反复 `runPromise`。

---

## 14. 模块布局

```text-chart
[目标目录] (新内核与既有实现的归属)
src/
├── contracts/             统一 Schema 与领域值
├── capability/
│   ├── roles/             Role Tag
│   ├── profiles/          Profile 解析与绑定
│   ├── registry/          Backend Registry
│   ├── pool/              ModelPool 与驱逐策略
│   └── backends/          embed / rerank / generate / parse / store
├── kernel/
│   ├── step/              Step 声明与 Registry
│   ├── plan/              Sequence / Region / Builder
│   ├── patch/             Patch Schema 与应用
│   ├── compiler/          校验、绑定、Fold、Explain
│   ├── runtime/           RunContext / Budget / Scope
│   └── report/            RunReport 与 ArtifactCollector
├── ops/                   query / retrieve / hit / corpus / code / util
├── plans/                 search / index / outline / call / highlight
├── surfaces/              CLI / MCP / Library / Eval
├── platform/node/         Node 文件、watch、进程与组合 Layer
├── workspace/             WorkspaceContext + IgnoreService
└── config/                ConfigLoader、分层合并与迁移
```

`platform/node` 不是把旧 adapter 目录换名。它只包含确实需要封装的 Node 副作用及其 Layer；普通路径计算直接使用 `node:path`，领域配置和工作区规则分别归 `config` 与 `workspace`，日志、事件和生命周期优先使用 Effect 原语。

### 14.1 历史平台接口的去向

| 历史接口或实现 | 目标处置 | 理由 |
|---|---|---|
| `IPlatformDependencies` / `createNodeDependencies` | 删除；改为 Surface 组合 `AppLayer` / `ManagedRuntime` | 避免继续传递包含无关服务的大依赖袋 |
| `IPathUtils` / `NodePathUtils` | 删除；直接使用 `node:path` | 没有第二种路径语义，实现只是逐方法转发 |
| `ILogger` / `NodeLogger` | 删除；使用 Effect Logger | 日志需要 run/span 上下文，不是平台适配问题 |
| `IEventBus` / `NodeEventBus` | 删除；使用 Effect PubSub/Stream | 进度和领域事件应有结构化生命周期与背压 |
| `IFileWatcher` / `NodeFileWatcher` | 删除；`platform/node/watch` 提供 scoped 事件流 | watcher 必须跟随 Scope 启停，不应挂在全局依赖袋 |
| `IStorage` / `NodeStorage` | 删除；缓存路径策略移入 config/cache | 它表达的是项目目录约定，不是可移植存储系统 |
| `IConfigProvider` / `NodeConfigProvider` | 重构为 `ConfigLoader` 与纯合并函数 | 配置分层是领域规则，文件读取才是平台副作用 |
| `IWorkspace` / `NodeWorkspace` | 拆成 `WorkspaceContext` 与 `IgnoreService` | 移除 multi-root 等遗留形态，避免接口泄露具体 IgnoreService |
| `IFileSystem` / `NodeFileSystem` | 不原样保留；按消费者定义最小 FileSystem 服务 | 保留 fake Layer 测试能力，避免一个宽接口扩散全项目 |

`WorkspaceContext` 第一版只包含本系统真实需要的稳定信息，例如根目录、工作区标识和路径规范。文件发现属于 corpus Step，忽略判断属于 IgnoreService，不再把 `findFiles`、multi-root、名称展示和具体 IgnoreService getter 塞进同一个 Workspace 接口。

旧代码迁移原则：

| 旧职责 | 新归属 |
|---|---|
| Manager 的全量初始化 | Surface 选择 Plan + Runtime 按需提供 Layer |
| ServiceFactory 的 provider 分支 | BackendRegistry + Profile |
| SearchService 固定过程体 | `search.*` Plan 与独立 Step |
| Orchestrator 的全量/增量分支 | `index.build` / `index.watch` Stream Plan |
| StateManager 全局错误状态 | Store 元数据 + RunReport |
| Scanner/BatchProcessor 限流与背压 | Stream + 并发策略 |
| 业务代码中的 dispose | ModelPool + Scope |
| payload 私有临时字段 | annotations + 有 owner 的 sidecar |
| abstractions + Node adapters 镜像层 | 窄 Node Service、领域模块与 AppLayer 组合根 |

成熟的后端算法实现优先原样保留，通过 adapter 接入。重构关注组织、契约和生命周期，不借机改写所有模型推理细节。

---

## 15. 测试与性能

### 15.1 测试层次

| 对象 | 验证方式 |
|---|---|
| Contract | Schema 编解码、版本和非法值 |
| Step | Fake Layer，脱离真实后端和完整 Plan |
| Builder | 编译期类型测试与最小运行测试 |
| Patch | 模板 + patch → CompiledPlan 或精确诊断 |
| Region | Loop 终止、FanOut 并发/部分失败、SubPlan 递归检测 |
| Error policy | TestClock 验证退避、超时和取消 |
| ModelPool | FakeDevice 验证并发去重、租约、驱逐和异常释放 |
| Backend | 每种 Capability 的统一 conformance suite |
| RunReport | 成功、降级、失败、取消下的 schema 快照 |
| E2E | CLI、MCP、索引、搜索、outline、call、highlight 回归 |

调试 Vitest 时继续遵守项目规则，命令必须带 `--silent=false`。

### 15.2 Backend 契约测试

契约测试至少覆盖：

- 空输入与批量输入；
- 输出数量、维度和顺序稳定；
- 超长输入错误分类；
- 并发安全与 Descriptor 声明一致；
- 取消边界；
- scoped release；
- 远程鉴权、429、5xx 和 malformed response；
- 本地模型路径、加载失败和 sequence/context 归还。

### 15.3 性能观测（参考，非验收门槛）

本次重构不以性能对比作为验收门槛，各阶段以"端到端能跑通并返回正确结果"为准。以下观测项仅作参考，用于发现异常回退，可按需固定数据集、配置和后端记录：

- 默认搜索冷启动与热路径端到端耗时；
- 各搜索阶段耗时与模型调用次数；
- 索引吞吐量、批量大小和峰值队列；
- 峰值内存与显存；
- 本地模型冷/热加载和切换耗时；
- MCP 并发请求的 p50/p95 延迟。

如需排查性能异常，Effect span、Schema 校验和 ReportCollector 的开销宜单独测量，不以“模型调用更慢所以可忽略”代替数据。

---

## 16. 分阶段实施与验收

分阶段实施顺序、每阶段完成标准与验收矩阵已抽出到独立任务文档：[`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)。

分工与冲突裁定：

- 本设计文档定义目标架构、契约、执行与资源语义；
- 任务文档定义交付顺序、阶段边界、完成标准与验收场景；
- 语义冲突以本设计文档为准，阶段与验收口径冲突以任务文档为准。

要点提示（细节以任务文档为准）：

- 阶段划分只决定交付顺序，不改变最终架构与验收范围；
- 每阶段必须能独立运行与回归；验收口径为"端到端能跑通并返回正确结果"，不做重构前后的性能对比；
- Region 与跨领域组合是完成重构的必交付项，不是可选增强。

---

## 17. 风险与退出条件

| 风险 | 缓解 | 退出或调整信号 |
|---|---|---|
| Effect 学习曲线 | 限制在内核、Ops、Backend；提供模板和测试样例 | 两周后维护者仍不能独立新增 Step 与 Backend |
| Effect/Promise 边界扩散 | lint 禁止多处 runPromise 和裸资源管理 | 出现跨层反复包装或调用方必须理解内部 Effect |
| 动态 Plan 类型错觉 | 明确区分 builder 静态校验与 patch 运行期校验 | 只能通过类型断言维持编译或错误延迟到步骤执行 |
| Region 变成通用图 | 固定三种 Region、单入单出、限制深度 | 出现 alias、goto、任意边或共享节点调度需求 |
| ModelPool 引入资源缺陷 | immediate 默认、FakeDevice、加载/驱逐报告 | 出现无法解释的重复加载、泄漏或错误驱逐 |
| native 取消导致泄漏 | 粗粒度不可中断 adapter | sequence/context 泄漏无法定位 |
| 遥测影响性能 | 无 exporter 轻量路径、artifact 默认关闭 | 默认路径出现明显可感知的卡顿或超时 |
| 一次迁移面过大 | 按 Plan 纵向替换并保留旧路径对照 | 阶段无法独立运行或必须 big-bang 才能验证 |

如果 Effect 探针或实施触发退出条件，保留 Contract、Step、Plan、Patch、Profile、Descriptor、ModelPool 接口和 RunReport Schema，替换 Kernel 的执行实现。不得因退出 Effect 而退回固定过程体和业务代码手动资源管理。

---

## 18. 关键决策

| 编号 | 决策 | 理由 |
|---|---|---|
| D1 | Plan 描述与 Effect 执行分离 | 外部编排、校验和 explain 需要数据表示 |
| D2 | 默认使用线性 Sequence | 符合主要路径，降低认知和运行成本 |
| D3 | 只提供 Loop/FanOut/SubPlan Region | 覆盖需求且避免通用 DAG 复杂度 |
| D4 | Region 是单入单出的嵌套树 | 保持结构化并发、取消和资源分析可控 |
| D5 | 第一阶段交付最小 patch | 关闭和替换步骤是核心验收，不是后续增强 |
| D6 | 内置模板静态校验，动态 patch 运行期校验 | 如实处理 TypeScript 与外部数据的边界 |
| D7 | Span 是跨代码分析领域的共同定位契约 | search、outline、call、highlight 可低耦合串联 |
| D8 | Role、Profile、Backend 三段式绑定 | 分离业务需求、场景参数和厂商实现 |
| D9 | 步骤不直接访问 ModelPool | 从结构上禁止业务资源管理 |
| D10 | Lease 与 LoadedModel 两级生命周期 | 同时保证异常安全和跨步骤复用 |
| D11 | native Promise 实现通过不可中断 adapter 收容 | 控制迁移范围并保护 sequence/context 生命周期 |
| D12 | RunReport 是自有稳定契约 | Tracer/Metric 是采集原语，不等于领域报告 |
| D13 | 保留现有配置优先级，自有合并后再 Schema 校验 | 避免改变已验证的配置语义 |
| D14 | Region 与跨领域组合是完成重构的必交付项 | 直接对应多跳、分支和统一执行机制需求 |
| D15 | 不做通用工作流引擎 | 当前没有持久化、任意图或分布式调度需求 |
| D16 | 删除历史平台镜像层，保留靠近消费者的窄端口 | 项目是 Node-only；测试替换不需要虚假的多平台对象图 |
| D17 | 主值走 Sequence，跨步骤上游事实走 RunFacts | 避免为传递上游产物而膨胀 HitSet，并让 patch 删除发布者时编译期报错 |
| D18 | `Stream<T>` 是一等契约，`Pipe` 与 `Step` 并列 | 索引与监听是流式领域，单值签名无法表达背压与流式报告 |
| D19 | Loop 用 `focus` 投影 State，而非重写循环体步骤 | 循环内外复用同一步骤实现，满足 CR-S12 |
| D20 | 三处形状在阶段 1 占位、阶段 2/3 填语义 | 签名变更的代价随已迁移步骤数量增长，必须先于批量迁移固定 |

---

## 19. 完成定义

满足以下条件后，设计才算实施完成（阶段与场景口径见 [`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)）：

1. 所有已有 CLI 能力和后端均可通过新 Plan、Role 和 Backend 表达；
2. search、index、watch、outline、call、highlight 不再各自管理模型和报告生命周期；
3. 场景 A–J 均有自动化验收；
4. 配置 patch 能在运行副作用前给出精确契约诊断；
5. 业务步骤中不存在模型 `new`、`dispose()` 或厂商判断；
6. build、watch、search 可独立启动和停止；
7. 成功、降级、失败和取消均产生符合 Schema 的 RunReport；
8. 默认搜索、索引、outline、call、highlight 端到端能跑通并返回正确结果；
9. MCP 并发请求不存在配置串扰、Fiber 遗留或资源泄漏；
10. 旧聚合式 Manager、Factory、SearchService 和 Orchestrator 的被替代职责已删除。
11. `src/abstractions`、`src/adapters/nodejs` 和 `createNodeDependencies` 已删除，测试通过 Fake Layer 覆盖必要副作用。

这套架构的价值不在于把所有代码改写成 Effect，而在于建立一套可描述、可校验、可组合、可观测且资源安全的代码分析执行模型。Effect 是该模型的执行底座，不是领域设计本身。
