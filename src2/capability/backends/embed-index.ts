/**
 * EmbedIndex 后端 —— 索引侧嵌入能力（阶段 2，设计 §7.4 / §8.5 / 约束 #3）
 *
 * 包装现有 IEmbedder 实现（设计 §1.2：成熟推理逻辑原样保留）。
 *
 * 职责划分（设计 §7.4：instruction prefix 属于后端/Profile，不扩张通用接口）：
 *   - 后端：文档输入模板（contextual text 构造 + document prefix）、维度探测；
 *   - pipe（index.embed）：按 poolingMode 分组（late-chunking 按文件、其他攒批）。
 *
 * 文档输入模板迁移自旧 scanner 的 itemToText 逻辑：
 *   late-chunking → chunk.content 原文（拼接语义由 embedder 内部处理）
 *   其他          → generateBlockEmbeddingText 语义（File/Name/Parent + content）
 * documentPrefix 迁移自 resolveDocumentPrefix（jina 等模型需要）。
 *
 * 约束 #3（native uninterruptible）：local 后端每个粗粒度出口逐个包 uninterruptible；
 * remote 后端用 Effect.tryPromise。
 */
import { Effect } from "effect";
import type { IEmbedder } from "../../../src/code-index/interfaces/embedder";
import { resolveDocumentPrefix } from "../../../src/code-index/search/instruction-prefix";
import type { Chunk } from "../../contracts/chunk";
import { uninterruptibleNative } from "../../probes/native-backend";
import { Transient, ModelLoadFailed, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { Descriptor } from "../profiles";

/** 已加载的 EmbedIndex 能力实例（实现 EmbedIndexService.Value + dispose） */
export interface LoadedEmbedIndex {
  /** 对一批已构造好的文本生成嵌入（顺序稳定） */
  readonly embedTexts: (texts: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, DomainError>;
  /**
   * 对一批 chunk 应用文档输入模板后嵌入。
   * late-chunking 模式下调用方必须传同一文件的全部 chunk（拼接单次前向）。
   */
  readonly embedChunks: (
    chunks: ReadonlyArray<Chunk>,
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<number>>, DomainError>;
  readonly poolingMode: "late-chunking" | "last-token" | "mean" | "qr-weighted";
  readonly fingerprint: string;
  /** warmup 探测到的实际维度（store-write 建表对账用） */
  readonly dimension: number;
  /** 建议批大小（旧 optimalBatchSize；embed pipe 的 batchSize 缺省值） */
  readonly suggestedBatchSize: number;
  readonly dispose: () => Effect.Effect<void, never>;
}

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
 * 文档输入模板（迁移自 generateBlockEmbeddingText，适配 Chunk 契约）：
 *   [prefix]\nFile: relPath\nName: [type]identifier\nParent: [type]id...\n\ncontent
 * 与旧实现逐字段对齐，保证新旧 writer 产出的嵌入空间一致（P2-D2 交替写兼容）。
 */
export function documentInputText(chunk: Chunk, prefix?: string): string {
  const parts: string[] = [];
  if (prefix) parts.push(prefix);
  parts.push(`File: ${chunk.span.source.relPath}`);
  if (chunk.identifier !== undefined && chunk.identifier !== null) {
    parts.push(`Name: [${chunk.type}]${chunk.identifier}`);
  }
  if (chunk.parentChain !== undefined && chunk.parentChain.length > 0) {
    const parents = chunk.parentChain
      .map((p) => (p.identifier ? `[${p.type}]${p.identifier}` : null))
      .filter((id): id is string => !!id)
      .join(".");
    if (parents) parts.push(`Parent: ${parents}`);
  }
  return `${parts.join("\n")}\n\n${chunk.content}`;
}

/**
 * 创建 EmbedIndex BackendFactory。
 *
 * @param backendId      后端标识（如 "embed.index.llamacpp"）
 * @param createEmbedder 返回 IEmbedder 实例的工厂（load 时调用）
 * @param deviceClass    local（native，uninterruptible）或 remote（HTTP，可中断）
 */
export function makeEmbedIndexFactory(args: {
  backendId: string;
  createEmbedder: () => IEmbedder;
  deviceClass?: "local" | "remote";
}): BackendFactory {
  const deviceClass = args.deviceClass ?? "local";
  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass,
  };

  return {
    backendId: args.backendId,
    descriptor,
    // createEmbedder 闭包绑定在本 factory 实例上，backendId 即实例身份
    instanceKey: () => args.backendId,
    load: () =>
      wrapCall(
        async () => {
          let embedder: IEmbedder;
          let detected: number;
          try {
            embedder = args.createEmbedder();
            // warmup：触发懒加载并探测维度（单文本调用对任何 pooling 模式都合法）
            const r = await embedder.createEmbeddings(["warmup"]);
            const vec = r.embeddings[0];
            if (!vec || vec.length === 0) throw new Error("warmup produced empty embedding");
            detected = vec.length;
          } catch (e) {
            throw new ModelLoadFailed({
              message: `EmbedIndex backend "${args.backendId}" load failed: ${String((e as Error)?.message ?? e)}`,
            });
          }
          const poolingMode = embedder.poolingMode;
          const documentPrefix = resolveDocumentPrefix(embedder);
          const model: LoadedEmbedIndex = {
            embedTexts: (texts) =>
              wrapCall(async () => {
                const r = await embedder.createEmbeddings([...texts]);
                if (r.embeddings.length !== texts.length) {
                  throw new Error(
                    `embedding count mismatch: ${r.embeddings.length} != ${texts.length}`,
                  );
                }
                return r.embeddings;
              }, deviceClass),
            embedChunks: (chunks) =>
              wrapCall(async () => {
                const texts = chunks.map((c) =>
                  poolingMode === "late-chunking" ? c.content : documentInputText(c, documentPrefix),
                );
                const r = await embedder.createEmbeddings(texts);
                if (r.embeddings.length !== texts.length) {
                  throw new Error(
                    `embedding count mismatch: ${r.embeddings.length} != ${texts.length}`,
                  );
                }
                return r.embeddings;
              }, deviceClass),
            poolingMode,
            fingerprint: args.backendId,
            dimension: detected,
            suggestedBatchSize: embedder.optimalBatchSize,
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
    dispose: (model) => (model as LoadedEmbedIndex).dispose(),
  };
}
