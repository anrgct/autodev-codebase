/**
 * AppLayer 组合根 —— 把 BackendRegistry / ProfileTable / ModelPool / StepRegistry
 * 装配成一个可运行的单元（设计 §3 / §14 / D16）
 *
 * 新代码不依赖 IPlatformDependencies（设计 §2.7 / §14.1）。
 * 平台副作用（sqlite 打开、模型加载）只在 Backend 和明确边界出现。
 */
import { Effect } from "effect";
import type { IEmbedder } from "../../../src/code-index/interfaces/embedder";
import { makeStepRegistry, type StepRegistry } from "../../kernel/step/registry";
import { makeBackendRegistry, type BackendRegistry } from "../../capability/registry";
import { makeProfileTable, type ProfileTable } from "../../capability/profiles";
import { makeModelPool, type ModelPool } from "../../capability/pool/model-pool";
import { Roles } from "../../capability/roles";
import { makeEmbedQueryFactory } from "../../capability/backends/embed-query";
import { makeRerankLlamacppFactory } from "../../capability/backends/rerank";
import { makeStoreReadFactory } from "../../capability/backends/store-read";
import { makeEmbedIndexFactory } from "../../capability/backends/embed-index";
import { makeStoreWriteFactory, type LoadedStoreWrite } from "../../capability/backends/store-write";
import {
  makeGenerateLlamacppFactory,
  makeGenerateRemoteFactory,
} from "../../capability/backends/generate";
import {
  queryParseStep,
  queryTemplateStep,
  queryEmbedStep,
  retrieveHybridStep,
  hitRerankStep,
  hitSpanScoreStep,
  resultAssembleStep,
  hitMergeRrfStep,
} from "../../ops";
import { generateSummarizeStep, queryRewriteStep, queryExpandStep } from "../../ops/generate";
import { twoHopInitStep, twoHopMergeStateStep } from "../../ops/two-hop";
import { enumerateStep, watchStep, pruneStep } from "../../ops/corpus";
import { parseStep, embedStep, storeStep, markCompleteStep } from "../../ops/index-ops";
import { collectStepFor, fromIterableStepFor } from "../../ops/util";
import { CHUNK_BATCH, EMBEDDED_CHUNK_BATCH, FILE_EVENT } from "../../contracts/contract";

export interface AppLayer {
  readonly registry: StepRegistry;
  readonly backendRegistry: BackendRegistry;
  readonly profileTable: ProfileTable;
  readonly modelPool: ModelPool;
}

/** 注册全部阶段 1 ops 步骤到 StepRegistry */
export function makeDefaultStepRegistry(): StepRegistry {
  const r = makeStepRegistry();
  r.registerAll([
    queryParseStep,
    queryTemplateStep,
    queryEmbedStep,
    retrieveHybridStep,
    hitRerankStep,
    hitSpanScoreStep,
    resultAssembleStep,
    // 阶段 3：generate 域 / two-hop 域 / hit.mergeRrf
    generateSummarizeStep,
    queryRewriteStep,
    queryExpandStep,
    twoHopInitStep,
    twoHopMergeStateStep,
    hitMergeRrfStep,
  ]);
  return r;
}

export interface EmbedderBackendConfig {
  readonly backendId: string;
  readonly createEmbedder: () => IEmbedder;
  /** 可选交叉校验：声明维度 ≠ warmup 探测的实际维度 → load 失败；正常不传 */
  readonly dimension?: number;
  readonly deviceClass?: "local" | "remote";
}

export interface RerankerBackendConfig {
  readonly backendId: string;
  readonly ggufPath: string;
  readonly minScore?: number;
}

/** Generate 后端配置（阶段 3：两跳 summarize/rewrite；P3-D6） */
export type GeneratorBackendConfig =
  | {
      readonly provider: "llamacpp";
      readonly backendId: string;
      readonly modelPath: string;
      readonly gpuLayers?: number;
      readonly temperature?: number;
      readonly maxTokens?: number;
    }
  | {
      readonly provider: "openai-compatible" | "ollama";
      readonly backendId: string;
      readonly baseUrl: string;
      readonly modelId: string;
      readonly apiKey?: string;
      readonly temperature?: number;
      readonly maxTokens?: number;
    };

/**
 * 构建 AppLayer（不含 StoreRead —— StoreRead 需运行期 dbPath，由 Surface 创建）。
 *
 * StoreRead backend 注册到 BackendRegistry（供 compile 校验角色绑定），
 * 但 FoldRuntime.storeRead 由 Surface 直接构造（打开 sqlite）。
 */
export function makeAppLayer(args: {
  embedder: EmbedderBackendConfig;
  rerankerEnabled: boolean;
  reranker?: RerankerBackendConfig;
  /** sqlite DB 路径（StoreRead 读旧索引） */
  dbPath: string;
  /** Generate 后端（阶段 3；缺省不注册——仅 search.default 可用） */
  generator?: GeneratorBackendConfig;
}): AppLayer {
  const registry = makeDefaultStepRegistry();
  const backendRegistry = makeBackendRegistry();
  const profileTable = makeProfileTable();
  const modelPool = makeModelPool("immediate");

  // EmbedQuery backend
  backendRegistry.register(makeEmbedQueryFactory(args.embedder));
  profileTable.bind({
    name: "embed.query.default",
    role: Roles.EmbedQuery,
    backend: args.embedder.backendId,
  });

  // Rerank backend（如果启用）
  if (args.rerankerEnabled && args.reranker) {
    backendRegistry.register(makeRerankLlamacppFactory(args.reranker));
    profileTable.bind({
      name: "rerank.default",
      role: Roles.Rerank,
      backend: args.reranker.backendId,
    });
  }

  // Generate backend（阶段 3，P3-D6：native uninterruptible / remote tryPromise）
  if (args.generator) {
    const g = args.generator;
    const factory =
      g.provider === "llamacpp"
        ? makeGenerateLlamacppFactory({
            backendId: g.backendId,
            modelPath: g.modelPath,
            gpuLayers: g.gpuLayers,
            temperature: g.temperature,
            maxTokens: g.maxTokens,
          })
        : makeGenerateRemoteFactory({
            backendId: g.backendId,
            provider: g.provider,
            baseUrl: g.baseUrl,
            modelId: g.modelId,
            apiKey: g.apiKey,
            temperature: g.temperature,
            maxTokens: g.maxTokens,
          });
    backendRegistry.register(factory);
    profileTable.bind({
      name: "generate.default",
      role: Roles.Generate,
      backend: g.backendId,
    });
  }

  // StoreRead backend（读旧索引；不走 ModelPool；索引维度由 load 时自磁盘探测）
  const storeId = "store.read.sqlite";
  backendRegistry.register(
    makeStoreReadFactory({ backendId: storeId, dbPath: args.dbPath }),
  );
  profileTable.bind({ name: "store.read.default", role: Roles.StoreRead, backend: storeId });

  return { registry, backendRegistry, profileTable, modelPool };
}

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 2：索引侧 AppLayer（EmbedIndex + StoreWrite + corpus/index ops）
// ─────────────────────────────────────────────────────────────────────────────

/** 注册全部阶段 2 索引侧步骤（含转换节点） */
export function makeIndexStepRegistry(): StepRegistry {
  const r = makeStepRegistry();
  r.registerAll([
    enumerateStep,
    watchStep,
    pruneStep,
    parseStep,
    embedStep,
    storeStep,
    markCompleteStep,
    collectStepFor("util.collect.fileevent", FILE_EVENT),
    fromIterableStepFor("util.fromIterable.fileevent", FILE_EVENT),
    collectStepFor("util.collect.chunk-batch", CHUNK_BATCH),
    fromIterableStepFor("util.fromIterable.chunk-batch", CHUNK_BATCH),
    collectStepFor("util.collect.embedded-chunk-batch", EMBEDDED_CHUNK_BATCH),
    fromIterableStepFor("util.fromIterable.embedded-chunk-batch", EMBEDDED_CHUNK_BATCH),
  ]);
  return r;
}

export interface IndexAppLayer {
  readonly registry: StepRegistry;
  readonly backendRegistry: BackendRegistry;
  readonly profileTable: ProfileTable;
  readonly modelPool: ModelPool;
  /** StoreWrite 服务实例（Surface 直接构造进 FoldRuntime.storeWrite） */
  readonly storeWrite: LoadedStoreWrite;
}

export interface EmbedIndexBackendConfig {
  readonly backendId: string;
  readonly createEmbedder: () => IEmbedder;
  readonly deviceClass?: "local" | "remote";
}

/**
 * 构建索引侧 AppLayer（EmbedIndex 走 ModelPool；StoreWrite 是进程级服务）。
 * storeWrite 实例由本函数 load 并返回，Surface 负责在 run 结束后 close。
 */
export async function makeIndexAppLayer(args: {
  embedder: EmbedIndexBackendConfig;
  dbPath: string;
  workspacePath: string;
  provider: string;
  modelId: string;
}): Promise<IndexAppLayer> {
  const registry = makeIndexStepRegistry();
  const backendRegistry = makeBackendRegistry();
  const profileTable = makeProfileTable();
  const modelPool = makeModelPool("immediate");

  backendRegistry.register(
    makeEmbedIndexFactory({
      backendId: args.embedder.backendId,
      createEmbedder: args.embedder.createEmbedder,
      deviceClass: args.embedder.deviceClass,
    }),
  );
  profileTable.bind({
    name: "embed.index.default",
    role: Roles.EmbedIndex,
    backend: args.embedder.backendId,
  });

  const storeId = "store.write.sqlite";
  const storeFactory = makeStoreWriteFactory({
    backendId: storeId,
    dbPath: args.dbPath,
    workspacePath: args.workspacePath,
    provider: args.provider,
    modelId: args.modelId,
  });
  backendRegistry.register(storeFactory);
  profileTable.bind({ name: "store.write.default", role: Roles.StoreWrite, backend: storeId });

  // StoreWrite 不走 ModelPool（无模型资源），Surface 直接 load 后注入 FoldRuntime
  const storeWrite = (await Effect.runPromise(storeFactory.load(
    profileTable.resolve(Roles.StoreWrite),
  ))) as LoadedStoreWrite;

  return { registry, backendRegistry, profileTable, modelPool, storeWrite };
}
