/**
 * corpus 域步骤：enumerate / watch / prune（设计 §12.4 / D18）
 *
 * enumerate 与 watch 都输出 `Stream<FileEvent>`（源头步骤：值 → 流），
 * 下游共享尾部（prune → parse → embed → store）复用同一实现。
 *
 * 场景 E（仅查询不建索引）：enumerate/watch 只在本文件定义，
 * search 路径（search.default Plan）不引用本文件任何内容。
 */
import { Effect, Option, Schema, Stream } from "effect";
import fg from "fast-glob";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { StepDeclaration, PipeDeclaration } from "../../kernel/step/api";
import { INDEX_INPUT, FILE_EVENT_STREAM, type IndexInput } from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";
import type { FileEvent, FileChangeKind } from "../../contracts/fileevent";
import { Roles } from "../../capability/roles";
import { StoreWriteService } from "../../capability/services";
import { makeNodeIgnoreService, dirPrunePatterns } from "../../platform/node/ignore";
import { makeWorkspaceContext } from "../../workspace/context";
import { Transient, type DomainError } from "../../probes/schema-proto";

// 迁移源常量（scanner.ts / constants/index.ts）
import { scannerExtensions } from "../../../src/code-index/shared/supported-extensions";

const MAX_FILE_SIZE_BYTES = 1 * 1024 * 1024;
const MAX_LIST_FILES_LIMIT = 50_000;
const WATCH_DEBOUNCE_MS = 500;

/** 文件发现（两层过滤：fast-glob 剪枝 + ignore 规则，与旧 listFiles 一致） */
function listSupportedFiles(rootPath: string): Promise<string[]> {
  const ignoreService = makeNodeIgnoreService({ rootPath });
  return fg("**/*", {
    cwd: rootPath,
    absolute: true,
    markDirectories: true,
    dot: true,
    onlyFiles: false,
    ignore: dirPrunePatterns(),
  }).then((entries) =>
    ignoreService
      .filterFiles(entries.map(String).filter((p) => !p.endsWith("/")))
      .filter((p) => scannerExtensions.includes(path.extname(p).toLowerCase()))
      .slice(0, MAX_LIST_FILES_LIMIT),
  );
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function tryPromise<T>(p: Promise<T>, what: string): Effect.Effect<T, DomainError> {
  return Effect.tryPromise({
    try: () => p,
    catch: (e) => new Transient({ message: `${what} failed: ${String((e as Error)?.message ?? e)}` }),
  });
}

/** 读文件 → {content, hash}；失败/超大返回 null（旧 scanner 容忍语义） */
function readFileHashed(absPath: string): Promise<{ content: string; contentHash: string } | null> {
  return fs.promises
    .stat(absPath)
    .then((stat) => {
      if (stat.size > MAX_FILE_SIZE_BYTES) return null;
      return fs.promises.readFile(absPath, "utf-8");
    })
    .then((content) =>
      content === null ? null : { content, contentHash: hashContent(content) },
    )
    .catch(() => null);
}

// ─────────────────────────────────────────────────────────────────────────────
// enumerate：磁盘扫描 → Stream<FileEvent>（迁移自 DirectoryScanner）
//
// 增量语义（设计 §12.4 + 阶段 2 需求确认）——**跳过判断属于源头**：
//   - 非 force：指纹与缓存相同的文件不产出事件（下游零工作）；
//   - force：全部产出 changed（覆盖式重建）；
//   - cache 有指纹而磁盘无 → removed（先行，prune 负责清理）。
// ─────────────────────────────────────────────────────────────────────────────

export const enumerateStep: StepDeclaration<
  IndexInput,
  StreamOf<FileEvent>,
  Record<string, never>,
  StoreWriteService
> = {
  kind: "corpus.enumerate",
  input: INDEX_INPUT,
  output: FILE_EVENT_STREAM,
  params: { schema: Schema.Struct({}), default: {} },
  requires: [Roles.StoreWrite],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  mode: "step",
  run: (input) =>
    Effect.gen(function* (_) {
      const store = yield* _(StoreWriteService);
      const ctx = makeWorkspaceContext({ rootPath: input.workspacePath, workspaceId: input.workspaceId });
      const cachedHashes = yield* _(store.getFileHashes());
      const files = yield* _(tryPromise(listSupportedFiles(ctx.rootPath), "enumerate"));
      const onDisk = new Set(files.map((f) => ctx.toRelPath(f)));

      // removed：cache 中有指纹但磁盘不存在（先行，下游 prune 清理删除）
      const removed: FileEvent[] = [];
      for (const relPath of Object.keys(cachedHashes)) {
        if (!onDisk.has(relPath)) {
          removed.push({ source: { workspaceId: ctx.workspaceId, relPath }, change: "removed", contentHash: "" });
        }
      }

      const force = input.force === true;
      const gen = async function* (): AsyncGenerator<FileEvent> {
        for (const absPath of files) {
          const relPath = ctx.toRelPath(absPath);
          const r = await readFileHashed(absPath);
          if (!r) continue;
          if (!force && cachedHashes[relPath] === r.contentHash) {
            continue; // 增量：未变更不产出（skip 判断属于源头）
          }
          const change: FileChangeKind = force || cachedHashes[relPath] !== undefined ? "changed" : "added";
          yield {
            source: { workspaceId: ctx.workspaceId, relPath },
            change,
            contentHash: r.contentHash,
            content: r.content,
          };
        }
      };

      const diskEvents = Stream.fromAsyncIterable(gen(), (e) =>
        e instanceof Transient ? e : new Transient({ message: String((e as Error)?.message ?? e) }),
      );
      return Stream.concat(Stream.fromIterable(removed), diskEvents) as unknown as StreamOf<FileEvent>;
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// watch：fs.watch → Stream<FileEvent>（迁移自 FileWatcher）
//
// 保留旧语义：debounce 500ms + 事件累积（同文件后到覆盖先到）；
// rename → 同步存在性判断 added/removed；change → changed。
// 指纹在 flush 时计算（watch 增量判断依赖内容指纹，下游 prune 执行跳过）。
//
// 取消语义：Stream.asyncPush 的注册 Effect 挂在流消费 scope 上——
// scope 关闭（取消/结束）即关闭 fs.FSWatcher 与 debounce 定时器。
// CLI --watch 的取消经 Surface 的 race(program, SIGINT) 传播（同一
// runPromise 内，phase0 约束 #1 的同 scope 形态）；MCP 接入时由服务器
// 显式持有 Scope 启停（CR-S13）。
// ─────────────────────────────────────────────────────────────────────────────

export const watchStep: StepDeclaration<
  IndexInput,
  StreamOf<FileEvent>,
  Record<string, never>,
  StoreWriteService
> = {
  kind: "corpus.watch",
  input: INDEX_INPUT,
  output: FILE_EVENT_STREAM,
  params: { schema: Schema.Struct({}), default: {} },
  requires: [Roles.StoreWrite],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  mode: "step",
  run: (input) =>
    Effect.gen(function* (_) {
      const store = yield* _(StoreWriteService);
      const ctx = makeWorkspaceContext({ rootPath: input.workspacePath, workspaceId: input.workspaceId });

      return Stream.asyncPush<FileEvent, DomainError>((emit) =>
        Effect.gen(function* (_) {
          const cachedHashes = yield* _(store.getFileHashes());
          // 事件累积（同文件去重，后到覆盖先到；旧 accumulatedEvents 语义）
          const accumulated = new Map<string, "create" | "change" | "delete">();

          /** flush 是 Effect（emit.single 本身是 Effect；timer 回调用 runFork 驱动） */
          const flush: Effect.Effect<void, never, never> = Effect.gen(function* (_) {
            if (accumulated.size === 0) return;
            const events = [...accumulated.entries()];
            accumulated.clear();
            for (const [absPath, kind] of events) {
              const relPath = ctx.toRelPath(absPath);
              if (kind === "delete") {
                  emit.single({
                    source: { workspaceId: ctx.workspaceId, relPath },
                    change: "removed" as FileChangeKind,
                    contentHash: "",
                  });
                continue;
              }
              const r = yield* _(Effect.tryPromise(() => readFileHashed(absPath)));
              if (r === null) {
                // 读取失败：按 removed 处理（文件可能在 rename 过程中消失）
                emit.single({
                  source: { workspaceId: ctx.workspaceId, relPath },
                  change: "removed" as FileChangeKind,
                  contentHash: "",
                });
                continue;
              }
              // watch 增量判断：指纹未变不产出（与 enumerate 同语义，源头判断）
              if (input.force !== true && cachedHashes[relPath] === r.contentHash) {
                continue;
              }
              const change: FileChangeKind =
                input.force === true || cachedHashes[relPath] !== undefined ? "changed" : "added";
                emit.single({
                  source: { workspaceId: ctx.workspaceId, relPath },
                  change,
                  contentHash: r.contentHash,
                  content: r.content,
                });
            }
          }).pipe(Effect.catchAll(() => Effect.void));

          let timer: NodeJS.Timeout | undefined;
          const schedule = (): void => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => void Effect.runFork(flush), WATCH_DEBOUNCE_MS);
          };

          const watcher = fs.watch(ctx.rootPath, { recursive: true }, (eventType, filename) => {
            if (!filename) return;
            const absPath = path.join(ctx.rootPath, filename.toString());
            if (!scannerExtensions.includes(path.extname(absPath))) return;
            if (eventType === "rename") {
              // 同步存在性检测（旧 FileWatcher 语义）
              try {
                fs.accessSync(absPath, fs.constants.F_OK);
                accumulated.set(absPath, "create");
              } catch {
                accumulated.set(absPath, "delete");
              }
            } else {
              accumulated.set(absPath, "change");
            }
            schedule();
          });

          // scope finalizer：关闭 watcher 与定时器（scope 关闭即停，不挂全局依赖袋）。
          // asyncPush 语义：register Effect 完成后流并不结束（直到 emit.end），
          // release 语义由 acquireRelease/addFinalizer 挂到流生命周期（官方示例模式）。
          yield* _(
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                watcher.close();
                if (timer) clearTimeout(timer);
              }),
            ),
          );
        }),
      ) as unknown as StreamOf<FileEvent>;
    }),
};

// ─────────────────────────────────────────────────────────────────────────────
// prune：removed 删除清理（Stream<FileEvent> → Stream<FileEvent>）
//
// 设计 §12.4 watch 尾部 "store/prune" 的落地形态：prune 作为紧跟源的
// pipe 节点（removed 在 parse 之前处理，避免污染 Chunk 流），语义等价于
// "store（upsert 分支）/ prune（delete 分支）" 的尾部双分支。
// 未变更跳过的判断属于源头（enumerate/watch 持有 force 与指纹上下文）。
// ─────────────────────────────────────────────────────────────────────────────

export const PruneParams = Schema.Struct({});
export type PruneParams = Schema.Schema.Type<typeof PruneParams>;

export const pruneStep: PipeDeclaration<FileEvent, FileEvent, PruneParams, StoreWriteService> = {
  kind: "corpus.prune",
  mode: "pipe",
  input: FILE_EVENT_STREAM,
  output: FILE_EVENT_STREAM,
  params: { schema: PruneParams, default: {} },
  requires: [Roles.StoreWrite],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) =>
    Stream.filterMap(
      Stream.mapEffect(input, (event): Effect.Effect<Option.Option<FileEvent>, DomainError, StoreWriteService> =>
        Effect.gen(function* (_) {
          if (event.change === "removed") {
            const store = yield* _(StoreWriteService);
            yield* _(store.deletePointsByFilePath(event.source.relPath));
            yield* _(store.deleteFileHash(event.source.relPath));
            return Option.none<FileEvent>();
          }
          return Option.some(event);
        }),
      ),
      (o) => o,
    ),
};
