/**
 * Rerank 后端 —— 把现有 IReranker（llamacpp）实现包装成 BackendFactory（设计 §7.2 / §8.5）
 *
 * 设计 §1.2：成熟的后端算法实现优先原样保留，通过 adapter 接入。
 * 本文件不重写 reranker 推理逻辑（rankAll / llama-server /v1/rerank 全部沿用），
 * 只做 Effect 包装 + 资源生命周期管理 + 新旧接口适配。
 *
 * 场景 D（新增重排后端）：新增一个 rerank backend 只需调用
 * makeRerankLlamacppFactory({ ggufPath, ... }) 并注册，不改任何 ops 代码（CR-S20）。
 *
 * 约束 #3（native uninterruptible）：
 *   - direct 模式（默认）走 @realtimex/node-llama-cpp 的 native rankAll，每个粗粒度出口
 *     （rerank）逐个用 uninterruptibleNative 包装；
 *   - server 模式走 llama-server 的 HTTP /v1/rerank，await 边界可中断，用 Effect.tryPromise。
 *
 * 错误映射：模型加载/warmup 失败 → ModelLoadFailed（不可重试）；
 *           rerank 运行时异常 → Transient（可重试）。
 */
import { Effect } from "effect";
import type {
  IReranker,
  RerankerCandidate as LegacyCandidate,
  RerankerResult as LegacyResult,
} from "../../../src/code-index/interfaces/reranker";
import { LlamaCppReranker } from "../../../src/code-index/rerankers/llamacpp-rerank";
import type { Logger } from "../../../src/utils/logger";
import { uninterruptibleNative } from "../../probes/native-backend";
import { Transient, ModelLoadFailed, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { Descriptor } from "../profiles";
import type { RerankCandidate, RerankResult } from "../services";

/** LlamaCppReranker 期望的 logger 形状（与 llamacpp-rerank.ts 内部 LoggerLike 对齐） */
type RerankLogger = Pick<Logger, "debug" | "info" | "warn" | "error">;

/** 已加载的 Rerank 能力实例（实现 RerankService.Value + dispose） */
export interface LoadedRerank {
  /** 对候选按相关性重排，返回带新分数的结果（按 score 降序） */
  readonly rerank: (
    query: string,
    candidates: ReadonlyArray<RerankCandidate>,
  ) => Effect.Effect<ReadonlyArray<RerankResult>, DomainError>;
  /** 释放 reranker 占用的 GPU/进程资源（BackendFactory.dispose 调用） */
  readonly dispose: () => Effect.Effect<void, never>;
}

/**
 * 粗粒度出口包装策略：
 *   - local（direct/native）：uninterruptibleNative —— native rankAll 一旦发起无法中途终止
 *   - remote（server/HTTP）：Effect.tryPromise —— await 边界可中断，abort 由 fetch 内部处理
 */
function wrapCall<T>(
  call: () => Promise<T>,
  deviceClass: "local" | "remote",
): Effect.Effect<T, DomainError> {
  if (deviceClass === "local") {
    return uninterruptibleNative(call);
  }
  return Effect.tryPromise({
    try: call,
    catch: (e) => new Transient({ message: String((e as Error)?.message ?? e) }),
  });
}

/**
 * 创建 llamacpp Rerank BackendFactory。
 *
 * demo 默认 direct 模式（Qwen3-Reranker-0.6B），native 推理。
 *
 * @param backendId      后端标识（如 "rerank.llamacpp"）
 * @param ggufPath       reranker GGUF 模型路径（必填）
 * @param serverMode     llama-server HTTP 模式（/v1/rerank），默认 false（direct/native）
 * @param serverBinPath  llama-server 二进制路径（仅 server 模式）
 * @param deviceClass    设备类别：默认由 serverMode 推断（server→remote，direct→local）
 * @param minScore       过滤阈值：丢弃 score < minScore 的结果（score 归一到 [0,10]）；不传则不过滤。
 *                      在 load 时固化进实例，故纳入 instanceKey；若未来要运行时可调，
 *                      应移到 hit.rerank 步骤 params（经 setParams patch 配置）
 * @param logger         透传给 LlamaCppReranker
 */
export function makeRerankLlamacppFactory(args: {
  readonly backendId: string;
  readonly ggufPath: string;
  readonly serverMode?: boolean;
  readonly serverBinPath?: string;
  readonly deviceClass?: "local" | "remote";
  readonly minScore?: number;
  readonly logger?: RerankLogger;
}): BackendFactory {
  const serverMode = args.serverMode ?? false;
  // server 模式 = HTTP（remote，可中断）；direct 模式 = native（local，uninterruptible）
  const deviceClass = args.deviceClass ?? (serverMode ? "remote" : "local");

  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass,
  };

  /** minScore 解析：profile.params 可覆盖 args（同一后端在不同 Profile 下的场景差异）。
   *  load 与 instanceKey 必须用同一解析结果，否则缓存会串实例 */
  const resolveMinScore = (profile: { readonly params?: Readonly<Record<string, unknown>> }): number | undefined => {
    // 用方括号访问：tsconfig 开启了 noPropertyAccessFromIndexSignature
    const pMin = profile?.params?.["minScore"];
    return typeof pMin === "number" ? pMin : args.minScore;
  };

  return {
    backendId: args.backendId,
    descriptor,
    // minScore 在 load 时固化进实例，必须纳入 key：不同 minScore 的 profile
    // 各自加载实例，否则后加载者的阈值被静默忽略（2026-08-29 修复）
    instanceKey: (profile) => `${args.backendId}:minScore=${resolveMinScore(profile) ?? "none"}`,
    load: (profile) => {
      const eff = Effect.tryPromise({
        try: async () => {
          const minScore = resolveMinScore(profile);

          // 设计 §1.2：原样复用 LlamaCppReranker，不改推理逻辑
          const reranker: IReranker = new LlamaCppReranker(
            args.ggufPath,
            serverMode,
            args.serverBinPath ?? "",
            args.logger,
          );

          // warmup：触发模型加载（direct 的 _ensureModel）/ server 启动（server 的 _ensureServer）。
          // 空候选会被 rerank 短路返回，必须给非空候选才能真正触发懒加载。
          await reranker.rerank("warmup", [{ id: "warmup", content: "warmup" }]);

          const model: LoadedRerank = {
            rerank: (query, candidates) =>
              wrapCall(async () => {
                // 新→旧候选适配：新接口无 payload，id(string) 兼容旧 id(string|number)
                const legacyCandidates: LegacyCandidate[] = candidates.map((c) => ({
                  id: c.id,
                  content: c.content,
                  score: c.score,
                }));
                const ranked: LegacyResult[] = await reranker.rerank(query, legacyCandidates);
                // 旧→新结果适配：丢弃 originalScore/payload，id 归一为 string
                let results: RerankResult[] = ranked.map((r) => ({
                  id: String(r.id),
                  score: r.score,
                }));
                // minScore 过滤（score 归一到 [0,10]）
                if (typeof minScore === "number") {
                  results = results.filter((r) => r.score >= minScore);
                }
                // RerankService 语义：按 score 降序（旧实现按输入顺序返回，需在此重排）
                results.sort((a, b) => b.score - a.score);
                return results;
              }, deviceClass),
            dispose: () =>
              Effect.tryPromise({
                try: () => reranker.dispose?.() ?? Promise.resolve(),
                catch: (e) => new Transient({ message: String((e as Error)?.message ?? e) }),
              }).pipe(
                // BackendFactory.dispose 错误通道为 never：吞掉所有释放异常，避免泄漏到驱逐流程
                Effect.catchAll(() => Effect.succeed(undefined)),
              ) as unknown as Effect.Effect<void, never>,
          };
          return model;
        },
        catch: (e) =>
          // 模型加载/warmup 失败 → ModelLoadFailed（通常不可重试，区别于运行时 Transient）
          new ModelLoadFailed({
            message: `Rerank backend "${args.backendId}" load failed: ${String((e as Error)?.message ?? e)}`,
            configPath: args.ggufPath,
            descriptor: args.backendId,
          }),
      });
      // 约束 #3：local 模式的 native 模型加载不可中途终止；remote 模式可中断
      return deviceClass === "local" ? Effect.uninterruptible(eff) : eff;
    },
    dispose: (model) => (model as LoadedRerank).dispose(),
  };
}
