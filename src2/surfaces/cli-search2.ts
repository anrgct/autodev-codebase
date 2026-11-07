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
import { makeAppLayer, type AppLayer, type GeneratorBackendConfig } from "../platform/node/app-layer";
import { compilePlan } from "../kernel/compiler/compiler";
import { foldPlan, type FoldRuntime } from "../kernel/compiler/fold";
import { explain, type ExplainOutput } from "../kernel/compiler/explain";
import { makeRunContext } from "../kernel/runtime/run-context";
import type { RunReport } from "../kernel/report/run-report";
import { searchDefaultPlan } from "../plans/search-default";
import { searchTwoHopPlan, twoHopPolicyPatches } from "../plans/search-two-hop";
import { searchMultiQueryPlan, multiQueryPolicyPatches } from "../plans/search-multi-query";
import type { PlanTemplate } from "../plans/template";
import type { PlanPatch } from "../kernel/patch/schema";
import { SEARCH_INPUT, HIT_SET, type SearchInput } from "../contracts/contract";
import type { HitSet, Hit } from "../contracts/hit";
import { Roles } from "../capability/roles";
import type { StoreReadService } from "../capability/services";
import { validateLimit } from "../capability/backends/store-read";
import type { DomainError } from "../probes/schema-proto";

/** 可选 Plan 模板（--plan 选择，P3-D8：配置触发非脚本触发） */
export type Search2PlanId = "default" | "two-hop" | "multi-query";

/** 模板注册表：每个模板自带策略钩子（Region id/阈值语义留在领域模板内） */
const PLAN_TEMPLATES: Record<Search2PlanId, PlanTemplate> = {
  default: { plan: searchDefaultPlan },
  "two-hop": { plan: searchTwoHopPlan, policyPatches: twoHopPolicyPatches },
  "multi-query": { plan: searchMultiQueryPlan, policyPatches: multiQueryPolicyPatches },
};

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
  // Generate（阶段 3：两跳 summarize/rewrite；复用 summarizer* 配置族）
  summarizerProvider?: string;
  summarizerLlamaCppModelPath?: string;
  summarizerLlamaCppGpuLayers?: number;
  summarizerTemperature?: number;
  summarizerOllamaBaseUrl?: string;
  summarizerOllamaModelId?: string;
  summarizerOpenAiCompatibleBaseUrl?: string;
  summarizerOpenAiCompatibleModelId?: string;
  summarizerOpenAiCompatibleApiKey?: string;
}

function loadConfig(workspacePath: string): Search2Config {
  const configPath = path.join(workspacePath, "autodev-config.json");
  const text = readFileSync(configPath, "utf-8");
  return parseJsonc(text) as Search2Config;
}

/** 从配置构造 Generate 后端（未配置 summarizer 返回 undefined——仅 default plan 可用） */
function generatorFromConfig(config: Search2Config): GeneratorBackendConfig | undefined {
  const provider = config.summarizerProvider;
  if (!provider) return undefined;
  if (provider === "llamacpp") {
    if (!config.summarizerLlamaCppModelPath) return undefined;
    return {
      provider: "llamacpp",
      backendId: "generate.llamacpp",
      modelPath: config.summarizerLlamaCppModelPath,
      gpuLayers: config.summarizerLlamaCppGpuLayers,
    };
  }
  if (provider === "ollama") {
    if (!config.summarizerOllamaBaseUrl || !config.summarizerOllamaModelId) return undefined;
    return {
      provider: "ollama",
      backendId: "generate.ollama",
      baseUrl: config.summarizerOllamaBaseUrl,
      modelId: config.summarizerOllamaModelId,
    };
  }
  if (provider === "openai-compatible") {
    if (!config.summarizerOpenAiCompatibleBaseUrl || !config.summarizerOpenAiCompatibleModelId) {
      return undefined;
    }
    return {
      provider: "openai-compatible",
      backendId: "generate.openai-compatible",
      baseUrl: config.summarizerOpenAiCompatibleBaseUrl,
      modelId: config.summarizerOpenAiCompatibleModelId,
      apiKey: config.summarizerOpenAiCompatibleApiKey,
    };
  }
  return undefined;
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

function computeDbPath(workspacePath: string): string {
  // 匹配旧 SQLiteVectorStore 路径格式（D11：磁盘数据格式冻结）
  const hash = createHash("sha256").update(workspacePath).digest("hex").substring(0, 16);
  return path.join(os.homedir(), ".autodev-cache", "vector-store", `ws-${hash}`, "index.db");
}

export async function runSearch2(args: {
  query: string;
  workspacePath: string;
  pathFilters?: string[];
  limit?: number;
  minScore?: number;
  patches?: PlanPatch[];
  explainOnly?: boolean;
  /** Plan 模板（P3-D8：--plan 配置触发） */
  plan?: Search2PlanId;
  /** Run 级并发上限（P3-D7 runMax；缺省 8） */
  maxConcurrency?: number;
  /** 迭代预算（BudgetLedger iterations；缺省无限制） */
  budgetIterations?: number;
  /** artifact 内容落盘（§10.3） */
  traceContent?: boolean;
  /** Region 策略覆盖（P3-D8：经 setPolicy patch；目标 Region 由 plan 模板决定） */
  maxIterations?: number;
  gainThreshold?: number;
  concurrency?: number;
  /** 显式关闭的 Loop 终止规则 kind（如 "gainBelow"，见 --disable-rule） */
  disableRules?: string[];
}): Promise<Search2Result> {
  const config = loadConfig(args.workspacePath);
  const dbPath = computeDbPath(args.workspacePath);
  const planId = args.plan ?? "default";
  const template = PLAN_TEMPLATES[planId];
  const generator = generatorFromConfig(config);

  // P3-D8：Region 策略经 setPolicy patch 覆盖。Region id 与阈值语义（如 2× 单跳产出）
  // 由模板自身的 policyPatches 派生，Surface 只提供归一化输入：effectiveLimit 与
  // StoreRead 的钳制/缺省（DEFAULT_LIMIT/MAX_LIMIT）对齐，避免两边漂移。
  const effectiveLimit = validateLimit(args.limit ?? config.vectorSearchMaxResults);
  const policyPatches =
    template.policyPatches?.({
      effectiveLimit,
      maxIterations: args.maxIterations,
      gainThreshold: args.gainThreshold,
      concurrency: args.concurrency,
      disableRules: args.disableRules,
    }) ?? [];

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
    generator,
  });

  // 2. 编译 Plan（+ patch）
  const patches = [...(args.patches ?? []), ...policyPatches];
  const compileCtx = {
    registry: appLayer.registry,
    profileTable: appLayer.profileTable,
    backendRegistry: appLayer.backendRegistry,
    policy: args.maxConcurrency !== undefined ? { maxConcurrency: args.maxConcurrency } : undefined,
  };
  const compiled = compilePlan(template.plan as never, compileCtx, patches);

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

  // 4. RunContext（bindings 来自编译期 explain，报告角色归因用；预算账本 P3-D4）
  const ctx = makeRunContext({
    planId: compiled.plan.id,
    planVersion: compiled.plan.version,
    planFingerprint: compiled.fingerprint,
    patches: patches.map((p) => ({ op: p.op, node: "node" in p ? p.node : undefined })),
    bindings: explainOutput.bindings,
    budget: args.budgetIterations !== undefined ? { iterations: args.budgetIterations } : undefined,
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
      ledger: ctx.ledger, // P3-D4：iterations 维度（BudgetExhausted 正常终止）
      maxConcurrency: args.maxConcurrency, // P3-D7 runMax
      traceContent: args.traceContent, // §10.3：显式允许 artifact 内容落盘
    };
    return yield* _(foldPlan<SearchInput, HitSet>(compiled, input, runtime));
  });

  // 6. 运行（单一 Surface 边界 + 错误归并）
  const t0 = Date.now();
  const surface = await runCliSurface(program);
  const durationMs = Date.now() - t0;

  // 7. RunReport（counts/distributions：从最终 HitSet 投影；resources：ModelPool 计数 + 峰值并发）
  if (surface.ok) {
    ctx.report.recordFinalHitset(surface.value);
  }
  ctx.report.setResources({
    modelLoads: appLayer.modelPool.loadCount,
    evictions: appLayer.modelPool.evictionCount,
    peakConcurrency: Math.max(
      ctx.report["resources"].peakConcurrency,
      appLayer.modelPool.peakCalls,
    ),
  });
  // 状态映射：成功路径上退化标记（BudgetExhausted 正常终止）→ degraded，不伪装 success
  const status = !surface.ok ? "failed" : ctx.report.isDegraded ? "degraded" : "success";
  const report = ctx.report.toRunReport({
    runId: ctx.runId,
    startedAt: ctx.startedAt,
    durationMs,
    status,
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
// RunReport 缩略摘要（--report 时先打印，再追加完整 JSON）
// ─────────────────────────────────────────────────────────────────────────────

/** 报告内容预览截断长度（缩略行内；完整内容在随后的 JSON 里） */
const REPORT_PREVIEW_LEN = 80;

/**
 * 把 RunReport 压成人类可读的缩略块：概览 / 终止决策 / steps / artifacts / patches。
 * 详细字段（bindings、distributions、artifact 完整 content 等）仍以完整 JSON 输出为准。
 */
export function renderReportSummary(report: RunReport): string {
  const lines: string[] = [];
  const r = report.resources;
  const c = report.control;

  lines.push(`=== RunReport 概览 ===`);
  lines.push(`runId    : ${report.runId}`);
  lines.push(`plan     : ${report.planId} v${report.planVersion}`);
  lines.push(`status   : ${report.status}  duration=${report.durationMs}ms`);
  lines.push(`counts   : ${JSON.stringify(report.counts)}`);
  lines.push(
    `resources: modelLoads=${r.modelLoads} cacheHits=${r.cacheHits} evictions=${r.evictions} peakConcurrency=${r.peakConcurrency}`,
  );
  lines.push(
    `control  : degraded=${c.degraded} cancelled=${c.cancelled}` +
      (c.budgetConsumed ? ` budget=${c.budgetConsumed}` : "") +
      (report.error ? ` error=[${report.error.tag}] ${report.error.message}` : ""),
  );

  if (c.terminations && c.terminations.length > 0) {
    lines.push("", "=== 终止决策 (terminations) ===");
    for (const t of c.terminations) {
      lines.push(
        `  [${t.kind}] region=${t.regionId} rule=${t.rule}` +
          (t.observed !== undefined ? ` observed=${t.observed}` : "") +
          ` iterations=${t.iterations}` +
          (t.remainingBudget !== undefined ? ` remainingBudget=${t.remainingBudget}` : ""),
      );
    }
  }

  if (c.concurrencyClamps && c.concurrencyClamps.length > 0) {
    lines.push("", "=== 并发 clamp ===");
    for (const cl of c.concurrencyClamps) {
      lines.push(`  ${cl.target}: declared=${cl.declared} effective=${cl.effective}`);
    }
  }

  if (report.steps.length > 0) {
    lines.push("", "=== steps ===");
    for (const s of report.steps) {
      lines.push(
        `  ${s.nodeId}  duration=${s.durationMs}ms` +
          (s.acquireMs !== undefined ? ` acquire=${s.acquireMs}ms` : "") +
          (s.elements !== undefined ? ` elements=${s.elements}` : ""),
      );
    }
  }

  if (report.artifacts.length > 0) {
    lines.push("", "=== artifacts ===");
    for (const a of report.artifacts) {
      let preview = "";
      if (a.content !== undefined) {
        const oneLine = a.content.replace(/\s+/g, " ");
        const cut =
          oneLine.length > REPORT_PREVIEW_LEN
            ? oneLine.slice(0, REPORT_PREVIEW_LEN) + "…"
            : oneLine;
        preview = ` content=${cut}`;
      }
      lines.push(
        `  ${a.name}  schema=${a.schemaId ?? "-"} size=${a.size ?? "-"}${preview}`,
      );
    }
  }

  if (report.patches.length > 0) {
    lines.push("", "=== patches ===");
    for (const p of report.patches) {
      lines.push(`  ${p.node !== undefined ? `${p.op} ${p.node}` : p.op}`);
    }
  }

  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// commander 命令
// ─────────────────────────────────────────────────────────────────────────────

/**
 * process.exit 前等待异步 native dispose（与 index2 同款）：模型 dispose 经
 * runFork 异步执行，直接 exit 会在 Metal 静态析构时触发 GGML_ASSERT（native abort）。
 */
async function exitWith(code: number): Promise<never> {
  await new Promise((r) => setTimeout(r, 800));
  process.exit(code);
}

export function createSearch2Command(): Command {
  const command = new Command("search2");
  command
    .description("Search using the new composable kernel (phase 1-3)")
    .argument("<query>", "Search query")
    .option("-p, --path <path>", "Working directory path", ".")
    .option("-f, --path-filters <filters>", "Path filter patterns (comma-separated)")
    .option("-l, --limit <number>", "Maximum results")
    .option("-S, --min-score <number>", "Minimum score")
    .option("--plan <plan>", "Plan template: default | two-hop | multi-query (P3-D8)", "default")
    .option("--explain", "Compile and print plan without executing")
    .option("--json", "Output as JSON")
    .option("--report", "Print RunReport JSON after execution")
    .option("--trace-content", "Allow artifact content in RunReport (§10.3); with --report also prints full JSON")
    .option("--max-concurrency <number>", "Run-level concurrency cap / runMax (P3-D7)")
    .option("--budget-iterations <number>", "Iteration budget (Loop rounds, P3-D4)")
    .option("--max-iterations <number>", "two-hop: hopLimit override (setPolicy)")
    .option("--gain-threshold <number>", "two-hop: gainBelow threshold override (setPolicy)")
    .option("--disable-rule <kinds>", "two-hop: disable termination rules (comma-separated: gainBelow,enoughHits)")
    .option("--branch-concurrency <number>", "multi-query: FanOut concurrency override (setPolicy)")
    .option("--demo", "Use demo workspace")
    .action(async (query: string, options: { path?: string; pathFilters?: string; limit?: string; minScore?: string; plan?: string; explain?: boolean; json?: boolean; report?: boolean; traceContent?: boolean; maxConcurrency?: string; budgetIterations?: string; maxIterations?: string; gainThreshold?: string; branchConcurrency?: string; disableRule?: string; demo?: boolean }) => {
      const workspacePath = options.demo
        ? path.resolve(process.cwd(), "demo")
        : path.resolve(options.path ?? ".");

      const pathFilters = options.pathFilters?.split(",").map((s) => s.trim()).filter(Boolean);
      const limit = options.limit ? parseInt(options.limit, 10) : undefined;
      const minScore = options.minScore ? parseFloat(options.minScore) : undefined;
      const plan = (options.plan ?? "default") as Search2PlanId;
      if (!(plan in PLAN_TEMPLATES)) {
        console.error(`Unknown plan "${options.plan}" (available: ${Object.keys(PLAN_TEMPLATES).join(", ")})`);
        process.exit(1);
      }

      try {
        const result = await runSearch2({
          query,
          workspacePath,
          pathFilters,
          limit,
          minScore,
          explainOnly: options.explain,
          plan,
          traceContent: options.traceContent,
          maxConcurrency: options.maxConcurrency ? parseInt(options.maxConcurrency, 10) : undefined,
          budgetIterations: options.budgetIterations
            ? parseInt(options.budgetIterations, 10)
            : undefined,
          maxIterations: options.maxIterations ? parseInt(options.maxIterations, 10) : undefined,
          gainThreshold: options.gainThreshold ? parseFloat(options.gainThreshold) : undefined,
          concurrency: options.branchConcurrency ? parseInt(options.branchConcurrency, 10) : undefined,
          disableRules: options.disableRule
            ? options.disableRule.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
        });

        if (options.explain && result.explain) {
          console.log(JSON.stringify(result.explain, null, 2));
          return;
        }

        if (!result.ok) {
          console.error(`Search failed: [${result.error!._tag}] ${result.error!.message}`);
          await exitWith(1);
        }

        if (options.json) {
          console.log(JSON.stringify(result.hitset, null, 2));
        } else {
          console.log(renderHitSet(result.hitset!, query));
        }

        // --report：缩略概览（人读）；--report --trace-content 再追加完整 JSON（机器读）
        if (options.report) {
          console.log(
            `\n----- RunReport (plan: ${result.report.planId}, status: ${result.report.status}, ${result.report.durationMs}ms) -----\n`,
          );
          console.log(renderReportSummary(result.report));
          // 完整 JSON 仅在同时指定 --trace-content 时输出（--report 本身只给概览）
          if (options.traceContent) {
            console.log("\n----- 完整 RunReport JSON -----\n");
            console.log(JSON.stringify(result.report, null, 2));
          }
        }
      } catch (e) {
        console.error(`Search2 error: ${(e as Error).message}`);
        await exitWith(1);
      }
    });

  return command;
}
