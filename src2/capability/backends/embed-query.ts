/**
 * EmbedQuery 后端 —— 把现有 IEmbedder 实现包装成 BackendFactory（设计 §7.2 / §8.5）
 *
 * 设计 §1.2：成熟的后端算法实现优先原样保留，通过 adapter 接入。
 * 本文件不重写 embedder 推理逻辑，只做 Effect 包装 + 资源生命周期管理。
 *
 * 场景 D（新增嵌入后端）：新增一个 ollama/openai 等 backend 只需调用
 * makeEmbedQueryFactory({ createEmbedder: () => new XxxEmbedder(...) }) 并注册，
 * 不改任何 ops 代码（CR-S20）。
 *
 * 约束 #3（native uninterruptible）：local 后端每个粗粒度出口逐个包 uninterruptible；
 * remote 后端用 Effect.tryPromise（await 边界可中断，HTTP abort 由 fetch 内部处理）。
 */
import { Effect } from "effect";
import type { IEmbedder } from "../../../src/code-index/interfaces/embedder";
import { uninterruptibleNative } from "../../probes/native-backend";
import { Transient, ModelLoadFailed, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { Descriptor } from "../profiles";

/** 已加载的 EmbedQuery 能力实例（实现 EmbedQueryService.Value + dispose） */
export interface LoadedEmbedQuery {
  readonly embed: (text: string) => Effect.Effect<number[], DomainError>;
  readonly fingerprint: string;
  /** warmup 探测到的模型实际维度（唯一真值；dimension 配置已移除） */
  readonly dimension: number;
  readonly dispose: () => Effect.Effect<void, never>;
}

/**
 * 包装策略：local 用 uninterruptibleNative（native 调用不可中途终止）；
 * remote 用 Effect.tryPromise（await 边界可中断）。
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
 * 创建 EmbedQuery BackendFactory。
 *
 * @param backendId     后端标识（如 "embed.query.llamacpp"）
 * @param createEmbedder 返回 IEmbedder 实例的工厂（load 时调用）
 * @param dimension     可选交叉校验值：声明维度 ≠ warmup 探测的实际维度 → 拒绝加载。
 *                      正常不传——实际维度以 warmup 探测为准（对齐旧 service-factory 自动探测行为）
 * @param deviceClass    local（native 模型，uninterruptible）或 remote（HTTP，可中断）
 */
export function makeEmbedQueryFactory(args: {
  backendId: string;
  createEmbedder: () => IEmbedder;
  dimension?: number;
  deviceClass?: "local" | "remote";
}): BackendFactory {
  const deviceClass = args.deviceClass ?? "local";
  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass,
    dimension: args.dimension,
  };

  return {
    backendId: args.backendId,
    descriptor,
    // createEmbedder 闭包绑定在本 factory 实例上（同 factory = 同模型配置），
    // backendId 即实例身份；不同配置 = 不同 factory + 不同 backendId
    instanceKey: () => args.backendId,
    load: () =>
      wrapCall(
        async () => {
          let embedder: IEmbedder;
          let detected: number;
          try {
            embedder = args.createEmbedder();
            // warmup：触发模型加载（lazy load 在首次 createEmbeddings 时发生），
            // 同时探测模型实际维度——探测结果不丢弃，作为唯一维度真值
            const r = await embedder.createEmbeddings(["warmup"]);
            const vec = r.embeddings[0];
            if (!vec || vec.length === 0) throw new Error("warmup produced empty embedding");
            detected = vec.length;
          } catch (e) {
            throw new ModelLoadFailed({
              message: `EmbedQuery backend "${args.backendId}" load failed: ${String((e as Error)?.message ?? e)}`,
            });
          }
          // 交叉校验：显式声明 ≠ 模型实际产出 → 拒绝加载（旧 service-factory 维度对账行为的对齐）
          if (args.dimension !== undefined && args.dimension !== detected) {
            throw new ModelLoadFailed({
              message: `EmbedQuery backend "${args.backendId}" dimension mismatch: declared ${args.dimension}, model produces ${detected}`,
            });
          }
          const model: LoadedEmbedQuery = {
            embed: (text: string) =>
              wrapCall(async () => {
                const r = await embedder.createEmbeddings([text]);
                const vec = r.embeddings[0];
                // 空向量是同名不变量破口：embedder 对空/纯空白文本可能返回 []，
                // 越过这里后 store 只用晦涩的维度不符报错（与 index 侧 warmup 校验对齐）
                if (!vec || vec.length === 0) throw new Error("empty embedding");
                return vec;
              }, deviceClass),
            fingerprint: args.backendId,
            dimension: detected,
            dispose: () =>
              Effect.tryPromise({
                try: () => embedder.dispose?.() ?? Promise.resolve(),
                catch: () => undefined as never,
              }).pipe(
                Effect.catchAll(() => Effect.succeed(undefined)),
              ) as unknown as Effect.Effect<void, never>,
          };
          return model;
        },
        deviceClass,
      ),
    dispose: (model) => (model as LoadedEmbedQuery).dispose(),
  };
}
