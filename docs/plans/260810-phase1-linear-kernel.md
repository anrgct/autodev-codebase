# 260810-phase1-linear-kernel

> 类型：Task Doc - 阶段 1  
> 日期：2026-08-10  
> 状态：待开始  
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
- `search.default` Plan（含 `hit.rerank` 与 `hit.spanScore`）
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

_待补充：引用阶段 0 基线数据，记录阶段 1 实测对比_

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

---

## 实施计划

### 核心内核
- [ ] 实现 Step、Sequence、Builder、Registry
- [ ] 实现 PlanCompiler 与 Fold
- [ ] 固化 `Step` / `Pipe` 签名，`reads`、`focus` 占位为空
- [ ] 建立 `platform/node` 与 Surface 组合根，新代码不得依赖 `IPlatformDependencies`

### 能力与资源
- [ ] 实现 Capability、Role、Profile、BackendRegistry
- [ ] 实现 ModelPool（`noop`/`immediate`）与 Lease

### 后端迁移（查询侧）
- [ ] 迁移 EmbedQuery 后端
- [ ] 迁移 Store 读路径
- [ ] 迁移 Rerank 后端

### 搜索 Plan
- [ ] 迁移 `search.default` Plan
- [ ] 实现最小 patch（`remove`/`replace`/`insertAfter`/`setParams`）

### 观测与验收
- [ ] 实现 RunReport 与 `--explain`
- [ ] 验收场景 A、B、D、F、G
- [ ] 端到端跑通默认搜索
- [ ] 保留旧路径作对照（索引仍由旧 Orchestrator 构建，本阶段搜索读取其产出的索引）

---

## 实施记录

_待补充_

---

## 修订记录

_待补充_

---

## 总结

_阶段 1 完成后补充_
