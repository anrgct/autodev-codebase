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
- `Pipe` 与 `Stream<FileEvent>` 契约，流式尾部融合与背压
- 索引侧后端迁移（EmbedIndex、Store 写路径）
- 窄服务替代宽 `IFileSystem`/`IWorkspace`
- 全局状态拆分（Store 元数据、RunReport、进度事件）

**完成标准**：场景 E 可验证；build/watch 可独立启停；仅查询不会构造扫描器或 watcher；索引端到端能跑通。

---

## 代码背景

### 现有实现

- `src/code-index/orchestrator.ts` - 索引构建与监听绑定
- `src/code-index/state-manager.ts` - 全局错误状态
- `src/abstractions/workspace.ts` - 宽接口（multi-root、findFiles、IgnoreService getter）

### 新建/重构模块

```
src2/
├── ops/
│   └── corpus/        # enumerate / watch 步骤（输出 Stream<FileEvent>）
├── plans/
│   ├── index.build.ts
│   └── index.watch.ts
├── platform/node/
│   ├── watch.ts       # scoped 事件流
│   └── ignore.ts      # 独立 IgnoreService
└── workspace/
    └── context.ts     # WorkspaceContext（最小化）
```

---

## 运行观测

_待补充：记录索引吞吐、监听响应延迟_

---

## 归因分析

_待补充：映射设计文档 §1.2、§1.6 问题_

---

## 关键决策

### D13: 构建/监听/查询独立启停（设计 §2.4 CR-S13）

三种活动不互为隐式副作用。

### D16: 窄端口取代平台镜像层（设计 §2.7、§14.1）

删除虚假的多平台抽象，只在真正发生 Node 副作用处建立窄服务。

### D18: `Stream<T>` 是一等契约（设计 §4.3.1、§5.2）

索引与监听是流式领域，`Pipe` 与 `Step` 并列，单值签名无法表达背压。

---

## 实施计划

### Pipe 与流式契约
- [ ] 落实 `Pipe` 签名与 `Stream<FileEvent>` 契约
- [ ] 实现 enumerate / watch 后的共享尾部（parse → chunk → embed → store）
- [ ] 实现融合、背压与流式报告采样

### 索引侧后端
- [ ] 迁移 EmbedIndex 后端
- [ ] 迁移 Store 写路径

### Plan 解耦
- [ ] 实现 `index.build` Plan
- [ ] 实现 `index.watch` Plan
- [ ] 确保 `search.*` 不隐式触发索引

### 平台重构
- [ ] 删除新路径对 `IFileSystem`/`IWorkspace` 的依赖
- [ ] 建立窄服务（文件、watch、ignore）
- [ ] 重构 WorkspaceContext（最小化）

### 状态拆分
- [ ] Store 元数据独立
- [ ] RunReport 独立
- [ ] 进度事件独立

---

## 实施记录

_待补充_

---

## 修订记录

_待补充_

---

## 总结

_阶段 2 完成后补充_
