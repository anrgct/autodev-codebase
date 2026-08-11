# 260810-phase0-baseline-probe

> 类型：Task Doc - 阶段 0  
> 日期：2026-08-10  
> 状态：已完成（退出条件满足，建议进入阶段 1）
> 上游：[`260810-kernel-refactor-tasks.md`](./260810-kernel-refactor-tasks.md)  
> 设计：[`260801-composable-effect-kernel-design.md`](./260801-composable-effect-kernel-design.md)

---

## 主题/需求

阶段 0 的目标是**验证 Effect 技术栈的可行性与风险**，在进入全量迁移前确认：

1. Effect 版本、CLI 启动开销、source map 与打包体积可接受
2. 单一 Surface 边界（每次命令/请求只运行一次 `runPromise`）与资源释放可靠
3. Layer、Scope、取消在远程能力（HTTP）和 native 能力（llama.cpp）上符合预期
4. Contract、错误分类、RunReport 的第一版 Schema 能覆盖设计需求

**退出条件**：探针不能证明单一 Surface 边界与资源释放可靠时，不进入阶段 1 全量迁移。

**不交付业务功能**，本阶段是纯技术验证。

---

## 代码背景

### 现有实现

- **入口**：`src/cli.ts`、`src/mcp/server.ts`
- **生命周期**：`CodeIndexManager.getInstance()` 全局单例，`_recreateServices()` 重建服务图
- **资源管理**：`embedder.dispose()`、`reranker.dispose()` 散落在 `search-service.ts` 和 `_cleanupAsync()`
- **观测**：日志为主，无结构化 RunReport

### Effect 技术栈

- **版本**：`effect@3.22.1`（已固定，见 `package.json` dependencies）
- **核心抽象**：Effect、Layer、Scope、Stream、Schema
- **适配目标**：
  - 远程后端：OpenAI/Ollama HTTP 客户端
  - Native 后端：llama.cpp（通过 `@realtimex/node-llama-cpp`）

### 探针范围

不改动既有业务代码，在新目录 `src2/` 下建立独立探针验证：

```
src2/probes/
├── schema-proto.ts        # Contract / 10 类领域错误 / mergeRuntimeError / runAtSurface / RunReport
├── lease-pool.ts          # Lease + ModelPool（immediate/noop）+ BrokenPool（E13 复现）
├── remote-backend.ts      # 可取消 HTTP（AbortController）+ ollama embedder
├── native-backend.ts      # uninterruptibleNative + 真实 llama.cpp adapter
├── effect-lifecycle.ts    # runCliSurface / runMcpSurface + Scope/Fiber 清理探针
├── baseline.ts            # 可重复运行的基线测量脚本
└── __tests__/*.spec.ts    # 5 个测试文件，48 测试
```

另有 `scripts/evidence/260811-effect-fork-scope-finalizer.ts`（fork/scope/finalizer 机制验证）。

旧代码 `src/` 保持不动，继续运行既有 CLI/MCP。

---

## 运行观测

### 性能观测口径（参考，非门槛）

按设计文档 §15.3，固定以下观测项作为后续参考（非验收 gate）：

| 观测项 | 工具 | 数据集 | 配置 |
|---|---|---|---|
| 默认搜索冷启动 | `time codebase search "query" -p demo` | demo/ | llamacpp（demo 现状） |
| 默认搜索热路径 | 连续 3 次查询取中位数 | demo/（需 MCP server 长驻） | llamacpp |
| 索引吞吐 | `codebase index -p demo` | demo/ (8 文件) | llamacpp，默认批大小 |
| 峰值内存 | `time -l` / `/usr/bin/time -v` | 索引 + 查询 | 本阶段未实测 |

**实测基线数据**：

现状 CLI 基线（demo/，llamacpp jina-v5-nano embedder + Qwen3-Reranker-0.6B，sqlite + 混合搜索）：

```
codebase index -p demo（8 文件）:      4.90 s real  (含 tsx 启动 + jina 加载 + late-chunking 索引)
codebase search 冷启动（每次 CLI 新进程重新加载模型；无进程级热路径，热路径需 MCP server）:
  rerank=F  highlight=F（纯向量+BM25）:        1.34 s
  rerank=T  highlight=F（+ Qwen3-Reranker）:    2.81 s   ← demo 现状
  rerank=T  highlight=T（+ MiniCPM-V-4.6 高亮）: 6.38 s
  增量：rerank ~+1.5s（0.6B 加载+重排）；highlight ~+3.6s（774M 加载）
```

effect 技术栈固定成本（`src2/probes/baseline.ts`）：

```
Effect runPromise(succeed) 单次:       0.0042 ms   (x1000 = 4.16 ms)
Effect Schema decode 单次:            0.00052 ms  (x50000 = 25.9 ms)
ollama embed F2LLM-v2-80M(f16) dim=320: 中位数 83.4 ms (冷启动首调用 735 ms)
CLI 启动 (npx tsx src/cli.ts --version): 0.75 s real (tsx 自身开销为主)
effect 包体积:                         33 M  (对照 @realtimex/node-llama-cpp 242 M)
effect dist 文件数:                     724
```

结论：effect Surface 边界成本（runPromise + Schema）合计 < 0.005 ms，相对现状 search（1.34~6.38s，模型加载/推理占大头）可忽略；重构后模型加载成本不变，effect 边界不构成新增负担。

### 已知问题（设计文档 §8.1 探针 E10-E20）

设计文档通过探针确认了以下问题，阶段 0 需复现并验证 Effect 能否解决：

- **E10**：`dispose()` 丢弃未完成 promise，导致 Metal 断言退出 134
- **E11**：`dispose()` 后下次查询重新从磁盘加载模型（约 2.5s）
- **E13**：并发查询时一个请求 `dispose()` 会释放其他 in-flight 请求正在用的实例，抛 `Object is disposed`
- **E17**：Effect 自有错误（`TimeoutException`、`ParseError`）需在 Surface 统一归并
- **E19**：`Effect.tryPromise` 不自动包 `uninterruptible`，取消时 native 调用仍在后台继续
- **E20**：`dispose()` 不摘 `beforeExit` 监听器，每轮 +1

---

## 归因分析

当前问题的核心根因：**谁可以释放实例这个问题在没有单一所有者时无法用编码纪律解决**。

现状：
- `embedder` 实例在 `ServiceFactory.createEmbedder()` 创建，缓存在 Manager
- 查询时 `SearchService` 拿到实例引用并使用
- 查询结束后 `SearchService.searchIndex()` 调用 `embedder.dispose()` 释放显存
- 并发查询时，查询 A 的 `dispose()` 会释放查询 B 正在使用的同一实例 → **E13 硬失败**

Effect Layer + Scope + Lease 的解决思路：
- 实例归 `ModelPool` 所有，业务代码只持有 `Lease`
- `Lease` 在 Step scope 结束时自动归还（通过 finalizer），不需要业务代码判断"是否还有人在用"
- `LoadedModel` 的驱逐由 `EvictionPolicy` 集中决策，不是最后一个用完的人负责

---

## 关键决策

### D0-1: Effect 版本选择

**决策**：使用 `effect@3.x`（已固定 3.22.1）

**理由**：
- Effect 3.x API 相对稳定，社区生态成熟
- 支持 Layer、Scope、Schema、Stream 全套抽象
- TypeScript 5.x 类型推导友好

**风险**：学习曲线，需在探针阶段充分验证

---

### D0-2: 探针验证范围

**决策**：只验证核心机制，不实现完整 Step/Plan

验证项：
1. **单一 Surface 边界**：CLI 命令与 MCP 请求各一次 `runPromise`，无嵌套
2. **Scope 自动清理**：Lease 在 scope 结束时自动归还，无泄漏
3. **远程后端取消**：HTTP 请求能响应 Ctrl-C 并中断
4. **Native 不可中断**：`Effect.uninterruptible(tryPromise(...))` 包住粗粒度调用
5. **Schema 编解码**：Contract/Error/RunReport 的第一版 Schema 能通过验证

**不做**：
- 不实现完整 PlanCompiler
- 不迁移真实业务步骤
- 不实现 ModelPool 驱逐策略（阶段 1 只做 `immediate`）

---

### D0-3: 错误归并策略

**决策**：在 Surface 边界统一归并 Effect 自有错误到领域错误分类

映射规则（设计文档 §9.1 探针 E17）：
- `TimeoutException` → `Transient`
- `ParseError` → `ContractViolation(phase: 'runtime')`
- 未识别 `_tag` → `Transient`（message 前缀保留原始 tag）

**理由**：10 类领域错误是封闭集合，每个步骤的错误处理面固定，不因 Effect 内部错误类型变化而膨胀。

---

## 实施计划

### P0.1 环境准备

- [x] 安装 `effect@^3.22.1` 依赖（进 `dependencies`）
- [x] 创建 `src2/probes/` 目录
- [x] `tsconfig.json` 的 `include` 加入 `src2/**/*`（方案 a，统一 type-check）

### P0.2 Schema 原型 — 交付 `schema-proto.ts`

- [x] `Contract` Schema（contractId/version，round-trip）
- [x] 10 类领域 TaggedError（封闭集合 + DEFAULT_ERROR_STRATEGY 映射）
- [x] `mergeRuntimeError` 单一归并点（TimeoutException→Transient / ParseError→ContractViolation / 未知 tag 前缀保留）
- [x] `runAtSurface`（唯一 runPromise + Either 提取 + 归并）
- [x] `RunReport` 第一版（identity/timing/counts + error）

### P0.3 远程后端探针 — 交付 `remote-backend.ts`

- [x] `abortableRequest`（Effect.async + AbortController + 取消 finalizer）
- [x] 真实 ollama embed（F2LLM-v2-80M）返回非空向量
- [x] 状态码映射（401→Unauthorized / 429→RateLimited / 5xx→Transient）
- [x] 取消语义：race/timeout/Fiber.interrupt（fork 与取消同 scope）均触发 abort（FakeFetcher 验证）

### P0.4 Native 后端探针 — 交付 `native-backend.ts`

- [x] `uninterruptibleNative`（每个粗粒度出口逐个包）
- [x] 取消延迟验证：bare=6ms / uninterruptible=122ms / 比值 20.3×（符合 §8.5）
- [x] 真实 llama.cpp embed（jina-v5-nano gguf）uninterruptible 包装工作
- [x] ModelLoadFailed 映射（不存在的模型路径）

### P0.5 单一 Surface 边界验证 — 交付 `effect-lifecycle.ts`

- [x] `runCliSurface` / `runMcpSurface`（一次 runPromise + 归并；MCP 加 race 取消信号）
- [x] Scope 完全清理（多个 finalizer 执行）
- [x] 无 Fiber 泄漏（fork 的 attached fiber 在 scope 关闭时执行 finalizer）
- [x] MCP cancel 经 race 触发 scope 清理
- [x] 并发请求 scope 隔离（不串扰）

### P0.6 Lease 原型 — 交付 `lease-pool.ts`

- [x] `Lease` + 引用计数 + Scope finalizer 归还
- [x] `ModelPool`（immediate/noop）+ `FakeModel`
- [x] 并发 acquire 同一 key 返回同一 LoadedModel（缓存命中）
- [x] **E13 复现**：`BrokenPool` 并发 dispose → `Object is disposed`
- [x] **E13 解决**：`ModelPool` 引用计数，最后一个归还才卸载

### P0.7 基线测量 — 交付 `baseline.ts`（可重复运行）

- [x] runPromise / Schema decode overhead（均 < 0.005 ms）
- [x] ollama embed 延迟（F2LLM 中位数 83 ms）
- [x] CLI 启动开销（0.75 s）+ effect 包体积（33 M）
- [x] 现状 CLI 基线：index demo 8 文件 4.90s；search 冷启动矩阵（rerank/hl = F·F / T·F / T·T）= 1.34 / 2.81 / 6.38 s（rerank +1.5s、highlight +3.6s）

### P0.8 退出条件确认

- [x] 所有探针测试通过（48/48）
- [x] type-check 通过（src + src2）
- [x] 单一 Surface 边界无泄漏（scope + fiber 全清理）
- [x] Lease 解决 E13 并发 dispose
- [x] Native 取消不导致 sequence 泄漏（E19 由 uninterruptible 解决）
- [x] 编写退出报告（见下）

---

## 实施记录

### 2026-08-10

**创建文档**：拆分 5+2 task doc 方案，开始阶段 0。

**完成阶段 0 全部探针**：交付 5 个探针模块 + 5 个测试文件（48 测试全绿）+ type-check 通过。

交付文件：
- `src2/probes/schema-proto.ts` — Contract / 10 类领域错误 / mergeRuntimeError / runAtSurface / RunReport
- `src2/probes/lease-pool.ts` — Lease + ModelPool（immediate/noop）+ BrokenPool（E13 复现）
- `src2/probes/remote-backend.ts` — abortableRequest + ollama embedder + FakeFetcher
- `src2/probes/native-backend.ts` — uninterruptibleNative + 真实 llama.cpp adapter
- `src2/probes/effect-lifecycle.ts` — runCliSurface / runMcpSurface + 清理探针
- `src2/probes/baseline.ts` — 可重复运行的基线测量脚本
- `src2/probes/__tests__/*.spec.ts` — 5 个测试文件，48 测试
- `scripts/evidence/260811-effect-fork-scope-finalizer.ts` — fork/scope/finalizer 机制验证（exp1-5，5/5 通过）

验证命令：
```bash
npm run type-check                                        # src + src2 类型检查
npx vitest run src2/probes/__tests__/                     # 48 探针测试
npx tsx src2/probes/baseline.ts                           # 基线测量
```

---

## 退出报告

### 关键技术发现

1. **Effect.timeout 在 3.22 超时会 fail TimeoutException**（非返回 Option）。
   Surface 用 `Effect.either` 提取后经 `mergeRuntimeError` 归并为 `Transient`。

2. **`Effect.runPromise` reject 的是 `FiberFailure`（不含可枚举 cause）**，
   必须用 `Effect.either(program)` 在 surface 内提取错误，`Left` 保留原始 `_tag`。

3. **fork / scope / finalizer 机制（见 `scripts/evidence/260811-effect-fork-scope-finalizer.ts`）**：
   - **普通 `Effect.fork` 的子 fiber 绑定父 scope**。`runPromise(fork)` 一完成，父 scope 关闭，
     子 fiber 在启动前就被判死——**不是"时间不够"**：被取消的 fiber 不进事件循环调度，
     等任意时长 `started` 仍为 false（exp1/exp2 证伪）。这解释了初版"方法 A"
     （fork/sleep/interrupt 拆到独立 runPromise）为何 finalizer 不运行。
   - **`Effect.forkDaemon` 让子 fiber 脱离父 scope**，跨 runPromise 独立存活；且返回时子 fiber
     已同步执行到第一个异步挂起点（finalizer 已注册），可直接跨 runPromise interrupt 命中（exp4）。
   - **结论**：`Fiber.interrupt`、`Effect.race`、`Effect.timeout`、scope 关闭都可靠触发 finalizer
     （含嵌套 scope）。两种正确写法：①同 scope 内普通 fork + interrupt（exp5）；②`forkDaemon` 跨 runPromise + interrupt（exp4）。
   - MCP 异步外部取消用 `Effect.race(program, cancelSignal)` 最自然；
     长生命周期后台任务（如 watcher）用 `forkDaemon` 脱离请求 scope。

4. **两种 finalizer 语义需区分**：
   - `Effect.async` 返回值 finalizer：**只在取消时执行**（正常完成不执行）→ 适合 HTTP abort（成功读完 body 不 abort）。
   - `Effect.scoped + addFinalizer`：**成功与取消都执行** → 适合 Lease/资源释放，**不适合** abort（会破坏未读完的 response body）。

5. **`uninterruptible` 取消延迟与单次调用同阶**（符合 §8.5）：
   native=150ms/cancelAfter=30ms 下，bare cancelDelay=6ms（≈0.04×），uninterruptible=122ms（≈0.81×），比值 20.3×。
   bare 取消后底层 native 继续跑完（sequence 归还与使用重叠 = E19）；uninterruptible 等调用完成。

6. **scope 关闭取消 attached fiber 时执行其 finalizer**（无 Fiber 泄漏）；并发请求 scope 互不串扰。

### 设计探针问题验证结论

| 探针 | 结论 |
|---|---|
| **E13**（并发 dispose → Object is disposed） | ✅ 复现（BrokenPool）+ 解决（ModelPool 引用计数 + immediate）|
| **E17**（Effect 自有错误归并） | ✅ runAtSurface + mergeRuntimeError 单一归并点，TimeoutException→Transient / ParseError→ContractViolation |
| **E19**（tryPromise 取消后台继续） | ✅ uninterruptibleNative 解决，取消延迟与调用同阶 |
| **E10/E11/E20**（dispose 丢 promise / 重加载 / 监听器泄漏） | 由 ModelPool + Lease + Scope finalizer 统一解决（阶段 1 落地 ModelPool 后生效）；阶段 0 验证了机制 |

### 退出条件确认

- [x] 单一 Surface 边界无泄漏（P0.5：scope + forked fiber 全清理，并发隔离）
- [x] Lease 机制解决 E13（P0.6：BrokenPool 复现 + ModelPool 解决）
- [x] Native 取消不泄漏 sequence（P0.4：uninterruptible）
- [x] Schema 覆盖设计需求（P0.2：10 错误 + Contract + RunReport + 归并）

**结论：退出条件满足，建议进入阶段 1。**

### 对后续阶段的约束（必须传递）

1. **fork/scope 语义**：普通 `Effect.fork` 子 fiber 绑父 scope（父 scope 关闭即取消，未启动则直接判死、不进调度）；
   `Effect.forkDaemon` 子 fiber 脱离父 scope、跨 runPromise 存活，返回时已同步执行到挂起点（finalizer 已注册）。
   - 同一请求内管理子 fiber：普通 fork + interrupt 放同一 gen；
   - 跨请求/长生命周期后台任务（watcher 等）：`forkDaemon`；
   - MCP 异步外部取消：`Effect.race(program, cancelSignal)`。
   禁止把普通 fork 的 fork 与 cancel 拆到不同 `runPromise`（父 scope 提前关闭判死子 fiber）。
2. **abort 用 `Effect.async` 返回 finalizer**（只取消时执行）；Lease/资源释放用 `acquireRelease`（始终执行）。
3. **native adapter 每个粗粒度出口（embed/rerank/decode）逐个包 `uninterruptible`**，不依赖外层。
4. **错误归并只在 `runAtSurface` 单点**；内层步骤不得各自 catch 后分类。
5. **ModelPool 用引用计数 + immediate**（阶段 1），`noop` 用于远程后端，`retain` 留阶段 5。
6. RunReport 第一版 Schema（identity/timing/counts + error）在阶段 1 扩展 patches/bindings/resources/control/artifacts。

---

## 修订记录

- 2026-08-10：完成阶段 0 全部探针，填充基线数据与退出报告。
- 2026-08-11：修正"Fiber.interrupt 不触发 finalizer"误判——系 fork/interrupt 拆到独立 runPromise 的测试方法 bug（root scope 提前关闭中断未执行的 fiber）；用同一 gen 验证后 race/timeout/Fiber.interrupt 均可靠触发 finalizer。同步修正 `remote-backend` 测试、代码注释与退出报告。
- 2026-08-11（深化）：用 `scripts/evidence/260811-effect-fork-scope-finalizer.ts` 定位精确根因——普通 fork 子 fiber 绑父 scope，scope 关闭时未启动的 fiber 直接判死（不进调度，非时间问题）；补充 `Effect.forkDaemon`（脱离父 scope、跨 runPromise 存活、返回时已注册 finalizer）作为长生命周期任务工具。升级关键发现 #3 与约束 #1 至机制级。

---

## 总结

阶段 0 验证了 Effect 技术栈在内核重构中的可行性与风险边界。
核心结论是**退出条件满足**：单一 Surface 边界可靠、Lease 解决 E13、uninterruptible 解决 E19、
Schema 覆盖设计需求。值得记录的方法论教训：取消相关探针必须把 fiber 的 fork 与取消放在
**同一持续运行的 scope 内**，拆到独立 runPromise 会因 root scope 提前关闭而得到 false 阴性
（初版曾据此误判 `Fiber.interrupt` 不触发 finalizer，后用同一 gen 验证并修正）。
effect Surface 边界成本（< 0.005 ms）远小于模型调用（83 ms），不构性能顾虑。