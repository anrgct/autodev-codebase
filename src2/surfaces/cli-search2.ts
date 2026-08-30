/**
 * CLI Surface —— `codebase search2` 命令（设计 §13.1 / §3 L4）
 *
 * 这是阶段 1 的新入口（独立子命令，与旧 `codebase search` 并存，阶段 5 切换时改名）。
 * 流程：加载配置 → 构建 AppLayer → 编译 Plan（+patch）→ runCliSurface(foldPlan) → 渲染。
 *
 * 复用 phase0 的 runCliSurface（单一 Surface 边界 + 错误归并，约束 #1/#4）。
 */
import { Effect, Scope, Context } from "effect";
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import { parse as parseJsonc } from "jsonc-parser";
import { LlamaCppEmbedder } from "../../src/code-index/embedders/llamacpp";
import { runCliSurface } from "../probes/effect-lifecycle";
import { makeAppLayer, type AppLayer } from "../platform/node/app-layer";
import { compilePlan } from "../kernel/compiler/compiler";
import { foldPlan, type FoldRuntime } from "../kernel/compiler/fold";
import { explain, type ExplainOutput } from "../kernel/compiler/explain";
import { makeRunContext } from "../kernel/runtime/run-context";
import type { RunReport } from "../kernel/report/run-report";
import { searchDefaultPlan } from "../plans/search-default";
import type { PlanPatch } from "../kernel/patch/schema";
import { SEARCH_INPUT, HIT_SET, type SearchInput } from "../contracts/contract";
import type { HitSet, Hit } from "../contracts/hit";
import { Roles } from "../capability/roles";
import type { StoreReadService } from "../capability/services";
import type { DomainError } from "../probes/schema-proto";

// ─────────────────────────────────────────────────────────────────────────────
// 配置读取（jsonc，含注释）
// ─────────────────────────────────────────────────────────────────────────────
interface Search2Config {
  embedderProvider: string;
  embedderGgufPath?: string;
  embedderModelId?: string;
  embedderModelDimension?: number;
  embedderLlamaCppGpuLayers?: number;
  embedderLlmInstructionPrefix?: boolean;
  rerankerEnabled: boolean;
  rerankerProvider?: string;
  rerankerGgufPath?: string;
  rerankerBatchSize?: number;
  rerankerConcurrency?: number;
  rerankerMinScore?: number;
  hybridSearchEnabled?: boolean;
  hybridSearchDenseWeight?: number;
  hybridSearchSparseWeight?: number;
  vectorSearchMaxResults?: number;
  vectorSearchMinScore?: number;
}

function loadConfig(workspacePath: string): Search2Config {
  const configPath = path.join(workspacePath, "autodev-config.json");
  const text = readFileSync(configPath, "utf-8");
  return parseJsonc(text) as Search2Config;
}

function computeDbPath(workspacePath: string): string {
  // 匹配旧 SQLiteVectorStore 路径格式（D11：磁盘数据格式冻结）
  const hash = createHash("sha256").update(workspacePath).digest("hex").substring(0, 16);
  return path.join(os.homedir(), ".autodev-cache", "vector-store", `ws-${hash}`, "index.db");
}

// ─────────────────────────────────────────────────────────────────────────────
// runSearch2：核心运行函数
// ─────────────────────────────────────────────────────────────────────────────

export interface Search2Result {
  readonly ok: boolean;
  readonly hitset?: HitSet;
  readonly error?: DomainError;
  readonly report: RunReport;
  readonly explain?: ExplainOutput;
}

export async function runSearch2(args: {
  query: string;
  workspacePath: string;
  pathFilters?: string[];
  limit?: number;
  minScore?: number;
  patches?: PlanPatch[];
  explainOnly?: boolean;
}): Promise<Search2Result> {
  const config = loadConfig(args.workspacePath);
  const dbPath = computeDbPath(args.workspacePath);

  // 1. 构建 AppLayer
  const appLayer = makeAppLayer({
    embedder: {
      backendId: "embed.query.llamacpp",
      createEmbedder: () =>
        new LlamaCppEmbedder(config.embedderGgufPath!, config.embedderLlamaCppGpuLayers),
      deviceClass: "local",
    },
    rerankerEnabled: config.rerankerEnabled,
    reranker: config.rerankerEnabled
      ? {
          backendId: "rerank.llamacpp",
          ggufPath: config.rerankerGgufPath!,
          minScore: config.rerankerMinScore,
        }
      : undefined,
    dbPath,
  });

  // 2. 编译 Plan（+ patch）
  const patches = args.patches ?? [];
  const compiled = compilePlan(searchDefaultPlan, {
    registry: appLayer.registry,
    profileTable: appLayer.profileTable,
    backendRegistry: appLayer.backendRegistry,
  }, patches);

  // 2b. 编译期静态输出（--explain 展示 + RunReport bindings 归因，纯计算无副作用）
  const explainOutput = explain(compiled, {
    registry: appLayer.registry,
    profileTable: appLayer.profileTable,
    backendRegistry: appLayer.backendRegistry,
  });

  // 2c. --explain：只编译不执行
  if (args.explainOnly) {
    const ctx = makeRunContext({
      planId: compiled.plan.id,
      planVersion: compiled.plan.version,
      planFingerprint: compiled.fingerprint,
    });
    const report = ctx.report.toRunReport({
      runId: ctx.runId,
      startedAt: ctx.startedAt,
      durationMs: 0,
      status: "success",
    });
    return { ok: true, report, explain: explainOutput };
  }

  // 3. Surface 输入
  const input: SearchInput = {
    query: args.query,
    pathFilters: args.pathFilters,
    limit: args.limit ?? config.vectorSearchMaxResults,
    minScore: args.minScore ?? config.vectorSearchMinScore,
  };

  // 4. RunContext（bindings 来自编译期 explain，报告角色归因用）
  const ctx = makeRunContext({
    planId: compiled.plan.id,
    planVersion: compiled.plan.version,
    planFingerprint: compiled.fingerprint,
    patches: patches.map((p) => ({ op: p.op, node: "node" in p ? p.node : undefined })),
    bindings: explainOutput.bindings,
  });

  // 5. 构建 program（scoped：StoreRead load/dispose + fold）
  const program: Effect.Effect<HitSet, DomainError, Scope.Scope> = Effect.gen(function* (_) {
    // load StoreRead（无模型角色，不走 ModelPool）
    const storeProfile = appLayer.profileTable.resolve(Roles.StoreRead);
    const storeBackend = appLayer.backendRegistry.resolve(storeProfile.backend);
    const storeModel = yield* _(storeBackend.load(storeProfile));
    const storeRead = storeModel as unknown as Context.Tag.Service<typeof StoreReadService>;
    // StoreRead dispose finalizer
    yield* _(Effect.addFinalizer(() => storeBackend.dispose(storeModel)));

    const runtime: FoldRuntime = {
      modelPool: appLayer.modelPool,
      profileTable: appLayer.profileTable,
      backendRegistry: appLayer.backendRegistry,
      storeRead,
      recorder: ctx.report,
    };
    return yield* _(foldPlan<SearchInput, HitSet>(compiled, input, runtime));
  });

  // 6. 运行（单一 Surface 边界 + 错误归并）
  const t0 = Date.now();
  const surface = await runCliSurface(program);
  const durationMs = Date.now() - t0;

  // 7. RunReport（counts/distributions：从最终 HitSet 投影；resources：ModelPool 加载/驱逐计数）
  if (surface.ok) {
    ctx.report.recordFinalHitset(surface.value);
  }
  ctx.report.setResources({
    modelLoads: appLayer.modelPool.loadCount,
    evictions: appLayer.modelPool.evictionCount,
  });
  const report = ctx.report.toRunReport({
    runId: ctx.runId,
    startedAt: ctx.startedAt,
    durationMs,
    status: surface.ok ? "success" : "failed",
    error: surface.ok ? undefined : { tag: surface.error._tag, message: surface.error.message },
  });

  return {
    ok: surface.ok,
    hitset: surface.ok ? surface.value : undefined,
    error: surface.ok ? undefined : surface.error,
    report,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 渲染（搬自旧 search.ts formatSearchResults，简化适配 HitSet）
// ─────────────────────────────────────────────────────────────────────────────

export function renderHitSet(hitset: HitSet, query: string): string {
  if (hitset.hits.length === 0) {
    return `No results found for query: "${query}"`;
  }

  const byFile = new Map<string, Hit[]>();
  for (const h of hitset.hits) {
    const fp = h.span.source.relPath;
    if (!byFile.has(fp)) byFile.set(fp, []);
    byFile.get(fp)!.push(h);
  }

  const fileBlocks: string[] = [];
  for (const [filePath, hits] of byFile) {
    hits.sort((a, b) => b.score - a.score);
    const snippets = hits.map((h) => {
      const li = `(L${h.span.startLine}-${h.span.endLine})`;
      return `${li}\n${h.codeChunk}`;
    });
    const top = hits[0].score.toFixed(3);
    const cnt = hits.length > 1 ? ` | ${hits.length} snippets` : "";
    fileBlocks.push(`${"=".repeat(50)}\nFile: "${filePath}" (top=${top})${cnt}\n\n${snippets.join("\n" + "─".repeat(5) + "\n")}`);
  }

  const total = hitset.hits.length;
  return `Found ${total} result${total > 1 ? "s" : ""} in ${byFile.size} file${byFile.size > 1 ? "s" : ""} for: "${query}"\n\n${fileBlocks.join("\n\n")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// commander 命令
// ─────────────────────────────────────────────────────────────────────────────

export function createSearch2Command(): Command {
  const command = new Command("search2");
  command
    .description("Search using the new composable kernel (phase 1)")
    .argument("<query>", "Search query")
    .option("-p, --path <path>", "Working directory path", ".")
    .option("-f, --path-filters <filters>", "Path filter patterns (comma-separated)")
    .option("-l, --limit <number>", "Maximum results")
    .option("-S, --min-score <number>", "Minimum score")
    .option("--explain", "Compile and print plan without executing")
    .option("--json", "Output as JSON")
    .option("--report", "Print RunReport JSON after execution")
    .option("--demo", "Use demo workspace")
    .action(async (query: string, options: { path?: string; pathFilters?: string; limit?: string; minScore?: string; explain?: boolean; json?: boolean; report?: boolean; demo?: boolean }) => {
      const workspacePath = options.demo
        ? path.resolve(process.cwd(), "demo")
        : path.resolve(options.path ?? ".");

      const pathFilters = options.pathFilters?.split(",").map((s) => s.trim()).filter(Boolean);
      const limit = options.limit ? parseInt(options.limit, 10) : undefined;
      const minScore = options.minScore ? parseFloat(options.minScore) : undefined;

      try {
        const result = await runSearch2({
          query,
          workspacePath,
          pathFilters,
          limit,
          minScore,
          explainOnly: options.explain,
        });

        if (options.explain && result.explain) {
          console.log(JSON.stringify(result.explain, null, 2));
          return;
        }

        if (!result.ok) {
          console.error(`Search failed: [${result.error!._tag}] ${result.error!.message}`);
          process.exit(1);
        }

        if (options.json) {
          console.log(JSON.stringify(result.hitset, null, 2));
        } else {
          console.log(renderHitSet(result.hitset!, query));
        }

        // --report：运行期 RunReport 追加在正常输出之后（成功/失败都有报告）
        if (options.report) {
          console.log(
            `\n===== RunReport (plan: ${result.report.planId}, status: ${result.report.status}, ${result.report.durationMs}ms) =====\n`,
          );
          console.log(JSON.stringify(result.report, null, 2));
        }
      } catch (e) {
        console.error(`Search2 error: ${(e as Error).message}`);
        process.exit(1);
      }
    });

  return command;
}
