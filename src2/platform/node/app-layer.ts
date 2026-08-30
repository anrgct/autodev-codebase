/**
 * AppLayer 组合根 —— 把 BackendRegistry / ProfileTable / ModelPool / StepRegistry
 * 装配成一个可运行的单元（设计 §3 / §14 / D16）
 *
 * 新代码不依赖 IPlatformDependencies（设计 §2.7 / §14.1）。
 * 平台副作用（sqlite 打开、模型加载）只在 Backend 和明确边界出现。
 */
import type { IEmbedder } from "../../../src/code-index/interfaces/embedder";
import { makeStepRegistry, type StepRegistry } from "../../kernel/step/registry";
import { makeBackendRegistry, type BackendRegistry } from "../../capability/registry";
import { makeProfileTable, type ProfileTable } from "../../capability/profiles";
import { makeModelPool, type ModelPool } from "../../capability/pool/model-pool";
import { Roles } from "../../capability/roles";
import { makeEmbedQueryFactory } from "../../capability/backends/embed-query";
import { makeRerankLlamacppFactory } from "../../capability/backends/rerank";
import { makeStoreReadFactory } from "../../capability/backends/store-read";
import {
  queryParseStep,
  queryTemplateStep,
  queryEmbedStep,
  retrieveHybridStep,
  hitRerankStep,
  hitSpanScoreStep,
  resultAssembleStep,
} from "../../ops";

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

  // StoreRead backend（读旧索引；不走 ModelPool；索引维度由 load 时自磁盘探测）
  const storeId = "store.read.sqlite";
  backendRegistry.register(
    makeStoreReadFactory({ backendId: storeId, dbPath: args.dbPath }),
  );
  profileTable.bind({ name: "store.read.default", role: Roles.StoreRead, backend: storeId });

  return { registry, backendRegistry, profileTable, modelPool };
}
