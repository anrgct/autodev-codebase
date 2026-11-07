# 261107-remove-llamacpp-patch-and-drop-qrranker

## 主题/需求

把 llamacpp 相关能力收敛回**官方版**：移除对 `@realtimex/node-llama-cpp` 的 JS/C++ 双层补丁，移除效果不佳的 `qrranker` 与 `semantic-highlight`，并把 node-llama-cpp 升级到能与最新 llama.cpp 对齐的版本。

**核心问题：** 砍掉 `qrranker` + `semantic-highlight` 之后，是否可以直接用官方 node-llama-cpp，不再维护任何补丁？

**调查结论（一句话）：** **不能只砍这两个。** 这两个功能只占补丁的一半；C++ 层的 `embd_layer`（中间层 embedding）仍被 `llamacpp-llm` / `llm2vec` 两个 embedder 使用，JS 层的 `LlamaRankingContext` 两分类修复仍被**当前默认 reranker**（Qwen3-Reranker-0.6B）使用。要达到"零补丁"，需要连带移除 `llamacpp-llm` + `llm2vec`，并给 reranker 换一条不依赖补丁的路径。

**定稿方向（2026-11-07）：** 走**零补丁**路线 —— 移除 `qrranker` / `semantic-highlight` / `llamacpp-llm` / `llm2vec` 四个 provider，依赖切回官方 `node-llama-cpp`，reranker 换 `bge-reranker-v2-m3`（单回归模型，官方 JS 路径本就正确，无需任何 JS 补丁）。详见「D6（定稿）」。

**调查范围：**

- 本仓库：`vendor/node-llama-cpp/`、`vendor/llama-addon/`、`vendor/llama-cpp-patches/`、`scripts/deploy-llamacpp-patch.ts`、`scripts/add-midlayer-embd.py`、`src/code-index/{embedders,rerankers,highlighters}/`、`autodev-config.json`
- 上游 llama.cpp：`/Users/anrgct/workspace/llama.cpp`（commit `6c01da6278`，2026-11-06）
- 上游 node-llama-cpp：`/Users/anrgct/workspace/node-llama-cpp`（tag `v3.22.3`，2026-11-05）
- realtimex fork：`/Users/anrgct/workspace/node-llama-cpp-therealtimex`（HEAD `78bb42f6b7`，2026-07-14）

---

## 代码背景

### 当前补丁分层

| 层 | 位置 | 内容 | 部署方式 |
|---|---|---|---|
| JS/DTS | `vendor/node-llama-cpp/dist/`（7 个文件） | token 级 embedding、中间层、kq 采集、两分类 reranker、`kvUnified` 暴露 | `postinstall` 覆盖 `node_modules` |
| C++ addon | `vendor/llama-addon/`（13 个文件，9.9M 含二进制） | `embd_layer`、`_accEmbd` 累积、kq 回调、`GetLogitsRow` | 预编译 `.node` + dylib，按平台 tag 复制 |
| C++ 源码 | `vendor/llama-cpp-patches/`（5 个整文件） | `include/llama.h`、`src/llama-cparams.h`、`src/llama-context.{h,cpp}`、`ggml/src/ggml-backend.cpp` | 构建时整文件覆盖 |
| 模型注入 | `scripts/add-midlayer-embd.py` | 给 107 个模型架构文件注入 `embd_layer` 支持 | 构建时脚本改写 |
| 构建 | `vendor/llama-addon/build.mjs`、`build-trigger.mjs` | 两遍编译 + `getLlama({usePrebuiltBinaries:false, gpu:"metal", cmakeOptions:{GGML_NATIVE:"OFF", GGML_CPU_ARM_ARCH:"armv8.6-a+dotprod+i8mm"}})` | `GGML_NATIVE=OFF` 是为规避 macOS ARM 下 CMake `try_run` 卡住 |

`package.json:63` 固定 `"@realtimex/node-llama-cpp": "0.163.0"`；`vendor/node-llama-cpp/.version` 记录基线 `0.163.0`；`postinstall` 为 `npm run build && npx tsx scripts/deploy-llamacpp-patch.ts`。

### 关键使用方

| 文件 | 依赖的补丁 API | 当前是否启用 |
|---|---|---|
| `src/code-index/embedders/llamacpp.ts` | 无（仅 `createEmbeddingContext` + `getEmbeddingFor`） | ✅ 默认 embedder |
| `src/code-index/embedders/llamacpp-llm.ts` | `getEmbeddingsForTokens`、`embdLayer`（:138/150/230/415/651/726） | ❌ |
| `src/code-index/embedders/llamacpp-llm2vec.ts` | `getEmbeddingsForTokens`、`embdLayer`、`initBatchEmbd`/`addToBatchEmbd`/`getTokenEmbeddings`（:276/363/597/706） | ❌ |
| `src/code-index/rerankers/llamacpp-rerank.ts` | `createRankingContext` + `rankAll` → **依赖 `LlamaRankingContext` 两分类补丁** | ✅ 默认 reranker |
| `src/code-index/highlighters/llamacpp-llm.ts` | 无（仅 `createContext`，:92/:326） | ❌ |
| `src/code-index/rerankers/qrranker.ts` | `collectKqSoftMax`/`getKqSoftMax`（:114/270/303/567） | ❌ |
| `src/code-index/highlighters/qrranker.ts` | `collectKqSoftMax`（:628/659/918） | ❌（配置里指定但 `highlighterEnabled:false`） |
| `src/code-index/rerankers/semantic-highlight.ts` | `getEmbeddingsForTokens`（:175/245） | ❌ |
| `src/code-index/highlighters/semantic-highlight.ts` | `getEmbeddingsForTokens`（:199） | ❌ |
| `scripts/evidence/260608-verify-kvunified.ts` | `kvUnified` | 仅调研脚本 |

### 当前配置（`autodev-config.json`，`demo/` 与 `~/.autodev-cache/` 同值）

```
embedderProvider          = "llamacpp"        // jina-embeddings-v5-nano-retrieval-Q8_0-pooling-LAST
embedderPoolingMode       = "late-chunking"   // ← 对 provider=llamacpp 无效
rerankerProvider          = "llamacpp"        // Qwen3-Reranker-0.6B-Q8_0（D6-B 定稿后改为 bge-reranker-v2-m3-Q8_0）
rerankerLlamaCppServer    = false
rerankerLlamaCppServerBinPath = /Users/anrgct/workspace/llama.cpp/build/bin/llama-server
highlighterEnabled        = false
highlighterProvider       = "qrranker"
```

注意 `src/code-index/embedders/llamacpp.ts:119` 的 `poolingMode` **硬编码返回 `"last-token"`**，配置里的 `late-chunking` 只对 `llamacpp-llm` 生效。这一项是配置误导，可在本次一并修正。

---

## 调查发现

### 1. 补丁的真实增量比"整文件覆盖"看起来小得多

`vendor/llama-cpp-patches/` 是 b9370 的整文件拷贝，所以里面大量字段看着像"补丁"，其实是上游原有内容。对 b9370 实测：

```bash
git show b9370:src/llama-context.h    → :62  ggml_backend_sched_t get_sched() const;
git show b9370:include/llama.h        → :361-362 cb_eval / cb_eval_user_data
                                      → :381     kv_unified
git show b9370:src/llama-context.cpp  → :1278 ggml_backend_sched_set_eval_callback(sched.get(), cparams.cb_eval, ...)
```

**真实增量只有 3 处：**

1. `embd_layer` 字段（`llama.h` / `llama-cparams.h` / `llama-context.cpp` + 107 个模型文件）
2. `decode()` 在 `pooling_type == NONE` 时把**所有 token 行**写入 `embd.data`（配合 addon 的 `_accEmbd` 跨 batch 累积）
3. `ggml-backend.cpp` 在 sched 计算后额外 `ggml_backend_synchronize` 再遍历节点拷 `kq_soft_max`（仅 QRRanker 用，修 22x decode 降速）

### 2. 依赖矩阵：砍掉两个功能后还剩什么

| 能力 | 使用方 | 砍 `qrranker`+`semantic-highlight` 后 |
|---|---|---|
| `getEmbeddingsForTokens`（token 级） | `llamacpp-llm`、`llm2vec`、`semantic-highlight` | ⚠️ 仍被前两者使用 |
| `embdLayer`（中间层） | 同上 | ⚠️ 仍被前两者使用 |
| `initBatchEmbd`/`addToBatchEmbd`/`getTokenEmbeddings` | `llm2vec` | ⚠️ 仍被使用 |
| `kq_soft_max` 采集 + `ggml-backend` sync | `qrranker`（reranker + highlighter） | ✅ 可删 |
| `kvUnified` 暴露 | 仅调研脚本 | ✅ 可删 |
| `GetLogitsRow` | 无调用方（死代码） | ✅ 可删 |
| **两分类 reranker 分数** | **`llamacpp-rerank.ts`（当前默认）** | ❌ 当前需要；D6-B 换 bge 后 ✅ 不再需要 |

### 3. 两分类 reranker 修复与 llama.cpp 版本无关

上游 `node-llama-cpp` v3.22.3 的 `src/evaluator/LlamaRankingContext.ts:306-315`：

```ts
const embedding = this._llamaContext._ctx.getEmbedding(input.length, 1);
const evalValue = embedding[0]!;
const probability = this._currentArchRankingAlreadyNormalized ? evalValue : logitToSigmoid(evalValue);
```

仍然**只取 index 0** 并对未归一化的值做 `sigmoid`，没有读取 GGUF `classifier.output_labels` 去定位 `yes` 索引。这就是 `docs/plans/260512-qwen3-reranker-score-fix-v3.md` 记录的分数坍缩（0.50142/0.50018/…极差 0.0034）的根因，上游至今未修。

上游 addon 侧（`llama/addon/AddonContext.cpp:940`）确实已按 `LLAMA_POOLING_TYPE_RANK` 用 `llama_model_n_cls_out` 取正确尺寸，但 JS 层仍然只读第 0 列。

**影响范围（D6 定稿后已规避）：** 该缺陷只在 `qwen3` / `qwen3vl` 架构上触发 —— 这两个架构的 `_currentArchRankingAlreadyNormalized` 返回 true，官方因此跳过 sigmoid 并直接采用第 0 维 `P(no)`。`bert`（bge 系列）返回 false，走 `logitToSigmoid`，行为正确。所以 D6-B 换成 `bge-reranker-v2-m3` 后，这一处 JS 补丁**完全不需要**。

### 4. 两个 node-llama-cpp 仓库的兼容性核查

| 项 | `node-llama-cpp`（上游） | `@realtimex/node-llama-cpp`（fork，当前在用） |
|---|---|---|
| 仓库 HEAD | `fe3e5942cc`，2026-11-05，tag `v3.22.3` | `78bb42f6b7`，2026-07-14，tag `realtimex-v0.283.0-2` |
| npm 最新 / 发布时间 | `3.22.3` / 2026-11-05 | `0.283.0` / 2026-07-14 |
| 锁定的 llama.cpp | `binariesGithubRelease.json` = `latest`（构建时解析） | **b10012**（由提交信息 `feat: ship llama.cpp b10012` 决定），2026-07-15 |
| 是否兼容最新 llama.cpp | ✅ 已迁移到新加载 API | ❌ **有 3 处编译错误** |
| 新加载 API 用法 | `AddonModel.cpp:321 lazy_mode = LLAMA_LAZY_MODE_OFF`、`:342/344/346/348 load_mode = LLAMA_LOAD_MODE_{MLOCK,DIRECT_IO,MMAP,NONE}`、`:363-367 lazy_mode = AUTO/ON/OFF`、`:476 load_mode = NONE` | `AddonModel.cpp:252/256/260` 仍写 `model_params.use_mmap / use_direct_io / use_mlock` |
| 最新 llama.cpp 里这些字段 | 已移除，改为 `enum llama_load_mode load_mode`（`llama.h:213` 附近）+ `enum llama_lazy_mode lazy_mode`（`llama.h:222-223`） | 同上 |
| `llama_*` 符号覆盖 | — | addon 用到的 104 个符号在最新头文件中**全部存在**，只差字段改名 |
| token 级 / 中间层 API | ❌ 无 | ❌ 无 |
| 两分类 reranker 修复 | ❌ 无 | ✅ 有（我们的补丁） |

**结论：** fork 并不是"更新更快"——它锁的 llama.cpp 是 2026-07-15 的 b10012，比上游 `latest` 落后近 4 个月，也比本地最新 llama.cpp 落后 4 个月。要让它编译最新 llama.cpp，只需把 3 个字段改成 `load_mode` / `lazy_mode`（约 3-5 行），属于小改。

### 5. 最新 llama.cpp 已原生提供"中间层 + 全 token"能力

`/Users/anrgct/workspace/llama.cpp`（`6c01da6278`，2026-11-06）：

```c
// src/llama-ext.h
:161  LLAMA_API void    llama_set_embeddings_layer_inp(struct llama_context * ctx, uint32_t lid, bool value);
:165  LLAMA_API float * llama_get_embeddings_layer_inp(struct llama_context * ctx, uint32_t lid);
:169  LLAMA_API void    llama_set_embeddings_layer_inp_dev(struct llama_context * ctx, bool value);
```

且是**通用**能力，不是只服务 MTP/EAGLE 投机解码：

- `src/llama-graph.cpp:1459-1463` 按 `cparams.embeddings_layer_inp[il]` 通用启用 `ggml_set_output`
- 20+ 架构已写入 `res->t_layer_inp[il] = inpL`（`src/models/{llama,qwen3,qwen3moe,granite,lfm2,...}.cpp`）
- `src/llama-context.cpp:2327` 在 decode 内**无条件**调用 `extract_layer_inputs(res, n_tokens_prev, ubatch.n_tokens)`
- 缓冲按 token 数分配：`src/llama-context.cpp:2479` `embd_layer_inp_float_count += (size_t) n_embd * n_batch`

另新增 `llama_batch_ext_*`（`include/llama.h:1069 llama_batch_ext_set_output_embd`）+ `n_outputs_max`（`:373`）。

**语义注意：** `t_layer_inp[il]` 存的是第 il 层**输入**（= 第 il-1 层输出）。要取第 17 层输出，应读 `layer_inp[18]`；最后一层输出仍走 `embd`。

**可用性限制：** 这两组 API 都**不在** b10001 / b10012 中（`git merge-base --is-ancestor 2cbca389f5 b10012` 与 `fc343a84bb b10012` 均失败），即官方预编译二进制（含 fork 最新发布的）目前都用不上。

### 6. 官方 JS 路径为什么拿不到 token 级 embedding

`LlamaContext.js` 的 `_evaluate` 在 `_noSampling` 且 `generateNewTokens=false` 时 `logitsArray` 为空数组 → 没有任何 token 被标记输出 → `embd` 缓冲区为空。这是当初必须改 C++（让 `decode()` 无条件填 `embd.data`）的根因。

补充：`llama-context.cpp:2453 bool has_logits = !cparams.embeddings || graph_has_logits;`，所以 `embeddings=true` 时 logits 缓冲为 0 —— 官方路径并非内存不可行，只是 JS 层没有"为所有 token 标记输出"的入口。

### 7. 附带发现：vendor JS 有一处功能回退

官方 0.163.0 的 `LlamaContext.js:1401` 在 `_takeCheckpoint` 里有防竞态保护：

```js
// context.dispose() can start llama_free() concurrently with the
// checkpoint init worker accessing the Metal/GPU context → SIGSEGV race condition
preventDisposalHandle = this._context._backendContextDisposeGuard.createPreventDisposalHandle();
```

vendor 副本只保留了 `:86` 与 `:439` 两处，**缺这一处**。切回官方版可顺带消除该 SIGSEGV 隐患。

---

## 决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | **依赖切回官方 `node-llama-cpp`（3.x）**，弃用 `@realtimex/node-llama-cpp` | 官方 2026-11-05 发布、已适配最新 llama.cpp 的加载 API；fork 落后 4 个月且需手改才能编译。项目用到的 13 个导出符号（`getLlama`、`LlamaModel`、`LlamaEmbeddingContext`、`LlamaRankingContext`、`LlamaChatSession`、`ChatWrapper`、`QwenChatWrapper`、`resolveChatWrapper`、`readGgufFileInfo`、`Token` 等）在官方版全部存在 |
| D2 | **移除 `qrranker`**（reranker + highlighter） | 用户判定效果不佳；是 `kq_soft_max` 补丁与 `ggml-backend` sync hack 的唯一用途 |
| D3 | **移除 `semantic-highlight`**（reranker + highlighter） | 用户判定效果不佳 |
| D4 | ✅ **同时移除 `llamacpp-llm` 与 `llm2vec` 两个 embedder**（已确认） | 这是"零补丁"的前提：两者依赖 `getEmbeddingsForTokens` / `embdLayer` / embd injection。若不删，C++ 补丁无法移除 |
| D5 | **移除整个 C++ 补丁层** | D2–D4 之后，`vendor/llama-addon/`、`vendor/llama-cpp-patches/`、`scripts/add-midlayer-embd.py`、`build.mjs`/`build-trigger.mjs`、二进制部署全部失去用途 |
| D6 | ✅ **reranker 定稿 D6-B：换 `bge-reranker-v2-m3` + 官方 JS 路径** | 官方代码对 qwen3 取错维度（取到 P(no)）、对 bert 正确；bge 单回归 `n_cls_out=1` 与 `getEmbedding(...,1)` 匹配；零代码零补丁。详见下节 |

### D6（定稿）：reranker 换 `bge-reranker-v2-m3` + 官方 JS 路径

**为什么不保留 Qwen3-Reranker：** 官方 `LlamaRankingContext.ts:309` 是 `getEmbedding(input.length, 1)`，只取分类输出第 0 维。Qwen3 是两分类，softmax 后 `[P(no), P(yes)]`，第 0 维是 **P(no)**，方向反了。官方 `:362` 的 `_currentArchRankingAlreadyNormalized` 对 `qwen3` / `qwen3vl` 返回 true，因此连 sigmoid 都不做，直接把 P(no) 当分数 —— 表现为分数全坍缩在 0.5 附近。该行为在官方 `v3.22.3` 仍未修复。

> 即：**Qwen3 + 官方包 = 不可用**，不是"效果差"而是分数语义错误。所以 D6-B 必须"连模型一起换"，不能只换代码。

**为什么 bge 是对的**，三条独立证据：

1. **架构判定**：`_currentArchRankingAlreadyNormalized`（`LlamaRankingContext.ts:362-368`）仅对 `qwen3` / `qwen3vl` 返回 true。bge 的 `general.architecture = bert` → 返回 false → 走 `logitToSigmoid(evalValue)`，正确。
2. **维度匹配**：官方 addon `llama/addon/AddonContext.cpp:953` 按 `LLAMA_POOLING_TYPE_RANK` 用 `llama_model_n_cls_out()` 取尺寸；bge 单回归 `n_cls_out = 1`，与 `getEmbedding(n, 1)` 一致。
3. **历史根因反证**：`docs/plans/260512-qwen3-reranker-score-fix-v3.md` 第十节（`:573`）记录过一次 bge 在 Direct 模式分数全 0，根因是**我们的 patch 硬编码了三条 Qwen3 假设**（`nClsOut=2`、不 sigmoid、`clamp(0,1)`），把 raw logit `-2.12` clamp 成 0。同文档给出的 bge 正确分支 = "原始行为 `getEmbedding(n,1)` → sigmoid"，**与官方代码逐行一致**。

   ⚠️ 澄清：该问题已于 2026-05-13 **当天修复**（patch 改为架构感知；同文档 `:640` 的 10.4 记录 bge Direct 模式恢复正常，分数 `0.011~0.200`）。**当前 vendor 包下 bge 本来就是正常的**，与用户记忆一致。此处引用只为证明官方代码的 bge 分支与我们修好后的分支逐行一致，**不是说 bge 不可用**。

**wrapper 层兜底**：`src/code-index/rerankers/llamacpp-rerank.ts:263`（server 分支）与 `:306`（direct 分支）均有 `needsSigmoid = rawScores.some((s) => s < 0) || rawScores.some((s) => s > 1)` 的范围检测。官方返回 raw logit 时自动补一次 sigmoid，返回已在 `[0,1]` 的值时跳过，不会双重 sigmoid。

**模型文件（本地已有，无需下载）：** `/Users/anrgct/llm_models/gpustack/bge-reranker-v2-m3-GGUF/bge-reranker-v2-m3-Q8_0.gguf`

**配置改动（3 份配置文件同步）：**

- `rerankerGgufPath` → 上述 bge 路径
- `rerankerMinScore: 0` → `0.02`~`0.05`（bge sigmoid 后典型范围 `0.01~0.20`；留 0 不会出错，只是不过滤）
- `rerankerLlamaCppServer: false` 保持（走官方 direct 路径）

**无需重建索引**：reranker 只作用于检索结果，不参与索引构建。

#### 历史选项（保留供回溯）

| 选项 | 做法 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| D6-A | `rerankerLlamaCppServer: true` + 现有 `llama-server` 二进制 | 零代码改动、分数与官方 `--reranking` 一致 | 多一个进程；需要维护 llama-server 二进制路径 | 备选退路 |
| **D6-B** | reranker 换单回归模型 `bge-reranker-v2-m3` | 官方 JS 路径（`getEmbedding(...,1)` + sigmoid）本来就正确，零补丁 | 需要换模型并重新评估检索质量 | ✅ **采用** |
| D6-C | 保留 `vendor/node-llama-cpp/dist/evaluator/LlamaRankingContext.js` 一个文件 | 改动最小、无进程 | 仍有一处 JS 补丁，与"恢复原版"目标冲突 | 不采用 |

`src/code-index/rerankers/llamacpp-rerank.ts` 已内置 server 模式（`LlamaCppReranker` 的 `server=true` 分支 → 启动子进程 + `/v1/rerank`），如需退回 D6-A 无需改代码。

### 目标架构

```
src/code-index/embedders/     llamacpp.ts（jina v5，官方 API）
                              + 其余远程 provider
src/code-index/rerankers/     llamacpp-rerank.ts（bge-reranker-v2-m3 单回归模型 + 官方 JS 路径）
                              + ollama / openai-compatible
src/code-index/highlighters/  llamacpp-llm.ts（官方 createContext，无补丁）
依赖                          node-llama-cpp（官方预编译二进制）
vendor/                       空（或删除整个目录）
postinstall                   不再编译 C++、不再覆盖 node_modules
```

---

## 实施计划

### Phase 0：基线固化（先做，防止回归无从对比）

1. [x] 用当前配置跑一组固定查询，记录 `codebase search` 的 top-20 结果与 reranker 分数，存 `tmp/baseline/baseline-search.json`。
2. [x] 记录当前 reranker 分数分布，作为 Phase 5/6 的对照。

**执行记录（2026-11-07，commit `c1dfccb`）：**

- 基线工作区：`demo/`（7 个文件：`app.js`、`hello.js`、`model.py`、`utils.py`、`city-facts.md`、`README.md`、`config.json`）
- 查询集：10 条固定查询（9 条英文 + 1 条中文跨语言 `城市政府与议会`），覆盖上述各文件
- 每条查询跑两遍，以区分「检索质量」与「reranker 质量」：
  - `rerank-on`：`demo/autodev-config.json`（jina v5 nano + Qwen3-Reranker-0.6B + vendor 补丁）
  - `rerank-off`：`tmp/baseline/config-no-rerank.json`（同一索引，仅关闭 reranker，纯 hybrid RRF 检索）
- 产物：
  - `tmp/baseline/baseline-search.json` — 全量 top-20（10 查询 × 2 模式）+ 索引元信息
  - `tmp/baseline/baseline-summary.md` — 逐查询 Top-3 对比表 + 汇总
  - `tmp/baseline/run-baseline.mjs` / `summarize.mjs` / `add-index-meta.mjs` — 可复跑的采集、渲染、元信息脚本
  - `tmp/baseline/config-no-rerank.json` — rerank-off 用的配置副本
  - （`tmp/` 被 `.gitignore:88` 忽略，基线数据只存本地；后续 Phase 复跑时需保证这些文件还在）
- 索引不变量（Phase 5/7 对照用）：
  - 集合 `ws-d7947ff78f9f219d`（= `sha256('/Users/anrgct/workspace/autodev-codebase/demo')[:16]`），**63 chunks**
  - 分布：`model.py`×38、`autodev-config.json`×12、`README.md`×5、`city-facts.md`×4、`utils.py`×2、`hello.js`×1、`config.json`×1
  - `demo/app.js` 与 `hello.js` 里的 `greetUser` 未进索引：`src/code-index/constants/index.ts:62` 的 `MIN_BLOCK_CHARS = 100`，`parser.ts:888` 会丢弃不足 100 字符的定义块（`greetUser` 约 95 字符，`app.js` 无 ≥100 字符的定义块）。属既有行为，与本次迁移无关，但会影响 q01 这类“打招呼”查询的期望结果
  - `codebase index --path=demo --dry-run` 确认索引是新鲜的（New 0 / Changed 0 / Unchanged 8），所以上面的 chunk 分布不是索引过期造成的
- 关键数字：
  - rerank-on / rerank-off **Top-1 一致 8/10**；不一致的是 `q02-user-manager`（on=`hello.js L7-20`，off=`README.md L38-51`）与 `q06-predict`（on=`model.py L495-537`，off=`model.py L147-176`）
  - rerank-on 的 Top-5 平均有 3.50/5 落在 rerank-off Top-5 内 → reranker 确实在重排，不是简单截断
  - Top-1 分数：rerank-on `min 4.514 / median 9.992 / max 10.000`；rerank-off `min 0.500 / median 1.000 / max 1.000`

**⚠️ 分数口径（影响 Phase 6 的 `rerankerMinScore`）：**

- `src/code-index/rerankers/llamacpp-rerank.ts:306-310` 对 reranker 原始输出做 `sigmoid(rawLogit) * 10`，所以 CLI 里看到的分数是 **0~10** 区间，不是 0~1。计划原文「0.98~0.999」是 sigmoid 之后、乘 10 之前的尺度。
- `search-service.ts:141` 的过滤是 `r.score >= rerankerMinScore`，用的是**乘 10 之后**的值。
- 因此 Phase 6 里 `rerankerMinScore: 0.02~0.05` 是按 0~1 尺度写的；按 0~10 尺度应为 `0.2~0.5`。若真填 `0.02~0.05`，等于完全不过滤（bge 分数约 `0.1~2.0`）。
- rerank-off 的分数是 RRF 融合分（`sqlite-store.ts:948` `RRF_K = 2`），呈 `1.0 / 0.833 / 0.667 / 0.5` 的离散阶梯，**只能比较排序，不能比较绝对值**。

### Phase 1：移除 `qrranker`

- 删除：`src/code-index/rerankers/qrranker.ts`、`src/code-index/highlighters/qrranker.ts`、`src/code-index/rerankers/__tests__/qrranker.e2e.ts`
- 清理 provider 枚举与分支：`src/code-index/interfaces/{config,reranker,highlighter}.ts`、`src/code-index/service-factory.ts:557`（reranker 分支）与 `:730`（highlighter 分支）、`src/code-index/config-manager.ts`、`src/code-index/config-validator.ts`、`src/code-index/search-service.ts`、`src/commands/config/metadata.ts`
- 清理配置键：`rerankerGgufQrrankerPath`、`highlighterGgufQrrankerPath`
- 涉及文件约 11 个（`grep -rl qrranker --include=*.ts src/`）

### Phase 2：移除 `semantic-highlight`

- 删除：`src/code-index/rerankers/semantic-highlight.ts`、`src/code-index/highlighters/semantic-highlight.ts`
- 清理 provider 枚举与配置键（`highlighterGgufPath` 等）
- 涉及文件约 12 个

### Phase 3：移除 `llamacpp-llm` 与 `llm2vec`

- 删除：`src/code-index/embedders/llamacpp-llm.ts`、`src/code-index/embedders/llamacpp-llm2vec.ts`、`src/code-index/rerankers/llamacpp-llm-rerank.ts`
- 清理：`src/code-index/service-factory.ts:160-177`、`:500` 的 `localProviders`、`src/shared/embeddingModels.ts:5`（`"llamacpp-llm" | "llm2vec"`）、`src/code-index/constants/index.ts:96`、`src/code-index/search/instruction-prefix.ts:101-107,172-175`（及其测试）
- 清理配置键：`embedderGgufLlmPath`、`embedderGgufLlm2vecPath`、`embedderPoolingLayer`、`embedderQueryPoolingLayer`、`embedderLlmInstructionPrefix`、`embedderLateChunkingContextSize`、`rerankerGgufLlmPath`、`highlighterGgufLlmPath`
- 顺带修正：`src/code-index/embedders/llamacpp.ts:119` 的 `poolingMode` 与配置里的 `embedderPoolingMode: "late-chunking"` 不一致问题

### Phase 4：移除 C++ 补丁层

- 删除目录：`vendor/llama-addon/`（含 `binaries/mac-arm64-metal/*.node` + 8 个 dylib，9.9M）、`vendor/llama-cpp-patches/`（5 个文件）
- 删除脚本：`scripts/add-midlayer-embd.py`、`scripts/deploy-llamacpp-patch.ts`
- 修改 `package.json`：
  - 移除 `"postinstall"` 里的 `npx tsx scripts/deploy-llamacpp-patch.ts`
  - 移除 `files` 里的 `"vendor/node-llama-cpp/**/*"`（`:10`）
  - 删除依赖 `"@realtimex/node-llama-cpp": "0.163.0"`（`:63`）
- 删除 `vendor/node-llama-cpp/`（7 个 dist 文件 + `.version`）
- 删除仅调研用的 `scripts/evidence/260608-verify-kvunified.ts`（及依赖 `kvUnified` 的其他 evidence 脚本，按需保留）

### Phase 5：切换依赖到官方 node-llama-cpp

- `package.json` 加 `"node-llama-cpp": "^3.22.3"`，`npm install`
- 全局替换 import：`@realtimex/node-llama-cpp` → `node-llama-cpp`（`src/` + `scripts/` 共 30 处）
- 校验 `getLlama` 选项：不再需要 `usePrebuiltBinaries:false` / `cmakeOptions`；`gpu` 与 `logLevel` 保持
- 删除 `build-trigger.mjs` 相关的调用点（若有独立入口）
- 跑 `npm run type-check` + `npm run test`

### Phase 6：reranker 落地（D6-B 定稿）

- `rerankerGgufPath` → `/Users/anrgct/llm_models/gpustack/bge-reranker-v2-m3-GGUF/bge-reranker-v2-m3-Q8_0.gguf`（3 份配置同步：根 / `demo/` / `~/.autodev-cache/`）
- `rerankerMinScore` `0` → `0.2`~`0.5`（注意：实际分数是 `sigmoid(rawLogit) * 10`，0~10 尺度；计划早期写的 `0.02`~`0.05` 是 0~1 尺度，会完全不过滤）
- `rerankerLlamaCppServer: false` 保持，走官方 direct 路径
- 验证 `src/code-index/rerankers/llamacpp-rerank.ts:306` 的 `needsSigmoid` 范围检测生效；`--log-level=debug` 观察 `[LlamaCppReranker] rerank scores` 是否落在合理区间
- 无需重建索引
- 备选退路：D6-A（`rerankerLlamaCppServer: true` + `rerankerLlamaCppServerBinPath`）或 D6-C（保留单个 JS 文件）

### Phase 7：回归与清理

- `npm run type-check`、`npm run test`、`npm run build`
- `codebase index --dry-run` + `codebase search` 对比 Phase 0 基线
- 三个配置（根 / `demo/` / `~/.autodev-cache/`）同步清理废弃键
- 确认 `npm install` 不再触发任何 C++ 编译

---

## 执行记录（2026-11-07 完成）

### 已落地

| Phase | 结果 |
|---|---|
| 1–3 | 删除 8 个实现文件：`rerankers/{qrranker,semantic-highlight,llamacpp-llm-rerank}.ts`、`highlighters/{qrranker,semantic-highlight}.ts`、`embedders/{llamacpp-llm,llamacpp-llm2vec}.ts`；枚举/分支/配置键/校验器/元数据/快照全部同步清理 |
| 4 | 删除 `vendor/llama-addon`、`vendor/llama-cpp-patches`、`vendor/node-llama-cpp`、`scripts/{deploy-llamacpp-patch.ts,add-midlayer-embd.py}`；`package.json` 去掉 `postinstall` 的补丁部署、`files` 的 vendor 条目、`build:llamacpp` |
| 5 | 依赖换成官方 `node-llama-cpp@^3.22.3`（实装 3.22.3），10 个文件 import 切换；`npm install` 不再编译任何 C++ |
| 6 | `rerankerGgufPath` → `bge-reranker-v2-m3-Q8_0.gguf`；`rerankerMinScore` → `0.2`（实测分布决定，见下） |
| 7 | `type-check` 通过；`src/` 下 **139 个测试文件 / 1540 个用例全部通过**；`npm run build` 通过；`index --force` 重建 demo 索引成功 |

### Phase 1–3 的连带收敛

除计划列出的键外，还清掉了同属已删 provider 的死配置与死代码：

- 配置键：`embedderConcurrency`、`embedderPoolingMode`、`embedderPoolingLayer`、`embedderQueryPoolingLayer`、`embedderLlmInstructionPrefix`、`embedderUseChatTemplate`、`embedderLateChunkingContextSize`
- 代码：`service-factory.ts` 的 `_resolveIndexLayer` / `_resolveQueryLayer` / `_resolveLayerFromEnv` / `createQueryEmbedder`（query 与 document 现在复用同一 embedder 实例）
- `instruction-prefix.ts`：删掉 `llamacpp-llm` / `llm2vec` 分支、`wrapInChatTemplate`、`F2LLM_*`、`LLM2VEC_*` 常量；`resolveQueryPrefix` 去掉第 4 个参数 `enableLlmPrefix`（`src2/ops/query` 同步）
- `search-service.ts`：删掉 `_qrranker*` / `_semanticHighlight*` 的 payload 透传
- 测试：重写 `instruction-prefix.test.ts`；删除 `highlighters/__tests__/llamacpp.test.ts`（只测已删的 semantic-highlight highlighter）；`llamacpp.integration.spec.ts` 去掉 SemanticHighlightReranker 用例
- evidence：删除 17 个依赖补丁 API 的 `.ts`/`.mjs` 脚本 + 6 个已失效的实验 `.sh`；仍可运行的 5 个脚本仅切换 import；保留 `260528-modify-gguf-pooling.py`（通用 GGUF 工具）

### Phase 6 实测（bge vs Qwen3 基线）

同一 10 条查询、同一索引（重建后 57 chunks）：

- **Top-1 与 Qwen3 基线一致 9/10**；唯一差异是 `q06-predict`（bge 选 `model.py L147-176`，Qwen3 选 `model.py L495-537`），两者都是合理候选
- bge 原始输出已在 `[0,1]`（官方对 `bert` 架构走 `logitToSigmoid`），`needsSigmoid` 不会二次套用；显示分数 = 原始值 × 10
- 全量分数分布（200 条候选）：`p50=0.008 / p75=0.145 / p90=1.187 / p95=6.779 / max=9.886` → `rerankerMinScore=0.2` 卡在 p75~p90 之间，滤掉噪声、保留高置信结果
- 设 0.2 后各查询结果数：2/3/3/8/6/9/2/4/6/1，**没有查询变成 0 结果**
- 产物：`tmp/baseline/baseline-search.qwen3.json`（Phase 0 冻结）、`tmp/baseline/baseline-search.bge.json`（Phase 6）、`tmp/baseline/compare-bge.mjs`

### 索引变化（预期内）

demo 重建后 **63 → 57 chunks**：`autodev-config.json` 因为删掉废弃键，从 12 个 chunk 降到 6 个；其余文件不变。`index --dry-run` 恢复 `New 0 / Changed 0 / Unchanged 8`。

### 过程中发现的两个既有问题（非本次引入）

1. **CLI 构建自 2026-09-04 起就是坏的**：`src/cli.ts` 引入 `../src2/surfaces/cli-search2`，但 CLI 那段 rollup 的 `@rollup/plugin-typescript` 设了 `rootDir: './src'`，报 `Could not resolve "../src2/surfaces/cli-search2"`。已把该处 `rootDir` 改为 `'.'`（同时覆盖 `src` 与 `src2`），`npm run build` 恢复可用。
2. **`SQLiteVectorStore.upsertPoints` 在「缓存与向量库不一致」时会崩**：`vec_chunks` 用普通 INSERT，已存在的 rowid 会触发 `UNIQUE constraint failed on vec_chunks primary key`（`sqlite-store.ts:518`）。触发条件是缓存丢失但向量库仍有旧 chunk。本次用 `index --force` 绕过并完成验证，**该 bug 未修**。

另：跑 `npm test` 会把 demo 的索引缓存（`~/.autodev-cache/roo-index-cache-<sha256(demo)>.json`）覆盖成只剩 `app.js`，从而让下一次 `index` 把 7 个文件当成新增并触发上面那个 upsert bug。如需干净状态，跑一次 `index --force`。

## 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 删掉 `llamacpp-llm` 后检索质量下降 | 该路线（LLM last-token hidden state + late chunking）若确实优于 jina，会损失效果 | Phase 0 基线对比；保留 git 分支便于回滚 |
| 切换官方包后 API 细微差异 | `LlamaRankingContext` / `LlamaEmbeddingContext` 选项字段变化 | 30 处 import 后跑 `type-check`；官方 13 个符号已核实存在 |
| 误留 Qwen3-Reranker 只换代码 | 官方取 P(no)，分数坍缩至 ~0.5，检索结果不可信 | D6-B 的核心动作是**同时换 `rerankerGgufPath` 到 bge**；Phase 6 必须先改模型路径 |
| `bge-reranker-v2-m3` 排序质量不及预期 | 重排序效果变化 | Phase 0 基线对比；`rerankerMinScore` 按 bge 尺度调；不满意可退回 D6-A server 模式 |
| `llama-server` 二进制缺失或版本不匹配 | D6-A（备选退路）无法启动 | 保留 D6-C 作为最后退路 |
| 官方包下载预编译二进制需要网络 | CI/离线环境失败 | 首次 `npm install` 预置缓存；或锁定具体平台包 |
| 删除 vendor 后无法回滚到旧行为 | — | 单独 commit 保留删除前的目录快照，或保留 git 历史 |

**回滚策略：** 每个 Phase 独立 commit；Phase 4（删 C++ 层）放在最后单独提交，出问题只 revert 该 commit 即可恢复补丁能力。

---

## 待办 / 未决

- [x] **D6 定稿为 D6-B**：`bge-reranker-v2-m3` + 官方 JS 路径（零代码零补丁）；依据见「D6（定稿）」
- [x] **确认移除 `llamacpp-llm` + `llm2vec`**："零补丁"的必要条件，接受放弃 late chunking / 中间层路线
- [x] Phase 6 换模型后重新评估 reranker 分数分布，确定 `rerankerMinScore` 最终取值 → 取 `0.2`（依据见「Phase 6 实测」）
- [x] `scripts/evidence/` 下引用 `@realtimex/node-llama-cpp` 的脚本已处理：依赖补丁 API 的删除，仅用标准 API 的切换 import（详见「执行记录」）
- [ ] 若未来仍想要 token 级 / 中间层能力：走"自编译 addon + 最新 llama.cpp"路线，用 `llama_set/get_embeddings_layer_inp` 替代 fork 的 `embd_layer`（补丁面从"fork 整个 llama.cpp + 107 模型注入"收缩到"只改 `AddonContext.{h,cpp}`"）

---

## 附：关键证据速查

```bash
# 补丁真实增量
git -C ~/workspace/llama.cpp show b9370:src/llama-context.h | grep -n get_sched
git -C ~/workspace/llama.cpp show b9370:include/llama.h | grep -n "cb_eval\|kv_unified"

# 上游新能力
grep -n "layer_inp" ~/workspace/llama.cpp/src/llama-ext.h
grep -rn "t_layer_inp" ~/workspace/llama.cpp/src/models/ | head

# 新能力是否在某个 release 里
git -C ~/workspace/llama.cpp merge-base --is-ancestor 2cbca389f5 b10012  # 非 0 = 不含

# fork 编译不兼容点
grep -n "use_mmap\|use_mlock\|use_direct_io" \
  ~/workspace/node-llama-cpp-therealtimex/llama/addon/AddonModel.cpp

# 上游已迁移
grep -n "load_mode\|lazy_mode" ~/workspace/node-llama-cpp/llama/addon/AddonModel.cpp

# 两分类问题上游仍未修
sed -n '300,320p' ~/workspace/node-llama-cpp/src/evaluator/LlamaRankingContext.ts

# 当前依赖与补丁面
grep -n "node-llama-cpp" package.json
find vendor/node-llama-cpp/dist -type f      # 7 个文件
find vendor/llama-cpp-patches -type f        # 5 个文件
```
