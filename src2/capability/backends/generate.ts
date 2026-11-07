/**
 * Generate 后端 —— LLM 文本生成（设计 §7.2 / §8.5 / P3-D6 / 约束 #2）
 *
 * 按 P3-D6 直接搬迁为最终形态（不 wrap 旧 ISummarizer——那是 outline 批量摘要的
 * 会话机器，两跳需要的是单轮 completion）：prompt 构造与 completion 调用写在本文件，
 * 旧 summarizers/ 随阶段 5 壳层删除。
 *
 * 两类后端：
 *   - llamacpp native：LlamaModel + Context；每次调用独立 sequence + session
 *     （无跨调用 KV 复用诉求），每个粗粒度出口逐个包 uninterruptible（约束 #2/#3：
 *     LLM 生成的中断窗口比 embed 更长，漏包泄漏风险更高）；
 *   - openai-compatible / ollama remote：fetch chat 接口，Effect.tryPromise
 *     （await 边界可中断，HTTP abort 由 fetch 内部处理）。
 *
 * instanceKey = backendId（factory 闭包绑定全部 load 时固化参数：modelPath/baseUrl/
 * modelId/temperature/maxTokens，phase1 规则）；permits：native=1（单 compute
 * context），remote=4（HTTP 并发能力事实，P3-D7 第三层申报）。
 */
import { Effect } from "effect";
import { uninterruptibleNative } from "../../probes/native-backend";
import { Transient, ModelLoadFailed, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { Descriptor } from "../profiles";
import type { GenerateMessage } from "../services";

/** 已加载的 Generate 能力实例（实现 GenerateService.Value） */
export interface LoadedGenerate {
  readonly complete: (
    messages: ReadonlyArray<GenerateMessage>,
    opts?: { maxTokens?: number; temperature?: number },
  ) => Effect.Effect<string, DomainError>;
  readonly fingerprint: string;
  readonly dispose: () => Effect.Effect<void, never>;
}

function messagesToPrompt(messages: ReadonlyArray<GenerateMessage>): {
  system?: string;
  user: string;
} {
  const system = messages.find((m) => m.role === "system")?.content;
  const rest = messages
    .filter((m) => m.role !== "system")
    .map((m) => m.content)
    .join("\n\n");
  return { system, user: rest };
}

// ─────────────────────────────────────────────────────────────────────────────
// llamacpp native
// ─────────────────────────────────────────────────────────────────────────────

export function makeGenerateLlamacppFactory(args: {
  backendId: string;
  modelPath: string;
  temperature?: number;
  maxTokens?: number;
  gpuLayers?: number;
  /** context 大小上限（缺省 min(trainContextSize, 8192)——两跳 prompt 短） */
  contextSize?: number;
}): BackendFactory {
  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass: "local",
  };
  const temperature = args.temperature ?? 0;
  const maxTokens = args.maxTokens ?? 512;

  return {
    backendId: args.backendId,
    descriptor,
    permits: 1, // native 单 compute context（P3-D7：能力事实）
    instanceKey: () => args.backendId,
    load: () =>
      // load 本身是 native 粗粒度出口（模型装载），同样 uninterruptible（约束 #2）
      uninterruptibleNative(async () => {
        const { getLlama, LlamaLogLevel, LlamaChatSession, resolveChatWrapper } = await import(
          "@realtimex/node-llama-cpp"
        );
        try {
          const llama = await getLlama({ logLevel: LlamaLogLevel.disabled });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const model = (await llama.loadModel({ modelPath: args.modelPath, gpuLayers: args.gpuLayers })) as any;
          // 显式走 Jinja 模板通道并注入 enable_thinking=false（等价于模板内
          // `{%- set enable_thinking = false %}`）。Qwen 系模板默认开启思考段，
          // 思考会吃掉 maxTokens 预算，截断后 responseText 为空（两跳 rewrite
          // 空查询事故的根因）。type 必须显式指定：auto 会解析成专用 QwenWrapper，
          // 丢弃 additionalRenderParameters，思考照旧。
          const chatWrapper = resolveChatWrapper(model, {
            type: "jinjaTemplate",
            customWrapperSettings: {
              jinjaTemplate: { additionalRenderParameters: { enable_thinking: false } },
            },
          });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const context = (await model.createContext({
            contextSize: Math.min(model.trainContextSize ?? 8192, args.contextSize ?? 8192),
            sequences: 1,
          })) as any;

          const model_: LoadedGenerate = {
            complete: (messages, opts) =>
              // 约束 #3：每个粗粒度出口逐个包 uninterruptible（LLM completion
              // 中断窗口长，取消必须等本次生成结束，sequence 归还不与使用重叠）
              uninterruptibleNative(async () => {
                const { system, user } = messagesToPrompt(messages);
                const sequence = context.getSequence();
                try {
                  const session = new LlamaChatSession({
                    contextSequence: sequence,
                    chatWrapper,
                    systemPrompt: system,
                  });
                  const out = await session.prompt(user, {
                    temperature: opts?.temperature ?? temperature,
                    maxTokens: opts?.maxTokens ?? maxTokens,
                  });
                  // LlamaChatSession 在 prompt 的 finally 里执行 `void sequence.takeCheckpoint()`：
                  // SWA / hybrid 模型会据此启动后台 worker，在 libuv-worker 线程上跑
                  // llama_context::state_seq_get_data 保存 KV checkpoint（不 await）。
                  // 若此处立即 dispose sequence/context，后台 worker 会与被释放的
                  // 上下文并发访问 → use-after-free（SIGSEGV，E10）。
                  // 再取一次 checkpoint（withLock 排在后台任务之后）把在途任务排空，
                  // 保证 dispose 时没有未完成的 checkpoint。排空失败不阻断生成。
                  try {
                    await sequence.takeCheckpoint();
                  } catch {
                    /* checkpoint 排空非关键路径 */
                  }
                  try {
                    session.dispose({ disposeSequence: false });
                  } catch {
                    /* session 清理非关键路径 */
                  }
                  return out.trim();
                } finally {
                  // sequence 用完即还（单轮语义，无跨调用 KV 复用）
                  try {
                    sequence.dispose();
                  } catch {
                    /* 已释放 */
                  }
                }
              }),
            fingerprint: args.backendId,
            dispose: () =>
              Effect.tryPromise({
                try: async () => {
                  await context.dispose().catch(() => undefined);
                  await model.dispose().catch(() => undefined);
                },
                catch: (e) => new Transient({ message: String(e) }),
              }).pipe(
                Effect.catchAll(() => Effect.succeed(undefined)),
              ) as unknown as Effect.Effect<void, never>,
          };
          return model_;
        } catch (e) {
          throw new ModelLoadFailed({
            message: `Generate backend "${args.backendId}" load failed: ${String((e as Error)?.message ?? e)}`,
            configPath: args.modelPath,
          });
        }
      }),
    dispose: (model) => (model as LoadedGenerate).dispose(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// remote：openai-compatible / ollama
// ─────────────────────────────────────────────────────────────────────────────

async function remoteComplete(
  provider: "openai-compatible" | "ollama",
  baseUrl: string,
  modelId: string,
  apiKey: string | undefined,
  messages: ReadonlyArray<GenerateMessage>,
  opts: { maxTokens?: number; temperature?: number } | undefined,
  defaultMaxTokens: number,
  defaultTemperature: number,
): Promise<string> {
  const url =
    provider === "openai-compatible"
      ? `${baseUrl.replace(/\/+$/, "")}/chat/completions`
      : `${baseUrl.replace(/\/+$/, "")}/api/chat`;
  const body =
    provider === "openai-compatible"
      ? {
          model: modelId,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          temperature: opts?.temperature ?? defaultTemperature,
          max_tokens: opts?.maxTokens ?? defaultMaxTokens,
          stream: false,
        }
      : {
          model: modelId,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          stream: false,
          options: {
            temperature: opts?.temperature ?? defaultTemperature,
            num_predict: opts?.maxTokens ?? defaultMaxTokens,
          },
        };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new Error(`${provider} chat HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  const json = (await res.json()) as Record<string, unknown>;
  if (provider === "openai-compatible") {
    const choices = json["choices"] as ReadonlyArray<{ message?: { content?: string } }> | undefined;
    const text = choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new Error(`${provider} 返回缺少 choices[0].message.content`);
    return text.trim();
  }
  const message = json["message"] as { content?: string } | undefined;
  const text = message?.content;
  if (typeof text !== "string") throw new Error(`${provider} 返回缺少 message.content`);
  return text.trim();
}

export function makeGenerateRemoteFactory(args: {
  backendId: string;
  provider: "openai-compatible" | "ollama";
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
}): BackendFactory {
  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass: "remote",
  };
  const maxTokens = args.maxTokens ?? 512;
  const temperature = args.temperature ?? 0;

  return {
    backendId: args.backendId,
    descriptor,
    permits: 4, // HTTP 并发能力事实（P3-D7）
    instanceKey: () => args.backendId,
    load: () =>
      // remote load 无模型装载（连接惰性），只需探活配置形状
      Effect.tryPromise({
        try: async (): Promise<LoadedGenerate> => ({
          complete: (messages, opts) =>
            Effect.tryPromise({
              try: () =>
                remoteComplete(
                  args.provider,
                  args.baseUrl,
                  args.modelId,
                  args.apiKey,
                  messages,
                  opts,
                  maxTokens,
                  temperature,
                ),
              catch: (e) => new Transient({ message: String((e as Error)?.message ?? e) }),
            }),
          fingerprint: args.backendId,
          dispose: () => Effect.succeed(undefined),
        }),
        catch: (e) =>
          new ModelLoadFailed({
            message: `Generate backend "${args.backendId}" init failed: ${String((e as Error)?.message ?? e)}`,
          }),
      }),
    dispose: (model) => (model as LoadedGenerate).dispose(),
  };
}
