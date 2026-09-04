/**
 * StoreWrite 后端 —— 向量库写路径（阶段 2，P2-D2 / 设计 §12.4）
 *
 * D11/P2-D2 模式：直接搬迁旧 sqlite-store.ts 的写 SQL 为最终形态，
 * 不 wrap 旧 IVectorStore。表结构冻结（chunks / vec_chunks / fts_chunks /
 * indexing_meta + 触发器）——新旧 writer 可交替写同一 DB，互不破坏。
 *
 * 与旧 writer 的两处有意差异（均为新路径的维度语义）：
 *   1. 建表维度不再来自构造参数，而是首条 upsert 的向量实际维度
 *      （维度真值由 EmbedIndex warmup 探测，P1 2026-08-28 决策的延续）；
 *   2. provider/modelId 变更检测保留旧语义（meta 不匹配 → drop 重建）。
 *
 * 文件指纹缓存（增量判断）：读写旧 CacheManager 的同一路径与格式
 * （~/.autodev-cache/roo-index-cache-<sha256(workspace)>.json，key 为绝对路径），
 * 新旧 writer 交替运行时增量判断互通。
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getLoadablePath } from "sqlite-vec";
import { Effect } from "effect";
import { ContractViolation, Transient, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { StoreWritePoint } from "../services";

// ─────────────────────────────────────────────────────────────────────────────
// 已加载实例类型
// ─────────────────────────────────────────────────────────────────────────────

interface PreparedStatements {
  insertChunk: Database.Statement;
  lookupRowid: Database.Statement;
  deleteVecByRowid: Database.Statement;
  insertVec: Database.Statement;
  getAllFilePaths: Database.Statement;
  countChunks: Database.Statement;
}

export interface LoadedStoreWrite {
  readonly upsertPoints: (points: ReadonlyArray<StoreWritePoint>) => Effect.Effect<number, DomainError>;
  readonly deletePointsByFilePath: (filePath: string) => Effect.Effect<void, DomainError>;
  readonly deletePointsByMultipleFilePaths: (
    filePaths: ReadonlyArray<string>,
  ) => Effect.Effect<void, DomainError>;
  readonly clearCollection: () => Effect.Effect<void, DomainError>;
  readonly markComplete: () => Effect.Effect<void, DomainError>;
  readonly markIncomplete: () => Effect.Effect<void, DomainError>;
  readonly getIndexedFilePaths: () => Effect.Effect<ReadonlyArray<string>, DomainError>;
  readonly hasIndexedData: () => Effect.Effect<boolean, DomainError>;
  /** 文件指纹缓存（enumerate 增量判断用；key 为 relPath，持久化为绝对路径兼容旧格式） */
  readonly getFileHashes: () => Effect.Effect<Readonly<Record<string, string>>, DomainError>;
  readonly updateFileHash: (relPath: string, hash: string) => Effect.Effect<void, DomainError>;
  readonly deleteFileHash: (relPath: string) => Effect.Effect<void, DomainError>;
  readonly persistFileHashes: () => Effect.Effect<void, DomainError>;
  readonly close: () => Effect.Effect<void, never>;
}

// ─────────────────────────────────────────────────────────────────────────────
// SQL 搬迁（P2-D2：与旧 sqlite-store.ts 完全一致，冻结格式）
// ─────────────────────────────────────────────────────────────────────────────

/** vec blob 编码：N 个 little-endian float32，无长度前缀（旧实现冻结） */
function vectorToBlob(vec: ReadonlyArray<number>): Buffer {
  const dim = vec.length;
  const buf = Buffer.alloc(dim * 4);
  for (let i = 0; i < dim; i++) {
    buf.writeFloatLE(vec[i], i * 4);
  }
  return buf;
}

function createSchema(db: Database.Database, dim: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      file_path TEXT NOT NULL,
      code_chunk TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      segment_hash TEXT NOT NULL,
      file_path_lower TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_id ON chunks(id);
    CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON chunks(file_path);
    CREATE INDEX IF NOT EXISTS idx_chunks_file_path_lower ON chunks(file_path_lower);

    CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
      embedding float[${dim}] distance_metric=cosine
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS fts_chunks USING fts5(
      code_chunk,
      file_path UNINDEXED,
      content='chunks',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2 tokenchars ''_.$'''
    );

    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO fts_chunks(rowid, code_chunk, file_path) VALUES (new.rowid, new.code_chunk, new.file_path);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO fts_chunks(fts_chunks, rowid, code_chunk, file_path) VALUES('delete', old.rowid, old.code_chunk, old.file_path);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
      INSERT INTO fts_chunks(fts_chunks, rowid, code_chunk, file_path) VALUES('delete', old.rowid, old.code_chunk, old.file_path);
      INSERT INTO fts_chunks(rowid, code_chunk, file_path) VALUES (new.rowid, new.code_chunk, new.file_path);
    END;

    CREATE TABLE IF NOT EXISTS indexing_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      complete INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER,
      started_at INTEGER,
      embedding_dim INTEGER,
      embedder_provider TEXT,
      embedder_model_id TEXT
    );
  `);
}

function dropAllTables(db: Database.Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS chunks_ai;
    DROP TRIGGER IF EXISTS chunks_ad;
    DROP TRIGGER IF EXISTS chunks_au;
    DROP TABLE IF EXISTS fts_chunks;
    DROP TABLE IF EXISTS vec_chunks;
    DROP TABLE IF EXISTS chunks;
    DROP TABLE IF EXISTS indexing_meta;
  `);
}

/** 从 vec_chunks DDL 解析磁盘维度（store-read 同款逻辑的写侧版本） */
function readVecDimension(db: Database.Database): number | null {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vec_chunks'")
      .get() as { sql: string } | undefined;
    if (!row) return null;
    const m = row.sql.match(/float\[(\d+)\]/);
    return m ? parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 工厂
// ─────────────────────────────────────────────────────────────────────────────

function syncTry<T>(f: () => T, what: string): Effect.Effect<T, DomainError> {
  return Effect.try({
    try: f,
    catch: (e) =>
      new Transient({
        message: `store-write ${what} failed: ${String((e as Error)?.message ?? e)}`,
      }),
  });
}

export function makeStoreWriteFactory(args: {
  backendId: string;
  dbPath: string;
  workspacePath: string;
  /** embedder 身份（provider/modelId 变更 → drop 重建，旧语义保留） */
  provider: string;
  modelId: string;
}): BackendFactory {
  const cachePath = path.join(
    os.homedir(),
    ".autodev-cache",
    `roo-index-cache-${createHash("sha256").update(args.workspacePath).digest("hex")}.json`,
  );

  return {
    backendId: args.backendId,
    descriptor: { backendId: args.backendId, deviceClass: "local" },
    instanceKey: () => `${args.backendId}:${args.dbPath}:${args.provider}:${args.modelId}`,
    load: () =>
      Effect.gen(function* (_) {
        // 1. 打开 DB（目录确保 + pragma + 扩展，迁移自旧 initialize）
        const db: Database.Database = yield* _(
          syncTry(() => {
            fs.mkdirSync(path.dirname(args.dbPath), { recursive: true });
            const d = new Database(args.dbPath);
            d.pragma("journal_mode = WAL");
            d.pragma("synchronous = NORMAL");
            d.pragma("busy_timeout = 5000");
            d.pragma("cache_size = -32000");
            d.pragma("mmap_size = 268435456");
            d.pragma("temp_store = MEMORY");
            d.loadExtension(getLoadablePath());
            return d;
          }, "open"),
        );

        // 2. meta schema 迁移（旧库补列）+ provider/model 变更检测（drop 重建）
        yield* _(
          syncTry(() => {
            for (const col of ["embedder_provider", "embedder_model_id"]) {
              try {
                db.exec(`ALTER TABLE indexing_meta ADD COLUMN ${col} TEXT`);
              } catch {
                /* column exists */
              }
            }
            const meta = readMeta();
            if (meta.provider !== null && meta.provider !== args.provider) {
              dropAllTables(db);
            } else if (meta.modelId !== null && meta.modelId !== args.modelId) {
              dropAllTables(db);
            }
          }, "meta-check"),
        );

        // 3. 文件指纹缓存（旧 CacheManager 同路径同格式，交替写兼容）
        const fileHashes: Record<string, string> = yield* _(
          syncTry(() => {
            try {
              return JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Record<string, string>;
            } catch {
              return {};
            }
          }, "hash-cache-load"),
        );
        const relToAbs = (relPath: string) => path.resolve(args.workspacePath, relPath);
        const absToRel = (absPath: string) => path.relative(args.workspacePath, absPath);

        // 4. 惰性建表：维度在首条 upsert 按向量实际维度确定（见 ensureSchema）
        let stmt: PreparedStatements | null = null;
        let schemaDim: number | null = null;

        function readMeta(): { provider: string | null; modelId: string | null } {
          try {
            const row = db
              .prepare("SELECT embedder_provider, embedder_model_id FROM indexing_meta WHERE id = 1")
              .get() as { embedder_provider: string | null; embedder_model_id: string | null } | undefined;
            if (!row) return { provider: null, modelId: null };
            return {
              provider: row.embedder_provider ?? null,
              modelId: row.embedder_model_id ?? null,
            };
          } catch {
            return { provider: null, modelId: null };
          }
        }

        function ensureSchema(dim: number): void {
          if (stmt && schemaDim === dim) return;
          const existingDim = readVecDimension(db);
          if (existingDim !== null && existingDim !== dim) {
            throw new ContractViolation({
              message:
                `embedding dimension mismatch: store has ${existingDim}, writer produces ${dim}; ` +
                `reindex required (--force clears via fresh db or explicit clearCollection)`,
              phase: "runtime",
              contractId: "vec_chunks.embedding",
            });
          }
          if (existingDim === null) {
            createSchema(db, dim);
          }
          // meta 行：写入维度与 embedder 身份（旧 _ensureMetaRow 语义）
          db.prepare(`
            INSERT INTO indexing_meta(id, complete, embedding_dim, embedder_provider, embedder_model_id)
            VALUES (1, 0, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              embedding_dim=excluded.embedding_dim,
              embedder_provider=excluded.embedder_provider,
              embedder_model_id=excluded.embedder_model_id
          `).run(dim, args.provider, args.modelId);
          stmt = {
            insertChunk: db.prepare(`
              INSERT INTO chunks (id, file_path, code_chunk, start_line, end_line, segment_hash, file_path_lower)
              VALUES (@id, @filePath, @codeChunk, @startLine, @endLine, @segmentHash, @filePathLower)
              ON CONFLICT(id) DO UPDATE SET
                file_path=excluded.file_path,
                code_chunk=excluded.code_chunk,
                start_line=excluded.start_line,
                end_line=excluded.end_line,
                segment_hash=excluded.segment_hash,
                file_path_lower=excluded.file_path_lower
            `),
            lookupRowid: db.prepare(`SELECT rowid FROM chunks WHERE id = ?`),
            // sqlite-vec 的 vec0 不支持 OR REPLACE：同 rowid 重写必须先删后插
            deleteVecByRowid: db.prepare(`DELETE FROM vec_chunks WHERE rowid = CAST(? AS INTEGER)`),
            insertVec: db.prepare(
              `INSERT INTO vec_chunks (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)`,
            ),
            getAllFilePaths: db.prepare(`SELECT DISTINCT file_path FROM chunks`),
            countChunks: db.prepare(`SELECT COUNT(*) AS c FROM chunks`),
          };
          schemaDim = dim;
        }

        const model: LoadedStoreWrite = {
          upsertPoints: (points) =>
            syncTry(() => {
              if (points.length === 0) return 0;
              const dim = points[0].vector.length;
              ensureSchema(dim);
              const insertAll = db.transaction((rows: ReadonlyArray<StoreWritePoint>) => {
                for (const p of rows) {
                  const filePathLower = p.filePath.toLowerCase();
                  stmt!.insertChunk.run({
                    id: String(p.id),
                    filePath: p.filePath,
                    codeChunk: p.codeChunk,
                    startLine: p.startLine,
                    endLine: p.endLine,
                    segmentHash: p.segmentHash,
                    filePathLower,
                  });
                  const row = stmt!.lookupRowid.get(String(p.id)) as { rowid: number };
                  stmt!.deleteVecByRowid.run(row.rowid);
                  stmt!.insertVec.run(row.rowid, vectorToBlob(p.vector));
                }
              });
              insertAll(points);
              return points.length;
            }, "upsertPoints"),
          deletePointsByFilePath: (filePath) =>
            Effect.as(model.deletePointsByMultipleFilePaths([filePath]), undefined),
          deletePointsByMultipleFilePaths: (filePaths) =>
            syncTry(() => {
              if (filePaths.length === 0) return;
              // 直接 prepare（不依赖 ensureSchema）：交替写场景下首个操作可能是
              // 对旧 writer 写入数据的删除（表已存在但 stmt 未初始化）；
              // 首建库（表未建）时无数据可删，容忍 no such table
              let ids: { rowid: number }[];
              try {
                const placeholders = filePaths.map(() => "?").join(",");
                ids = db
                  .prepare(`SELECT rowid FROM chunks WHERE file_path IN (${placeholders})`)
                  .all(...filePaths) as { rowid: number }[];
              } catch (e) {
                if (String((e as Error).message).includes("no such table")) return;
                throw e;
              }
              if (ids.length === 0) return;
              const del = db.transaction((rows: { rowid: number }[]) => {
                for (const { rowid } of rows) {
                  db.prepare(`DELETE FROM chunks WHERE rowid = CAST(? AS INTEGER)`).run(rowid);
                  db.prepare(`DELETE FROM vec_chunks WHERE rowid = CAST(? AS INTEGER)`).run(rowid);
                }
              });
              del(ids);
            }, "deletePoints"),
          clearCollection: () =>
            syncTry(() => {
              db.exec("DELETE FROM vec_chunks; DELETE FROM chunks;");
              db.prepare("UPDATE indexing_meta SET complete = 0 WHERE id = 1").run();
            }, "clearCollection"),
          markComplete: () =>
            syncTry(() => {
              try {
                db.prepare(
                  `INSERT INTO indexing_meta(id, complete, completed_at, started_at, embedding_dim)
                   VALUES (1, 1, ?, NULL, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     complete=excluded.complete,
                     completed_at=excluded.completed_at,
                     started_at=excluded.started_at,
                     embedding_dim=COALESCE(excluded.embedding_dim, indexing_meta.embedding_dim)`,
                ).run(Date.now(), schemaDim);
              } catch (e) {
                // 首次运行且无 upsert（空工作区）：表未建，无状态可标
                if (!String((e as Error).message).includes("no such table")) throw e;
              }
            }, "markComplete"),
          markIncomplete: () =>
            syncTry(() => {
              try {
                db.prepare(
                  `INSERT INTO indexing_meta(id, complete, completed_at, started_at, embedding_dim)
                   VALUES (1, 0, NULL, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     complete=excluded.complete,
                     completed_at=excluded.completed_at,
                     started_at=excluded.started_at,
                     embedding_dim=COALESCE(excluded.embedding_dim, indexing_meta.embedding_dim)`,
                ).run(Date.now(), schemaDim);
              } catch (e) {
                // 首次运行（表未建）：无状态可标，首条 upsert 建表时默认 complete=0
                if (!String((e as Error).message).includes("no such table")) throw e;
              }
            }, "markIncomplete"),
          getIndexedFilePaths: () =>
            syncTry(() => {
              // 直接 prepare（不依赖 ensureSchema）：交替写场景下可能先于任何 upsert 查询
              try {
                const rows = db.prepare(`SELECT DISTINCT file_path FROM chunks`).all() as {
                  file_path: string;
                }[];
                return rows.map((r) => r.file_path);
              } catch {
                return [] as string[];
              }
            }, "getIndexedFilePaths"),
          hasIndexedData: () =>
            syncTry(() => {
              try {
                const count = (db.prepare(`SELECT COUNT(*) AS c FROM chunks`).get() as { c: number }).c;
                return count > 0;
              } catch {
                return false;
              }
            }, "hasIndexedData"),
          getFileHashes: () =>
            Effect.sync(() => {
              const out: Record<string, string> = {};
              for (const [abs, hash] of Object.entries(fileHashes)) {
                out[absToRel(abs)] = hash;
              }
              return out;
            }),
          updateFileHash: (relPath, hash) =>
            Effect.sync(() => {
              fileHashes[relToAbs(relPath)] = hash;
            }),
          deleteFileHash: (relPath) =>
            Effect.sync(() => {
              delete fileHashes[relToAbs(relPath)];
            }),
          persistFileHashes: () =>
            syncTry(() => {
              fs.mkdirSync(path.dirname(cachePath), { recursive: true });
              fs.writeFileSync(cachePath, JSON.stringify(fileHashes));
            }, "hash-cache-persist"),
          close: () =>
            Effect.try({
              try: () => {
                db.close();
              },
              catch: () => undefined,
            }).pipe(Effect.catchAll(() => Effect.succeed(undefined))) as Effect.Effect<void, never>,
        };
        return model;
      }),
    dispose: (model) => (model as LoadedStoreWrite).close(),
  };
}
