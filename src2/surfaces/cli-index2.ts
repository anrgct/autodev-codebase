/**
 * CLI Surface —— `codebase index2` 命令（阶段 2，设计 §13.1 / CR-S13）
 *
 * 与旧 `codebase index` 并存的独立子命令（阶段 5 切默认）。
 * 最小参数集（2026-08-30 需求确认）：一次性全量/增量 build + --force + --watch；
 * --dry-run / --clear-cache / --serve 不在本阶段。
 *
 * 流程：加载配置 → makeIndexAppLayer → 编译 Plan → runCliSurface(foldPlan) → 渲染。
 * --watch 用 race(program, SIGINT)（runMcpSurface 的取消形态）：Ctrl-C 触发
 * Fiber interruption → 流段 scope 关闭 → watcher 关闭 + lease 归还 + DB close。
 *
 * 进度事件（Wave 7 最小实现）：日志级——每个流式节点每 N 个元素打一行
 * （经 StepRecorder.streamElement 出口，不做交互式进度条）。
 */
import { Effect, Scope } from "effect";
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import { parse as parseJsonc } from "jsonc-parser";
import { LlamaCppEmbedder } from "../../src/code-index/embedders/llamacpp";
import { runCliSurface, runMcpSurface } from "../probes/effect-lifecycle";
import { makeIndexAppLayer } from "../platform/node/app-layer";
import { compilePlan } from "../kernel/compiler/compiler";
import { foldPlan } from "../kernel/compiler/fold";
import { makeRunContext } from "../kernel/runtime/run-context";
import type { RunReport } from "../kernel/report/run-report";
import { indexBuildPlan, indexWatchPlan } from "../plans/index-build";
import { type IndexInput, type IndexSummary } from "../contracts/contract";
import type { DomainError } from "../probes/schema-proto";

// ─────────────────────────────────────────────────────────────────────────────
// 配置读取（jsonc；provider/modelId 进 store 元数据，变更触发重建）
// ─────────────────────────────────────────────────────────────────────────────

interface Index2Config {
  embedderProvider: string;
  embedderGgufPath?: string;
  embedderLlamaCppGpuLayers?: number;
  embedderModelId?: string;
}

/**
 * modelId 派生（迁移自旧 service-factory._deriveModelIdFromGgufPath）：
 * llamacpp 系 provider 从 GGUF 路径取文件名去后缀。必须与旧 writer 写入
 * indexing_meta.embedder_model_id 的值逐字节一致，否则交替写时双方都判定
 * "模型变更"互相 drop 表（P2-D2 交替写兼容的关键）。
 */
function deriveModelId(config: Index2Config): string {
  const ggufPath =
    config.embedderProvider === "llamacpp"
      ? config.embedderGgufPath
      : undefined; // llamacpp-llm/llm2vec 留阶段 5 配置迁移时补
  if (ggufPath) {
    const basename = ggufPath.split("/").pop() || ggufPath;
    const name = basename.replace(/\.gguf$/i, "");
    if (name && name !== basename) return name;
  }
  return config.embedderModelId ?? "";
}

function loadConfig(workspacePath: string): Index2Config {
  const configPath = path.join(workspacePath, "autodev-config.json");
  const text = readFileSync(configPath, "utf-8");
  return parseJsonc(text) as Index2Config;
}

function computeDbPath(workspacePath: string): string {
  // 匹配旧 SQLiteVectorStore 路径格式（D11/P2-D2：磁盘数据格式冻结）
  const hash = createHash("sha256").update(workspacePath).digest("hex").substring(0, 16);
  return path.join(os.homedir(), ".autodev-cache", "vector-store", `ws-${hash}`, "index.db");
}

// ─────────────────────────────────────────────────────────────────────────────
// runIndex2：核心运行函数
// ─────────────────────────────────────────────────────────────────────────────

export interface Index2Result {
  readonly ok: boolean;
  readonly summary?: IndexSummary;
  readonly error?: DomainError;
  readonly report: RunReport;
}

/** 日志级进度：每个流式节点每 N 个元素打一行（Wave 7 最小实现） */
const PROGRESS_EVERY = 20;

export async function runIndex2(args: {
  workspacePath: string;
  force?: boolean;
  watch?: boolean;
  onProgress?: (line: string) => void;
}): Promise<Index2Result> {
  const config = loadConfig(args.workspacePath);
  const dbPath = computeDbPath(args.workspacePath);

  // 1. 构建 IndexAppLayer（StoreWrite 在此打开，run 结束由 program finalizer close）
  const appLayer = await makeIndexAppLayer({
    embedder: {
      backendId: "embed.index.llamacpp",
      createEmbedder: () =>
        new LlamaCppEmbedder(config.embedderGgufPath!, config.embedderLlamaCppGpuLayers),
      deviceClass: "local",
    },
    dbPath,
    workspacePath: args.workspacePath,
    provider: config.embedderProvider,
    modelId: deriveModelId(config),
  });

  // 2. 编译 Plan（build / watch 二选一，模板选择即运行形态切换）
  const plan = args.watch ? indexWatchPlan : indexBuildPlan;
  const compiled = compilePlan(plan, {
    registry: appLayer.registry,
    profileTable: appLayer.profileTable,
    backendRegistry: appLayer.backendRegistry,
  });

  // 3. RunContext + 进度 recorder（日志级进度事件，Wave 7）
  const ctx = makeRunContext({
    planId: compiled.plan.id,
    planVersion: compiled.plan.version,
    planFingerprint: compiled.fingerprint,
  });
  const progressCounts = new Map<string, number>();
  const log = args.onProgress ?? ((line: string) => console.log(line));
  // 进度输出节流：build 全量场景每 PROGRESS_EVERY 个元素打一行（避免上千文件刷屏）；
  // watch 增量的单次修改通常只有 1~2 个元素，20 阈值会完全遮蔽——无缓冲，每个元素都打。
  const progressEvery = args.watch ? 1 : PROGRESS_EVERY;
  const recorder = {
    stepStarted: (id: string) => ctx.report.stepStarted(id),
    stepFinished: (id: string, d: number, a?: number) => ctx.report.stepFinished(id, d, a),
    stepFailed: (id: string, e: DomainError) => ctx.report.stepFailed(id, e),
    streamElement: (id: string, elem: unknown, mode?: "step" | "pipe") => {
      ctx.report.streamElement(id, elem, mode ?? "pipe");
      const n = (progressCounts.get(id) ?? 0) + 1;
      progressCounts.set(id, n);
      if (n % progressEvery === 0) {
        log(`[index2] ${id}: ${n} elements`);
      }
    },
  };

  // 4. Surface 输入（workspaceId 按约定 = 绝对根路径，见 SourceRef 注释）
  const input: IndexInput = {
    workspacePath: args.workspacePath,
    workspaceId: args.workspacePath,
    ...(args.force ? { force: true } : {}),
  };

  // 5. program（fold 流段全程持有 lease；StoreWrite close/persist 由 finalizer 保证）
  const program: Effect.Effect<IndexSummary, DomainError, Scope.Scope> = Effect.gen(function* (_) {
    yield* _(
      Effect.addFinalizer(() =>
        appLayer.storeWrite.persistFileHashes().pipe(Effect.catchAll(() => Effect.void)),
      ),
    );
    yield* _(Effect.addFinalizer(() => appLayer.storeWrite.close()));
    return yield* _(
      foldPlan<IndexInput, IndexSummary>(compiled, input, {
        modelPool: appLayer.modelPool,
        profileTable: appLayer.profileTable,
        backendRegistry: appLayer.backendRegistry,
        storeWrite: appLayer.storeWrite,
        recorder,
      }),
    );
  });

  // 6. 运行（单一 Surface 边界；--watch 用 SIGINT race 取消）
  const t0 = Date.now();
  const surface = args.watch
    ? await runMcpSurface(program, makeSigintSignal())
    : await runCliSurface(program);
  const durationMs = Date.now() - t0;

  // 7. RunReport（成功/取消/失败三态都生成）
  ctx.report.setResources({
    modelLoads: appLayer.modelPool.loadCount,
    evictions: appLayer.modelPool.evictionCount,
  });
  const status: "success" | "failed" | "cancelled" = surface.ok
    ? "success"
    : surface.error._tag === "Cancelled"
      ? "cancelled"
      : "failed";
  const report = ctx.report.toRunReport({
    runId: ctx.runId,
    startedAt: ctx.startedAt,
    durationMs,
    status,
    error: surface.ok ? undefined : { tag: surface.error._tag, message: surface.error.message },
  });

  return {
    ok: surface.ok,
    summary: surface.ok ? surface.value : undefined,
    error: surface.ok ? undefined : surface.error,
    report,
  };
}

/** SIGINT → Effect 取消信号（Ctrl-C 触发流段 scope 关闭与资源释放） */
function makeSigintSignal(): Effect.Effect<unknown, never, never> {
  return Effect.async<void>((resume) => {
    const handler = () => {
      process.removeListener("SIGINT", handler);
      resume(Effect.void);
    };
    process.on("SIGINT", handler);
  });
}

/**
 * process.exit 前等待异步 native dispose（ModelPool immediate 的 dispose 经
 * runFork 异步执行；直接 exit 会在 Metal 静态析构时触发 GGML_ASSERT）。
 */
async function exitWith(code: number): Promise<never> {
  await new Promise((r) => setTimeout(r, 800));
  process.exit(code);
}

// ─────────────────────────────────────────────────────────────────────────────
// commander 命令
// ─────────────────────────────────────────────────────────────────────────────

export function createIndex2Command(): Command {
  const command = new Command("index2");
  command
    .description("Build code index using the new composable kernel (phase 2)")
    .option("-p, --path <path>", "Working directory path", ".")
    .option("-f, --force", "Force full reindex (ignore content fingerprints)")
    .option("-w, --watch", "Watch mode: incremental reindex on changes (Ctrl-C to stop)")
    .option("--report", "Print RunReport JSON after execution")
    .option("--demo", "Use demo workspace")
    .action(
      async (options: {
        path?: string;
        force?: boolean;
        watch?: boolean;
        report?: boolean;
        demo?: boolean;
      }) => {
        const workspacePath = options.demo
          ? path.resolve(process.cwd(), "demo")
          : path.resolve(options.path ?? ".");

        try {
          if (options.watch) {
            console.log(`[index2] watching ${workspacePath} (Ctrl-C to stop)...`);
          }
          const result = await runIndex2({ workspacePath, force: options.force, watch: options.watch });

          if (!result.ok) {
            console.error(`Index2 failed: [${result.error!._tag}] ${result.error!.message}`);
            if (options.report) console.log(JSON.stringify(result.report, null, 2));
            await exitWith(1);
          }

          const s = result.summary;
          if (s) {
            console.log(
              `[index2] done: ${s.filesIndexed} files, ${s.chunksUpserted} chunks ` +
                `(${result.report.durationMs}ms, plan=${result.report.planId})`,
            );
          }
          if (options.report) {
            console.log(`\n===== RunReport (status: ${result.report.status}) =====\n`);
            console.log(JSON.stringify(result.report, null, 2));
          }
        } catch (e) {
          console.error(`Index2 error: ${(e as Error).message}`);
          await exitWith(1);
        }
      },
    );

  return command;
}
