# 260728-force-self-report

## 主题/需求

给 self-report mode 增加 force 模式：复用 advisor 模式的 forced 触发规则，在固定时机跳过 flash、直接把请求升级到 pro 模型回答；同时禁用粘连模式（sticky pro），并精简 flash 的升级提示词。

**核心流程（self-report + force 开启时）：**

```
Client 请求 → dispatch()
                │
                ├─ 解析 forcedRules (resolveForceAdvisorRules)
                ├─ detectForcedAdvisor(messages) 命中且规则启用？
                │     ├─ YES → dispatchDirectPro('forced', announce=rule)  ← 跳过 flash + 跳过 sticky
                │     │          └─ think 面板先注入: --- [proxy: forced escalate by rule "xxx"] ---
                │     └─ NO  → 走正常 flash/pro 流程（sticky 已禁用）
```

**背景：** self-report 模式当前依赖 flash **自愿**输出 `<<<NEEDS_PRO>>>` 标记来升级。和 advisor 模式遇到的问题同构——flash 这类小模型指令遵循弱，倾向于直接作答而不主动请求升级。advisor 模式已经用 forced 机制（`detectForcedAdvisor` + 预设 question）解决了「确定性触发」的问题，self-report 可以复用这套触发判断，只是触发后的动作不同。

**预期成果：**
- `mode: 'self-report' + forceAdvisor` 开启时，按 messages 形状确定性触发「直接走 pro」
- 复用 `detectForcedAdvisor` / `resolveForceAdvisorRules` / `isTriggerEnabled`，零新增触发逻辑
- forced 开启时 sticky pro 完全禁用
- 新增 `'forced'` 升级原因，便于遥测区分
- forced 触发时在 think 面板注入公告标记（`--- [proxy: forced escalate by rule "xxx"] ---`）
- flash contract 提示词大幅精简（去掉职责约束，保留基本用法）

**非目标：**
- 不改动 advisor 模式的 forced 实现（保持现状）
- 不新增配置项（复用 `escalateForceAdvisor`）

## 代码背景

### 相关文件

| 文件 | 说明 |
|------|------|
| `src/escalate/dispatcher.ts` | `dispatch()` 主入口（mode 分流 + sticky lookup）；`dispatchDirectPro*`（sticky pro hit 的直接 pro 路径）；`detectForcedAdvisor` / `resolveForceAdvisorRules` / `isTriggerEnabled`（forced 触发判断）|
| `src/escalate/contract.ts` | `escalationContract()` — flash/pro 的 tier 切换提示词（待精简）|
| `src/escalate/types.ts` | `EscalationReason` — 升级原因联合类型（待加 `'forced'`）|
| `src/escalate/__tests__/contract.spec.ts` | contract 断言（待更新）|
| `src/escalate/__tests__/dispatcher.spec.ts` | dispatcher 测试（待新增 forced self-report 用例）|

### 现有基础设施（复用）

| 能力 | 位置 | 复用方式 |
|------|------|----------|
| forced 触发判断（pre-request） | `detectForcedAdvisor(messages)` | 直接调用，返回 `user-turn` / `tool-error` / `tool-count` |
| 规则解析 | `resolveForceAdvisorRules(forceAdvisor)` | 直接调用 |
| 规则启用判定 | `isTriggerEnabled(trigger, rules)` | 直接调用 |
| 直接走 pro（含降级） | `dispatchDirectPro` / `dispatchDirectProNonStream` / `dispatchDirectProStream` | forced 命中时调用，pro 可自主 `<<<NEEDS_FLASH>>>` 降级 |

### 当前 dispatch 入口的 self-report 分支

```typescript
async dispatch(rawBody, isStream, clientHeaders, clientSignal) {
  if (this.config.mode === 'advisor') { ... }       // advisor 分支（已有 forced）

  // Sticky pro lookup（仅 self-report）
  if (this.stickyStore) {
    const msgs = extractMessages(rawBody)
    if (msgs && this.stickyStore.lookup(msgs) === 'pro') {
      return this.dispatchDirectPro(rawBody, isStream, clientHeaders, clientSignal)
    }
  }

  return isStream ? this.dispatchStream(...) : this.dispatchNonStream(...)
}
```

## 运行观测

### self-report 模式下 flash 极少主动升级

**现象：** 与 advisor 模式同类问题。self-report 模式下，flash 倾向于：
- 直接给出答案（即使需求模糊或需要权衡）
- 工具报错后自行重试，不请求升级
- 遇到复杂推理直接「猜」一个答案

调整 `escalationContract()` 的 flash 文案（5 类场景 + Escalate EARLY）对 flash 的自愿升级率提升有限——和 advisor 模式调 `advisorToolDefinition.description` 无效是同一个根因：**tool/prompt description 是软约束，flash 指令遵循能力弱**。

**结论：** 依赖 flash 自愿输出 `<<<NEEDS_PRO>>>` 的方案在 flash 上不可靠，需要 proxy 层的确定性触发（与 advisor 的 forced 机制同构）。

## 归因分析

### 为什么 self-report 可以直接复用 advisor 的 forced 触发判断

`detectForcedAdvisor(messages)` 是**纯函数**，只看 messages 形状（末尾 user 纯文本 / 末尾 tool_result 是否 error / 真实 tool_use 计数），不依赖任何 advisor 专有概念（advisor tool、tool_result 构造等）。它的语义是「这个请求是否处于需要强模型介入的时机」，与触发后做什么无关。

因此触发判断 100% 复用，只是**触发后的动作分叉**：

| mode | forced 触发后 |
|------|-------------|
| advisor | 伪造 advisor tool_call → pro 给 flash 建议 → flash 综合（现有，不动）|
| self-report | 跳过 flash，直接走 pro（新增）|

### 为什么 self-report 的 forced 是「直接走 pro」而非「伪造 NEEDS_PRO」

self-report 模式的语义就是「flash 不行就让 pro 直接答」。forced 触发意味着 proxy 已经判定「这个时机需要 pro」，直接把请求发给 pro 即可，不需要再走一次 flash 往返（flash 输出标记 → 检测 → 切 pro）。`dispatchDirectPro`（当前 sticky pro hit 走的路径）恰好就是这个语义。

### task-done 规则的判定时机与适用性

`detectForcedAdvisor` 只做 **pre-request** 判定（`user-turn` / `tool-error` / `tool-count`）。`task-done` 是 **post-response** 判定——flash 答完且响应不含 `tool_use` 时触发。

self-report 模式虽然是单次请求处理（无 flash 循环），但 proxy 在 flash 响应返回后、返回客户端前有一个判定窗口，可以在此实现 task-done：flash 答完无工具 → 走 pro 重答。详见决策 7。

**与 pre-request 规则互斥：** pre-request 规则命中时直接走 pro（跳过 flash），不会到达 task-done 阶段。task-done 仅在 pre-request 未命中、走了 flash、flash 答完无 tool_use 时触发。两者无重复。

## 关键决策

### 决策 1：触发后动作 — 复用 `dispatchDirectPro`，允许 pro 降级

forced 命中 = 跳过 flash 直接走 pro，复用 `dispatchDirectPro`（sticky pro hit 路径）：
- pro 成功 → 返回 pro 答案
- pro 输出 `<<<NEEDS_FLASH>>>` → **允许自主降级**回 flash（保持与 sticky pro 路径对称）

**为什么允许降级：** forced 只管「flash → pro」这一步的确定性触发；pro 看到任务后发现其实简单，自主降级是合理的（例如 tool-count 触发了，但 pro 判断当前方向已经没问题）。forced 不等于「pro 必答」。

**改动面极小：** `dispatchDirectPro` 已含完整的 pro 调用 + 降级 + 流式 peek 逻辑，forced 场景下 `stickyStore?.clear()` 是 no-op（forced 不 store），无需改造内部逻辑，只需透传一个 reason。

### 决策 2：新增 `'forced'` reason

复用 `dispatchDirectPro` 时，pro 成功的 reason 当前硬编码为 `'passthrough'`。forced 场景下用 `'passthrough'` 语义不准（无法区分 sticky hit 和 forced hit）。

- `EscalationReason` 新增 `'forced'`
- 给 `dispatchDirectPro` / `dispatchDirectProNonStream` / `dispatchDirectProStream` 加可选参数 `proReason: EscalationReason = 'passthrough'`
  - sticky pro hit 调用：传 `'passthrough'`（默认，行为不变）
  - forced 调用：传 `'forced'`
- 降级路径的 reason 仍为 `'downgrade'`，错误仍为 `'error'`（与 forced/非 forced 无关）

### 决策 3：禁用 sticky pro — 构造函数层面让 stickyStore = null

**为什么禁用：**
1. forced 是**确定性**触发（每轮按 messages 形状判），sticky 是**概率性**优化（记忆升级避免重复 flash 往返），两者语义互斥
2. forced 升级若被 `storeUpgrade` 记忆，会让后续**不该**升级的请求也跳过 flash，破坏「每轮按规则判」的语义
3. forced 开启意味着用户想要「纯规则驱动」，不想要「记忆」介入

**实现（最干净的方式）：** 构造函数里判断 forced 开启 + self-report 模式时，直接不创建 `StickyStore`：

```typescript
const forcedActive = this.config.mode === 'self-report'
  && resolveForceAdvisorRules(this.config.forceAdvisor) !== false
this.stickyStore = this.config.stickyProTtlMs > 0 && !forcedActive
  ? new StickyStore({ ttlMs: this.config.stickyProTtlMs })
  : null
```

这样 `dispatch()` 里的 sticky lookup、`dispatchNonStream/Stream` 里的 `storeUpgrade`/`clear` 全部因 `stickyStore === null` 自然失效，**无需逐处加判断**。advisor 模式不受影响（advisor 本来就不走 sticky）。

### 决策 4：配置复用 `escalateForceAdvisor`，不新增配置项

`forceAdvisor` 名字虽是 advisor 视角的历史遗留，但：
- 规则名、解析函数、触发判断 100% 复用，零迁移成本
- 只需更新 `types.ts` / `config/metadata.ts` 的文档注释，注明 self-report 模式下也生效

两种生效组合：
- `mode: 'advisor' + forceAdvisor` → forced advisor 预咨询（现有）
- `mode: 'self-report' + forceAdvisor` → forced 直接走 pro（新增）

### 决策 5：精简 flash contract 提示词

**动机：** 有了 forced 确定性触发后，flash 的自愿升级不再是主路径（升级主要由 forced 规则驱动）。flash contract 不需要再用 5 类场景 + Escalate EARLY 去强引导，这些职责约束反而占大量 system prompt token（且对 flash 的指令遵循收效甚微）。

**精简策略 — 只保留基本用法：**
- 保留：marker 是什么、两种格式（裸标记 / 带原因）、必须是 ENTIRE response、`<<<NEEDS_FLASH>>>` 不适用
- 去掉：「When to escalate」5 类场景（AMBIGUOUS / MULTIPLE OPTIONS / TOOL CALL FAILURE / STUCK / COMPLEX）
- 去掉：「Escalate EARLY, not as a last resort」整段职责约束

flash 仍然**可以**自愿输出 `<<<NEEDS_PRO>>>`（self-report 的核心能力保留），只是不再被强引导去主动判断场景——升级时机交给 forced 规则确定性兜底。

**pro contract 同步精简：** 去掉「Use sparingly」「When in doubt, deliver the answer here」等职责约束，保留降级 marker 的基本用法。

### 决策 6：forced 标记注入到 think 面板

**动机：** forced 直接走 pro（跳过 flash），用户在客户端看不到「为什么没走 flash、是谁触发的」。需要在 pro 的 think 响应前注入一个公告标记，说明是哪条 forced 规则触发的升级，让用户在 think 面板一眼看到原因。

**标记文案：**
```
--- [proxy: forced escalate by rule "<rule-type>" — flash skipped, direct pro] ---
```
- `rule-type` = `trigger.type`（`user-turn` / `tool-error` / `tool-count`）
- 格式符合 `--- [proxy: ...] ---`，**自动被 `stripProxySwitchMarkersFromThinking` strip**（正则 `/---\s*\[proxy:[\s\S]*?\]\s*---/g`，见 bug 14 修复），下一轮回放给上游时不会残留，不会导致模型仿写

**注入方式（独立 thinking block，不与 pro thinking 融合）：**

| 路径 | 注入方式 |
|------|---------|
| 流式 | 合成 `message_start`（`buildMessageStartEvent`）→ forced 标记 thinking block（独立 start/delta/stop）→ `peekTierStream(swallowMessageStart: true)` 透传 pro stream |
| 非流式 | pro 响应解析后，在 content blocks 数组头部插入 `{type:'thinking', thinking: 标记}`，重新序列化 |

**为什么用独立 thinking block 而非融合：**
1. forced 没有 flash thinking（直接走 pro），不需要和 flash thinking 融合（与 v15 flash→pro 升级场景不同）
2. 公告（proxy 机制说明）和推理（pro 实际内容）性质不同，独立 block 更清晰，用户明确区分「为什么走了 pro」和「pro 的推理」
3. 实现简单——复用现有 `buildThinkingBlockBytes`（流式合成 start/delta/stop）和 `buildMessageStartEvent` 模式，无需改造 `peekTierStream` 的融合参数

**参数传递：** `dispatchDirectPro` 的 opts 加 `announce?: string`：
- forced 调用：传标记文案
- sticky pro hit 调用：不传（不注入标记，行为不变）

**流式 message_start 处理：** forced 场景下标记注入在 pro stream 之前，必须先合成 `message_start`（否则 content_block 出现在 message_start 之前违规），然后 `peekTierStream(swallowMessageStart: true)` 吞掉 pro 自带的 `message_start`。这与 advisor forced 的 message_start 合成（260630 决策 5）完全同构。sticky pro hit 路径不注入标记，继续用 pro 自带的 `message_start`（`swallowMessageStart` 默认 false）。

### 决策 7：task-done 规则 — post-flash pro 重答（pro 响应作为 text_delta 追加）

**语义：** flash 答完（无 `NEEDS_PRO` 无 `tool_use`）→ 走 pro 重答 → pro 的响应作为 `text_delta` 追加在 flash 响应后面。task-done 是 post-response 规则，每请求至多一次（`taskDoneTriggered` 标志）。

**flash content 处理（核心设计）：**

| 路径 | flash content 处理 | pro 响应处理 |
|------|-------------------|-------------|
| 非流式 | flash 响应丢弃（buffer 中未发送） | 返回 pro 的完整响应（content blocks 原样） |
| 流式 | flash 全透传（thinking + text 实时），**零 TTFB 影响** | 吞掉 flash 的 `message_delta`+`message_stop` → 新开 text block 追加 pro 内容 |

**流式 pro 追加方式（方案 B）：**

```
客户端流:
  flash thinking(实时) → flash text(实时) → [吞掉 message_delta+message_stop]
    → 新 text block: --- [proxy: forced escalate by rule "task-done"] ---
                     + pro 的所有 content（thinking+text 统一重写为 text_delta）
    → message_delta + message_stop（终止）
```

- flash 的 thinking + text **正常实时透传**，TTFB 零影响（不缓冲 flash 任何内容）
- 吞掉 flash 的终止事件（`message_delta` + `message_stop`），否则客户端误判流结束
- 新开一个 text block：开头是 task-done 标记（`text_delta`），随后是 pro 的全部 content（`thinking_delta` 和 `text_delta` 统一重写为 `text_delta`），最后 `content_block_stop`
- 发 `message_delta` + `message_stop` 终止客户端流

**为什么 pro 的响应统一作为 text_delta：**
- text 面板是一段连续文本（flash 答案 + 标记 + pro 推理 + pro 答案），用户看到 pro 的完整重答过程
- 避免新开 thinking + text 两个 block 的复杂 index 管理
- 实现简洁：类似 `streamProAsReasoning` 的反向（把 pro 的 `thinking_delta` + `text_delta` 统一重写为 `text_delta`，追加到新 block）

**peekTierStream 改造（3 处）：**
1. 新增选项 `swallowTermination?: boolean`：peeking + passthrough 模式下吞掉 `message_delta` + `message_stop`（不转发），并提取 `stopReason` 供非 task-done 时补发
2. 追踪 `hadToolUse: boolean`：在 `content_block_start(tool_use)` 时置 true（peeking + passthrough 都要检测）
3. 返回值扩展：`{ outcome: 'done'; hadToolUse?: boolean; stopReason?: string }`

**dispatchStream 的 task-done 判定（flash 正常结束时）：**
```
flashResult = peekTierStream(..., { swallowTermination: taskDoneEnabled })
if (flashResult.outcome === 'done') {
  if (taskDoneEnabled && !flashResult.hadToolUse && !taskDoneTriggered) {
    // task-done: 追加 pro
  } else {
    // 非 task-done: 补发被吞的终止事件（用 stopReason 合成） + close
  }
}
```

**成本：** flash + pro 两次调用。仅任务结束（flash 无 tool_use）时触发，agentic 循环中频率低。用户接受双倍成本换取 pro 的权威复核。

**标记文案：** `--- [proxy: forced escalate by rule "task-done" — pro reanswering] ---`（作为新 text block 的首个 `text_delta`）。格式符合 `--- [proxy: ...] ---`，自动被 `stripProxySwitchMarkersFromText` strip（防止回放仿写）。

## 实施计划

- [x] **阶段 1：types**
  - `src/escalate/types.ts` — `EscalationReason` 加 `'forced'`
- [x] **阶段 2：dispatcher 核心**
  - `dispatchDirectPro` / `dispatchDirectProNonStream` / `dispatchDirectProStream` 加 `opts?: { proReason?: EscalationReason; announce?: string }` 参数
    - pro 成功路径用 `proReason`（默认 `'passthrough'`）
    - `announce` 存在时注入 forced 标记 thinking block
  - 构造函数：forced 开启 + self-report 时 `stickyStore = null`
  - `dispatch()` 入口：self-report 分支、sticky lookup 之前，插入 forced 判定，命中走 `dispatchDirectPro(..., { proReason:'forced', announce })`
  - 流式 `dispatchDirectProStream`：announce 时合成 `message_start` + 标记 block + `peekTierStream(swallowMessageStart: true)`
  - 非流式 `dispatchDirectProNonStream`：announce 时 content blocks 头部插入 thinking block
- [x] **阶段 2b：task-done 规则（post-flash pro 重答）**
  - `peekTierStream` 改造：加 `swallowTermination` 选项（吞 `message_delta`+`message_stop`，提取 `stopReason`）+ 追踪 `hadToolUse` + 返回值扩展
  - `dispatchNonStream`：flash 答完无 NEEDS_PRO 时，判定 task-done（无 tool_use + 规则启用 + 未触发）→ 走 pro 重答，返回 pro 响应
  - `dispatchStream`：flash 正常结束时判定 task-done → 吞终止事件 → 新 text block 追加标记 + pro 内容（全重写 text_delta）→ 发终止事件
  - 新增辅助函数：`injectForcedAnnounceNonStream` + `streamProAsText`（pro stream 重写为 text_delta）
- [x] **阶段 3：contract 精简**
  - `src/escalate/contract.ts` — 精简 flash contract（去 5 类场景 + Escalate EARLY）+ pro contract（去职责约束），统一标题为 'Tier switching instruction'
- [x] **阶段 4：测试**
  - `contract.spec.ts` — 更新 flash contract 断言（去掉场景类断言，保留用法断言）
  - `dispatcher.spec.ts` — 新增 9 个 forced self-report 用例
- [x] **阶段 5：配置文档**
  - `types.ts` / `src/commands/config/metadata.ts` — 更新 `forceAdvisor` 注释，注明 self-report 也生效

## 实施记录

### 2026-07-28 — 全部 5 个阶段实施完成

**改动文件清单：**

| 文件 | 操作 | 说明 |
|------|------|------|
| `src/escalate/types.ts` | 修改 | `EscalationReason` 加 `'forced'`；`forceAdvisor` 注释更新（两模式生效）|
| `src/escalate/contract.ts` | 修改 | flash/pro contract 大幅精简——去掉 5 类升级场景、Escalate EARLY、Use sparingly 等职责约束，只保留 marker 基本用法 |
| `src/escalate/dispatcher.ts` | 修改 | 构造函数 forced 禁用 sticky；dispatch 入口 forced 判定；dispatchDirectPro 系列加 opts；peekTierStream 加 swallowTermination/hadToolUse/stopReason；dispatchNonStream/Stream 集成 task-done；新增 `injectForcedAnnounceNonStream` + `streamProAsText` |
| `src/commands/config/metadata.ts` | 修改 | `escalateForceAdvisor` 描述更新 |
| `src/escalate/__tests__/contract.spec.ts` | 修改 | 断言适配精简后的文案（'Tier switching instruction'）|
| `src/escalate/__tests__/dispatcher.spec.ts` | 修改 | 6 处旧文案断言更新 + 新增 9 个 forced self-report 测试 |
| `src/escalate/__tests__/e2e.spec.ts` | 修改 | 2 处旧文案断言更新 |

**验证结果：**
- type-check：0 错误
- escalate 全套 7 文件 / 232 测试通过（原 223 + 新增 9），零回归

**新增测试（9 个）：**
- pre-request forced: user-turn 非流式（direct pro + announce thinking block）/ tool-error 非流式 / 未命中走 flash / user-turn 流式（single message_start + think 面板标记）
- sticky 禁用：forced 开启 + stickyProTtlMs > 0 时 stickyStore=null（行为验证）
- task-done: 非流式 pro 重答 / 非流式 flash 有 tool_use 不触发 / 流式 flash 透传 + pro 追加 text_delta / 流式 flash 有 tool_use 不触发

## 修订记录

### 2026-07-28 — task-done 流式最终方案：pro thinking+text 重写为 text_delta，tool_use 透传

**问题演进：** task-done 流式的 pro 内容处理经过三次迭代：
1. 初版 `streamProAsText`：所有内容（含 tool_use）重写为 text_delta → tool_use 被吞
2. 改 `peekTierStream` 透明透传 → tool_use 正常，但 pro thinking 变成 thinking_delta（think 面板），用户要的是 text_delta
3. **最终方案** `streamProAsTextWithTools`：pro 的 thinking_delta + text_delta 统一重写为 text_delta（追加到标记后的 text block），tool_use 关闭 text block 后透传为独立 block

**实现：**
- 新增 `streamProAsTextWithTools(reader, controller, textBlockIndex, rewriter)`
- 跳过所有 pro `event:` 行，每个转发事件重新合成为完整 SSE 帧（避免孤立行）
- `thinking_delta` / `text_delta` → 重写为 `text_delta`（textBlockIndex）
- `content_block_start(tool_use)` → 关闭 text block + 透传 tool_use（新 index 走 rewriter）
- `input_json_delta` → 透传到 tool_use block
- `message_delta` → 提取 `stopReason`，done 时合成终止事件
- done → 关闭 text block（如果还开着）+ 发 `message_delta(stopReason)` + `message_stop`

**客户端流结构（最终）：**
```
flash thinking(0) → flash text(1) → [吞终止事件]
  → text(2): [forced 标记] + pro thinking + pro text（全 text_delta）
  → [如果有 tool_use] tool_use(3): 透传
  → message_delta + message_stop
```

**验证：** 测试断言 `parseSse(acc).content` 包含 pro thinking（`content.toContain('pro think')`），`thinking` 不包含（`thinking.not.toContain('pro think')`）。escalate 全套 234 测试通过。

### 2026-07-28 — task-done 流式：终止事件 event: 行泄漏 + thinking stop 顺序错乱

**问题（真实抓包）：** task-done 流式路径抓包发现两个 bug：
1. **孤立 `event:` 行泄漏** — flash 的 `message_delta`/`message_stop` 的 `event:` 行被转发，但 `data:` 行被吞，客户端看到孤立的 `event: message_delta` / `event: message_stop`（无 data 行），解析混乱
2. **thinking stop 排到终止事件之后** — `swallowThinkingStop` 缓冲的 thinking stop 在 reader done 时才 flush，排到了 text stop 和终止事件之后（应在 text 之前）

**根因：**
1. `peekTierStream` 的 passthrough + peeking 模式下，`swallowTermination` 只吞了 `data:` 行（走 `if (line.anthropicEvent)` 分支），`event:` 行走 `else` 分支被 `controller.enqueue(line.bytes)` 转发了
2. `flushTextBlock()` 只 flush text buffer，不 flush 先前缓冲的 `pendingThinkingStopBytes`（thinking stop 在 SSE 顺序中先于 text start，但 flush 时排在后面）

**修复（3 处）：**
1. `flushTextBlock()` 里**先 flush `pendingThinkingStopBytes`**，再 flush text block——保证 thinking stop 在 text 之前
2. **passthrough 模式**：循环开头检查 `swallowTermination && line.isEvent && eventType ∈ {message_delta, message_stop}`，吞掉 event: 行
3. **peeking 模式** non-data 行处理：同样检查并吞掉终止事件的 event: 行（与 swallowMessageStart 检查对称）

**验证：** 新增测试 `task-done (stream): no orphan event: lines, thinking stop precedes marker`——模拟真实上游形态（flash thinking + text + 终止），断言①无孤立 event: 行（每个 event: 紧跟 data:）②thinking stop 在 forced 标记之前 ③message_stop 仅 1 次。escalate 全套 7 文件 / 234 测试通过。

### 2026-07-28 — task-done 流式路径：pro tool_use 透传（不再重写为 text_delta）

**问题：** 初版 task-done 流式用 `streamProAsText` 把 pro 的所有内容（含 tool_use）重写为 text_delta，导致 pro 的 tool_call 被吞掉——客户端看不到 pro 要调工具，agentic 流程中断。

**修复：**
- 标记改为独立 text block（开 + delta + **关**），不再保持开启等 pro 内容追加
- pro stream 改用 `peekTierStream(swallowMessageStart: true)` 透明透传——thinking/text/tool_use 都保持原样到达客户端，index 走 rewriter 连续递增
- pro 降级（NEEDS_FLASH）时走 flash retry（复用现有降级路径）
- 删除 `streamProAsText`（不再使用）

**效果：** pro 的 tool_use 正常透传，客户端能执行 pro 请求的工具调用。pro 的 thinking 在 think 面板，pro 的 text 在 text 面板（追加在 flash text 后），结构清晰。

**改动文件：**
- `src/escalate/dispatcher.ts` — task-done 流式路径重写 + 删除 streamProAsText
- `src/escalate/__tests__/dispatcher.spec.ts` — 新增 tool_use 透传测试

**验证：** escalate 全套 7 文件 / 233 测试通过（+1 新增），零回归。

### 2026-07-28 — forced pro 接管模式（取代直接转发 rawBody，已实施）

**问题（实测发现两个痛点）：**
1. **pro 顺着 flash 思路走** — pre-request forced 命中后 `dispatchDirectPro` 直接转发 rawBody（`buildProBody` 只 inject contract + force model，messages 原封不动）。pro 看到的是 flash 已经建立的完整对话历史（thinking + tool_use + tool_result），默认自己是「接续者」，顺延 flash 方向，切换到 pro 没有发挥独立判断的作用
2. **task-done 无法收敛** — task-done 走 pro 时 `buildProBody` 保留了全部客户端 tools。pro 输出 tool_use → 客户端执行 → tool_result 回来 → `detectForcedAdvisor` 判定非 error + count 未到阈值 → pre-request 不命中 → 走 flash → flash 看 pro 的 tool_use 继续推进 → flash 答完又触发 task-done → 死循环

**根因：** self-report 的 forced 路径缺少「角色 framing」。对比 advisor 模式的 `buildProAdvisorBody`（`dispatcher.ts:821`）做了两件关键事：① 伪造一条 user message 给 pro 定位角色（`buildForcedAdvisorPromptByType`，`dispatcher.ts:327`）；② strip 所有客户端 tools 只留 no-op `finish`。pro 的角色被锁死成「评论者」。而 self-report 的 `buildProBody`（`dispatcher.ts:781`）两件事都没做——pro 角色完全由 flash 的对话历史塑造。

**新设计：forced pro 接管（两路径统一）**

两个 forced 路径统一为「pro 接管者 + 保留客户端 tools + 独立 framing 引导」。

**framing 文案独立于 advisor** — 初版复用 advisor 的 `buildForcedAdvisorPromptByType`，但实测发现 advisor 文案说「give flash guidance」导致 pro 给完建议就停下（无 tool_use → 客户端误判任务结束）。改为独立的 `buildForcedSelfReportPromptByType`，角色定位是「接管者直接执行」而非「顾问给建议」：

| trigger | advisor（给 flash 建议） | self-report（接管者直接执行） |
|---------|------------------------|------------------------------|
| user-turn | "give flash concise actionable guidance" | "make your own judgment... then execute directly with the available tools" |
| tool-error | "Help flash understand the root cause" | "Diagnose... and fix it — do not merely describe the problem" |
| tool-count | "Evaluate whether the current approach is on track" | "Correct course if needed, then keep executing" |
| task-done | "Verify whether the task is fully complete" | "If complete, confirm concisely. If something is missing or wrong, fix it directly" |

标记前缀 `[Forced takeover —`（vs advisor 的 `[Forced advisor —`），遥测可区分。

| 路径 | pro 收到的额外 messages（追加在 rawBody.messages 末尾） |
|------|------------------------------------------------------|
| pre-request (user-turn/tool-error/tool-count) | `[buildForcedSelfReportPromptByType(trigger)]` |
| task-done | `[flash 的 assistant msg(thinking block + text block), buildForcedSelfReportPromptByType({type:'task-done'})]` |

**为什么保留 tools 不会死循环：**
- framing 让 pro 的默认偏向是「确认收尾」——flash 已选择输出文本而非调工具，pro 需充分理由才推翻
- 即使 pro 决定继续调工具，是**独立判断后的主动选择**（基于「任务确实没完成」），而非被 flash 剧情绑架的惯性接续

**实现要点：**

1. **新增 `buildForcedProBody(rawBody, prependMessages)`** — 统一的 forced pro body 构造：保留客户端 tools + inject pro contract + messages 末尾追加 prependMessages

2. **新增 `buildForcedSelfReportPromptByType(type, question)`** — self-report 专用 framing 构造，角色是「接管者直接执行」。advisor 的 `buildForcedAdvisorPromptByType` 保持不变

3. **task-done 的 flash assistant message 构造** — thinking 保留为 `type:'thinking'` block（含 signature），text 保留为 `type:'text'` block，两者分开填充：
   - 非流式 `buildFlashAssistantMessage`：直接保留原始 content blocks（thinking block 含 signature 原样传）
   - 流式 `buildFlashAssistantMessageFromAccumulated`：从累积的 thinking 文本 + signature_delta 构造 thinking block
   - **signature 收集**：`peekTierStream` 在 peeking + passthrough 两处检测 `signature_delta` 事件并拼出完整 signature

4. **`peekTierStream` 返回值扩展** — 加 `flashThinking` / `flashThinkingSignature` / `flashText`（swallowTermination 时返回）

5. **`AnthropicContentBlock` 类型** — 加 `signature?: string` 字段

**改动范围（预估）：**
- `src/escalate/dispatcher.ts` — 新增 `buildForcedProBody` + `buildForcedSelfReportPromptByType`；`dispatch()` 入口 forced 分支改用 `buildForcedProBody`；`dispatchDirectProNonStream/Stream` forced 路径改用 `buildForcedProBody`；`dispatchNonStream/Stream` task-done 路径改用 `buildForcedProBody` + 构造 flashAssistantMsg；`peekTierStream` 累积 `flashThinkingAcc`/`flashThinkingSig`/`flashTextAcc`（peeking + passthrough）+ 返回值扩展
- `src/escalate/anthropic-protocol.ts` — `AnthropicContentBlock` 加 `signature` 字段
- `src/escalate/__tests__/dispatcher.spec.ts` — forced 用例更新（断言 pro 收到 framing user message）；task-done 用例更新（断言 pro 收到 flash assistant msg + task-done framing）

**状态：已实施。**

**改动文件清单：**

| 文件 | 操作 | 说明 |
|------|------|------|
| `src/escalate/dispatcher.ts` | 修改 | 新增 `buildFlashAssistantMessage`（非流式，保留原始 thinking block 含 signature）+ `buildFlashAssistantMessageFromAccumulated`（流式，从累积 thinking 文本 + signature_delta 构造 thinking block）+ `buildForcedSelfReportPromptByType`（self-report 专用 framing，角色是接管者直接执行）；新增 `buildForcedProBody` 方法；`dispatchDirectPro` 系列 opts 加 `prependMessages`；`dispatch()` 入口传 `buildForcedSelfReportPromptByType`；非流式/流式 task-done 构造 flashAssistantMsg（thinking block + text block 分开）+ framing；`peekTierStream` 累积 `flashThinkingAcc`/`flashThinkingSig`/`flashTextAcc`（peeking + passthrough + signature_delta 收集）+ 返回值扩展 `flashThinking`/`flashThinkingSignature`/`flashText` |
| `src/escalate/anthropic-protocol.ts` | 修改 | `AnthropicContentBlock` 加 `signature?: string` 字段 |
| `src/escalate/__tests__/dispatcher.spec.ts` | 修改 | 新增 3 个 forced pro takeover 测试 |

**验证结果：**
- type-check：0 错误
- escalate 全套 7 文件 / 239 测试通过（原 236 + 新增 3），零回归

**新增测试（3 个）：**
- pre-request (non-stream)：pro body 末尾包含 forced-takeover framing message（`Forced takeover` + `用户指令的核心需求`）+ 客户端 tools 保留
- task-done (non-stream)：pro body 包含 flash assistant msg（answer text）+ task-done framing（`Forced takeover` + `任务完成了吗`）+ 客户端 tools 保留
- task-done (stream)：pro body 包含 flash think+text（累积）+ task-done framing + 客户端 tools 保留

## 总结

**核心成果：**
1. **forced self-report** — 复用 advisor 的 `detectForcedAdvisor` 触发判断，self-report 模式下命中规则直接走 pro（跳过 flash），复用 `dispatchDirectPro` 含降级能力
2. **task-done 规则** — flash 答完无 tool_use 时 pro 重答。非流式丢弃 flash 响应返回 pro；流式 flash 全透传（零 TTFB 影响）+ pro 作为 text_delta 追加到新 text block
3. **sticky 自动禁用** — forced 开启 + self-report 模式时构造函数层面 `stickyStore = null`，所有 sticky 操作自然失效
4. **forced 标记注入** — pre-request 规则在 think 面板注入 `--- [proxy: forced escalate by rule "xxx"] ---`（thinking block），task-done 在 text 面板注入（text block）。格式自动被 `stripProxySwitchMarkersFromThinking/Text` strip
5. **contract 精简** — flash/pro 提示词去掉职责约束（5 类场景、Escalate EARLY、Use sparingly），只保留 marker 基本用法。升级时机交给 forced 规则确定性兑底

**设计要点回顾：**
- peekTierStream 的 `swallowTermination` 选项让 task-done 流式路径能吞掉 flash 的终止事件、追加 pro 子流
- `streamProAsText` 跳过所有 pro `event:` 行、重写每个 delta 为完整 SSE 事件，避免孤立 event: 行
- task-done 与 pre-request 规则互斥：pre-request 命中时跳过 flash，不会到达 task-done 阶段
- `'forced'` reason 区分 sticky hit（`'passthrough'`）和 forced hit，便于遥测
