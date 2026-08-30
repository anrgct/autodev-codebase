/**
 * StoreRead 后端 —— sqlite-vec 读查询的最终形态（设计 §7.2 / D11）
 *
 * D11：直接搬迁 sqlite-vec 读查询与 BM25 混合融合逻辑为最终形态，
 * 不 wrap 旧 IVectorStore 接口（那是阶段 2 删除的 DI 壳）。
 *
 * 磁盘数据格式冻结：读旧 Orchestrator 写入的同一份 DB
 * （表：chunks / vec_chunks / fts_chunks / indexing_meta），查询 SQL 与原实现一致。
 *
 * StoreRead 是无模型角色（不走 ModelPool），但仍通过 BackendFactory.load 创建，
 * 返回含 search + dispose 的对象。Fold 通过 FoldRuntime.storeRead 直接提供。
 *
 * 搬迁来源：
 *   - src/code-index/vector-store/sqlite-store.ts（只读路径）
 *   - src/code-index/vector-store/path-filter.ts（去掉 Qdrant 版）
 *   - src/code-index/validate-search-params.ts
 */
import { Effect } from "effect";
import Database from "better-sqlite3";
import { getLoadablePath } from "sqlite-vec";
import { ContractViolation, Transient, type DomainError } from "../../probes/schema-proto";
import type { BackendFactory } from "../registry";
import type { Descriptor } from "../profiles";
import type { StoreSearchOptions, StoreSearchHit } from "../services";

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Overfetch 倍数：path-filter 激活时，KNN 先取 limit * 该倍数的候选，
 * 再 post-filter，再 RRF 融合。Qdrant 有原生 pre-filter 不需要这个，
 * sqlite-vec 0.1.x 没有。
 */
const DEFAULT_OVERFETCH = 5;

/**
 * RRF 常数 K（Qdrant DEFAULT_RRF_K = 2）。K=2 让 BM25 的顶级排名能与 dense 腿竞争：
 * BM25 rank-0 得 0.5，dense rank-30 得 1/32，BM25 胜 16 倍。若用 K=60，
 * 两腿都坍缩到 0.01–0.02，dense 腿的候选数量优势会淹没 BM25 腿。
 */
const RRF_K = 2;

// 搜索参数默认值（搬迁自 src/code-index/constants/search-config.ts）
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const DEFAULT_MIN_SCORE = 0.4;
const MIN_MIN_SCORE = 0;
const MAX_MIN_SCORE = 1;

// ─────────────────────────────────────────────────────────────────────────────
// 参数校验（搬迁自 src/code-index/validate-search-params.ts）
// ─────────────────────────────────────────────────────────────────────────────

/** 校验 limit：非正数/非有限值回退默认值，截断小数，限制最大值。 */
export function validateLimit(limit: unknown): number {
  const n = Number(limit);

  // 处理非数字、无穷大、负数和 0
  if (!Number.isFinite(n) || n <= 0) {
    return DEFAULT_LIMIT;
  }

  // 截断小数，确保正整数
  const intLimit = Math.trunc(n);

  // (0,1) 小数截断后为 0，回退默认
  if (intLimit <= 0) {
    return DEFAULT_LIMIT;
  }

  return Math.min(intLimit, MAX_LIMIT);
}

/** 校验 minScore：null/undefined/非有限值回退默认值，钳位到 [0,1]。 */
export function validateMinScore(score: unknown): number {
  // 特别处理 null/undefined，避免 Number(null)===0 的陷阱
  if (score === null || score === undefined) {
    return DEFAULT_MIN_SCORE;
  }

  const n = Number(score);

  if (!Number.isFinite(n)) {
    return DEFAULT_MIN_SCORE;
  }

  return Math.max(MIN_MIN_SCORE, Math.min(MAX_MIN_SCORE, n));
}

// ─────────────────────────────────────────────────────────────────────────────
// 向量编码（搬迁自 sqlite-store.ts L62-69）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 Float32Array/number[] 绑定成 sqlite-vec 期望的二进制 blob：
 * dim 个 little-endian float32，无长度前缀。vec0 虚拟表从列 schema
 * （float[N]）和 blob 长度推断维度，blob 必须恰好 N*4 字节。
 */
export function vectorToBlob(vec: ArrayLike<number>): Buffer {
  const dim = vec.length;
  const buf = Buffer.alloc(dim * 4);
  for (let i = 0; i < dim; i++) {
    buf.writeFloatLE(vec[i], i * 4);
  }
  return buf;
}

// ─────────────────────────────────────────────────────────────────────────────
// Path Filter（搬迁自 src/code-index/vector-store/path-filter.ts，去掉 Qdrant 版）
//
// glob 语义：
//   - `**` 和 `*` 是通配分隔符
//   - {a,b} 花括号在应用层展开
//   - [...] 字符类被丢弃（不支持）
//   - `?` 视为字面字符
//   - 前缀 `!` 表示排除模式
// ─────────────────────────────────────────────────────────────────────────────

export interface CompiledPathFilter {
  /** 包含模式。每项是一组必须全部出现的子串（顺序无关，小写匹配）。不同项之间 OR。空数组=无包含过滤。 */
  readonly includes: string[][];
  /** 排除模式。同 includes 形状，OR，取 NOT。空数组=无排除过滤。 */
  readonly excludes: string[][];
}

export function compilePathFilters(
  pathFilters: ReadonlyArray<string> | undefined,
): CompiledPathFilter {
  if (!pathFilters || pathFilters.length === 0) {
    return { includes: [], excludes: [] };
  }

  const includes: string[][] = [];
  const excludes: string[][] = [];

  for (const raw of pathFilters) {
    if (!raw) continue;
    const isExclude = raw.startsWith("!");
    const pattern = isExclude ? raw.slice(1) : raw;
    const expanded = expandBraces(pattern);
    const target = isExclude ? excludes : includes;
    for (const p of expanded) {
      const subs = extractSubstrings(p);
      // 匹配一切的包含模式（无子串）是 no-op
      if (subs.length > 0) {
        target.push(subs);
      }
    }
  }

  return { includes, excludes };
}

/** 展开 {a,b,c} 花括号组为多个模式。递归处理嵌套花括号（如 src/{a,{b,c}}/x）。 */
export function expandBraces(pattern: string): string[] {
  const braceRegex = /{([^}]+)}/g;
  const match = braceRegex.exec(pattern);
  if (!match) return [pattern];

  const options = match[1].split(",").map((opt) => opt.trim()).filter(Boolean);
  if (options.length === 0) return [pattern];

  const prefix = pattern.substring(0, match.index);
  const suffix = pattern.substring(match.index + match[0].length);
  return options.flatMap((opt) => expandBraces(prefix + opt + suffix));
}

/**
 * 提取路径必须包含的字面子串：按 `**` 和 `*` 拆分，丢弃通配符、
 * 字符类 [...]、以及单独的路径分隔符。匹配是宽松的：只要每个子串都出现
 * 在（小写的）路径里即视为匹配。
 */
export function extractSubstrings(pattern: string): string[] {
  const segments = pattern.split(/(\*\*|\*)/);
  return segments.filter((part) => {
    if (part === "**" || part === "*") return false;
    if (part.length === 0) return false;
    if (part.includes("[") || part.includes("]")) return false;
    if (part === "/" || part === "\\") return false;
    return true;
  });
}

/**
 * 把 CompiledPathFilter 转成 SQL WHERE 片段 + 绑定参数，对预计算的
 * file_path_lower 列做 LIKE。无过滤时返回 { sql: "1=1", params: [] }，
 * 调用方可无条件拼接。
 */
export function compilePathFiltersToSql(filter: CompiledPathFilter): {
  sql: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];

  for (const includeGroup of filter.includes) {
    const subClauses: string[] = [];
    for (const sub of includeGroup) {
      params.push(`%${sub.toLowerCase()}%`);
      subClauses.push("file_path_lower LIKE ?");
    }
    if (subClauses.length > 0) {
      clauses.push("(" + subClauses.join(" AND ") + ")");
    }
  }

  for (const excludeGroup of filter.excludes) {
    const subClauses: string[] = [];
    for (const sub of excludeGroup) {
      params.push(`%${sub.toLowerCase()}%`);
      subClauses.push("file_path_lower LIKE ?");
    }
    if (subClauses.length > 0) {
      clauses.push("NOT (" + subClauses.join(" AND ") + ")");
    }
  }

  if (clauses.length === 0) {
    return { sql: "1=1", params: [] };
  }
  return { sql: clauses.join(" AND "), params };
}

// ─────────────────────────────────────────────────────────────────────────────
// FTS5 BM25 查询构造（搬迁自 sqlite-store.ts L1042-1118）
// ─────────────────────────────────────────────────────────────────────────────

/** FTS5 安全 bareword：Unicode 字母、数字、下划线。含标点的 token 必须加引号。 */
const FTS5_BAREWORD_SAFE = /^[\p{L}\p{N}_]+$/u;

/**
 * 把用户搜索串转成 FTS5 查询，镜像 Qdrant BM25 语义：
 *   - 引号子串（"foo bar"）→ FTS5 phrase 查询
 *   - 其余空白分隔 token → FTS5 term
 *   - 全部用 OR 连接，每个 token 独立贡献 BM25 分数
 *
 * 空串返回 ''，调用方据此跳过 BM25（对空串 MATCH 是语法错误）。
 * 不把整个输入包成一个 phrase（旧行为会让 字面量"Clear index mode" 失败）。
 */
export function buildFtsBm25Query(rawQuery: string): string {
  if (!rawQuery) return "";

  const phrases: string[] = [];
  // 提取每对 "..."，内部 "" 是字面 " 的转义，折叠回单个 "
  const PHRASE = /"((?:[^"]|"")*)"/g;
  const stripped = rawQuery.replace(PHRASE, (_m, inner: string) => {
    phrases.push(`"${inner}"`);
    return " ";
  });

  const parts: string[] = [...phrases];
  for (const tok of stripped.split(/\s+/)) {
    if (!tok) continue;
    if (FTS5_BAREWORD_SAFE.test(tok)) {
      parts.push(tok);
    } else {
      parts.push(`"${tok.replace(/"/g, '""')}"`);
    }
  }

  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  return `${parts.join(" OR ")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 搜索逻辑（搬迁自 sqlite-store.ts，改为返回扁平 StoreSearchHit）
// ─────────────────────────────────────────────────────────────────────────────

interface DenseCandidate {
  readonly id: string;
  readonly rank: number;
  readonly distance: number;
}
interface SparseCandidate {
  readonly id: string;
  readonly rank: number;
  readonly bm25: number;
}

interface ChunkPayloadRow {
  readonly rowid?: string | number;
  readonly id: string;
  readonly filePath: string;
  readonly codeChunk: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly segmentHash: string;
}

interface SearchLegOpts {
  readonly limit: number;
  readonly pathSql: string;
  readonly pathParams: string[];
  readonly minScore: number;
}

/**
 * dense-only 路径：KNN + overfetch → post-filter path → slice。
 * distance_metric=cosine 返回 [0,2]，归一化为 [0,1] score（1-distance）。
 */
function denseSearch(
  db: Database.Database,
  queryVector: ReadonlyArray<number>,
  opts: SearchLegOpts,
): StoreSearchHit[] {
  const overfetch = Math.max(opts.limit * DEFAULT_OVERFETCH, opts.limit + 1);
  const knnRows = db
    .prepare(
      `SELECT rowid, distance
       FROM vec_chunks
       WHERE embedding MATCH ?
       ORDER BY distance
       LIMIT ?`,
    )
    .all(vectorToBlob(queryVector), overfetch) as Array<{
    rowid: string | number;
    distance: number;
  }>;

  if (knnRows.length === 0) return [];

  const rowids = knnRows.map((r) => r.rowid);
  const placeholders = rowids.map(() => "?").join(",");
  const payloadRows = db
    .prepare(
      `SELECT rowid, id, file_path AS filePath, code_chunk AS codeChunk,
              start_line AS startLine, end_line AS endLine, segment_hash AS segmentHash
       FROM chunks
       WHERE rowid IN (${placeholders}) AND ${opts.pathSql}`,
    )
    .all(...rowids, ...opts.pathParams) as ChunkPayloadRow[];

  const payloadByRowid = new Map<string | number, ChunkPayloadRow>();
  for (const r of payloadRows) payloadByRowid.set(r.rowid!, r);

  const out: StoreSearchHit[] = [];
  for (const { rowid, distance } of knnRows) {
    const payload = payloadByRowid.get(rowid);
    if (!payload) continue; // 被 path filter 排除
    const score = 1 - distance;
    if (score < opts.minScore) continue;
    out.push({
      id: payload.id,
      score,
      filePath: payload.filePath,
      codeChunk: payload.codeChunk,
      startLine: payload.startLine,
      endLine: payload.endLine,
      segmentHash: payload.segmentHash,
    });
    if (out.length >= opts.limit) break;
  }
  return out;
}

/**
 * hybrid（RRF）路径：分配 dense/sparse 预取预算，各腿取候选，再 RRF 融合。
 * leg 权重只控制预取 limit，不进入 RRF 求和（与 Qdrant 服务端 RRF 行为一致）。
 */
function hybridSearch(
  db: Database.Database,
  queryVector: ReadonlyArray<number>,
  rawQuery: string,
  opts: SearchLegOpts & {
    readonly denseWeight: number;
    readonly sparseWeight: number;
  },
): StoreSearchHit[] {
  const denseWeight = opts.denseWeight;
  const sparseWeight = opts.sparseWeight;
  const totalWeight = denseWeight + sparseWeight;

  // 每腿预取足够候选，让 RRF 有素材融合，overfetch 覆盖 post-filter 损耗
  const prefetchBase = Math.max(opts.limit, opts.limit * 2);
  const denseLimit = Math.max(1, Math.ceil((prefetchBase * denseWeight) / totalWeight));
  const sparseLimit = Math.max(1, Math.ceil((prefetchBase * sparseWeight) / totalWeight));

  const denseCandidates = denseCandidatesLeg(
    db,
    queryVector,
    denseLimit,
    opts.pathSql,
    opts.pathParams,
  );
  const sparseCandidates = sparseCandidatesLeg(
    db,
    rawQuery,
    sparseLimit,
    opts.pathSql,
    opts.pathParams,
  );

  return reciprocalRankFusion(
    denseCandidates,
    sparseCandidates,
    opts.limit,
    db,
    opts.pathSql,
    opts.pathParams,
  );
}

/** dense 腿：KNN overfetch → path post-filter → 取前 limit 个带 rank。 */
function denseCandidatesLeg(
  db: Database.Database,
  queryVector: ReadonlyArray<number>,
  limit: number,
  pathSql: string,
  pathParams: string[],
): DenseCandidate[] {
  const overfetch = Math.max(limit * DEFAULT_OVERFETCH, limit + 1);
  const knnRows = db
    .prepare(
      `SELECT rowid, distance
       FROM vec_chunks
       WHERE embedding MATCH ?
       ORDER BY distance
       LIMIT ?`,
    )
    .all(vectorToBlob(queryVector), overfetch) as Array<{
    rowid: string | number;
    distance: number;
  }>;

  if (knnRows.length === 0) return [];

  const rowids = knnRows.map((r) => r.rowid);
  const placeholders = rowids.map(() => "?").join(",");
  const keepRows = db
    .prepare(
      `SELECT rowid, id FROM chunks WHERE rowid IN (${placeholders}) AND ${pathSql}`,
    )
    .all(...rowids, ...pathParams) as Array<{
    rowid: string | number;
    id: string;
  }>;
  const idByRowid = new Map<string | number, string>();
  for (const r of keepRows) idByRowid.set(r.rowid, r.id);

  const out: DenseCandidate[] = [];
  let rank = 0;
  for (const r of knnRows) {
    const id = idByRowid.get(r.rowid);
    if (!id) continue; // 被 path filter 排除
    out.push({ id, rank: rank++, distance: r.distance });
    if (out.length >= limit) break;
  }
  return out;
}

/** sparse 腿：FTS5 BM25 overfetch → path post-filter → 取前 limit 个带 rank。 */
function sparseCandidatesLeg(
  db: Database.Database,
  rawQuery: string,
  limit: number,
  pathSql: string,
  pathParams: string[],
): SparseCandidate[] {
  // FTS5 bm25() 返回负分（越负越匹配）。overfetch 同 dense 腿倍数，避免不对称损耗
  const overfetch = Math.max(limit * DEFAULT_OVERFETCH, limit + 1);

  const ftsQuery = buildFtsBm25Query(rawQuery);
  if (!ftsQuery) return [];

  const rows = db
    .prepare(
      `SELECT rowid, bm25(fts_chunks) AS bm25
       FROM fts_chunks
       WHERE fts_chunks MATCH ?
       ORDER BY bm25
       LIMIT ?`,
    )
    .all(ftsQuery, overfetch) as Array<{
    rowid: string | number;
    bm25: number;
  }>;

  if (rows.length === 0) return [];

  const rowids = rows.map((r) => r.rowid);
  const placeholders = rowids.map(() => "?").join(",");
  const keepRows = db
    .prepare(
      `SELECT rowid, id FROM chunks WHERE rowid IN (${placeholders}) AND ${pathSql}`,
    )
    .all(...rowids, ...pathParams) as Array<{
    rowid: string | number;
    id: string;
  }>;
  const idByRowid = new Map<string | number, string>();
  for (const r of keepRows) idByRowid.set(r.rowid, r.id);

  const out: SparseCandidate[] = [];
  let rank = 0;
  for (const r of rows) {
    const id = idByRowid.get(r.rowid);
    if (!id) continue;
    out.push({ id, rank: rank++, bm25: r.bm25 });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Reciprocal Rank Fusion —— 合并两个排名表。公式（K=2，Qdrant DEFAULT_RRF_K）：
 *
 *     rrf(d) = sum over legs L of 1 / (rank_in_L(d) + K)
 *
 * BM25 保证：任何在 BM25 腿通过 path filter 的 id *必定*出现在输出里，
 * 即使 RRF 分数低于 dense 主导的 top-N。dense 腿可能返回上百个与用户字面
 * 短语无关的候选（generic code-shape match），把 BM25 命中挤出 top-N。
 * 没有这个保证，对 CLI 输出 grep 字面短语会一无所获——用户报告的 bug。
 *
 * 输出可能超过 limit，最多多出 sparse.length 个，这是正确的权衡：
 * 用户显式要求 BM25 字面匹配，不能静默丢弃。
 */
function reciprocalRankFusion(
  dense: ReadonlyArray<{ id: string; rank: number }>,
  sparse: ReadonlyArray<{ id: string; rank: number }>,
  limit: number,
  db: Database.Database,
  pathSql: string,
  pathParams: string[],
): StoreSearchHit[] {
  const denseRankById = new Map<string, number>();
  for (const c of dense) denseRankById.set(c.id, c.rank);
  const sparseRankById = new Map<string, number>();
  for (const c of sparse) sparseRankById.set(c.id, c.rank);

  const union = new Set<string>([
    ...denseRankById.keys(),
    ...sparseRankById.keys(),
  ]);

  const scored: Array<{ id: string; score: number; inSparse: boolean }> = [];
  for (const id of union) {
    let rrf = 0;
    const dr = denseRankById.get(id);
    if (dr !== undefined) rrf += 1 / (dr + RRF_K);
    const sr = sparseRankById.get(id);
    if (sr !== undefined) rrf += 1 / (sr + RRF_K);
    scored.push({ id, score: rrf, inSparse: sr !== undefined });
  }
  scored.sort((a, b) => b.score - a.score);

  // 第一波：RRF top-N
  const top: Array<{ id: string; score: number; inSparse: boolean }> = [];
  const seen = new Set<string>();
  for (const s of scored) {
    if (top.length >= limit) break;
    top.push(s);
    seen.add(s.id);
  }

  // 第二波：未进 RRF top-N 的 BM25 候选追加。dense 腿已在第一波用满 limit 槽
  for (const s of scored) {
    if (!s.inSparse || seen.has(s.id)) continue;
    top.push(s);
    seen.add(s.id);
  }

  if (top.length === 0) return [];

  // 仅对最终 id hydrate payload。仍需应用 path filter：RRF 基于 union 计算，
  // 漏过各腿 filter 的 id 不应返回
  const ids = top.map((t) => t.id);
  const placeholders = ids.map(() => "?").join(",");
  const payloadRows = db
    .prepare(
      `SELECT id, file_path AS filePath, code_chunk AS codeChunk,
              start_line AS startLine, end_line AS endLine, segment_hash AS segmentHash
       FROM chunks
       WHERE id IN (${placeholders}) AND ${pathSql}`,
    )
    .all(...ids, ...pathParams) as Array<Omit<ChunkPayloadRow, "rowid">>;
  const payloadById = new Map(payloadRows.map((r) => [r.id, r]));

  const out: StoreSearchHit[] = [];
  for (const { id, score } of top) {
    const payload = payloadById.get(id);
    if (!payload) continue;
    out.push({
      id,
      score,
      filePath: payload.filePath,
      codeChunk: payload.codeChunk,
      startLine: payload.startLine,
      endLine: payload.endLine,
      segmentHash: payload.segmentHash,
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 搜索编排
// ─────────────────────────────────────────────────────────────────────────────

/** dense/hybrid 分流（搬迁自 sqlite-store.search，同步执行）。 */
function runSearch(
  db: Database.Database,
  queryVector: ReadonlyArray<number>,
  opts: StoreSearchOptions,
): StoreSearchHit[] {
  const minScore = validateMinScore(opts.minScore);
  const limit = validateLimit(opts.limit);
  const useHybrid = opts.hybridEnabled !== false && !!opts.rawQuery;

  const compiled = compilePathFilters(opts.pathFilters);
  const pathSql = compilePathFiltersToSql(compiled);

  if (useHybrid) {
    return hybridSearch(db, queryVector, opts.rawQuery!, {
      denseWeight: opts.denseWeight ?? 1.0,
      sparseWeight: opts.sparseWeight ?? 0.3,
      limit,
      pathSql: pathSql.sql,
      pathParams: pathSql.params,
      minScore,
    });
  }

  return denseSearch(db, queryVector, {
    limit,
    pathSql: pathSql.sql,
    pathParams: pathSql.params,
    minScore,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// sqlite-vec 扩展加载
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 加载 sqlite-vec 扩展（注册 vec0 虚拟表模块）。必须在任何 vec0 查询前调用。
 * 不支持的平台（非 darwin-arm64/x64, linux-x64/arm64, win32-x64）会抛错。
 */
function loadVectorExtension(db: Database.Database): void {
  try {
    const extPath = getLoadablePath();
    db.loadExtension(extPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to load sqlite-vec extension for StoreRead: ${msg}. ` +
        `Supported platforms: darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64.`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 已加载的 StoreRead 实例
// ─────────────────────────────────────────────────────────────────────────────

/**
 * StoreRead load 后返回的对象：实现 StoreReadService.Value（search）+ dispose。
 * Fold 把 search 包装成 StoreReadService 提供给步骤；dispose 由 BackendFactory.dispose 调用。
 */
export interface LoadedStoreRead {
  readonly search: (
    vector: ReadonlyArray<number>,
    opts: StoreSearchOptions,
  ) => Effect.Effect<ReadonlyArray<StoreSearchHit>, DomainError>;
  readonly dispose: () => Effect.Effect<void, never>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 工厂
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 从 sqlite_master 的 vec_chunks DDL 解析索引实际维度（旧 writer 建表格式：`embedding float[N]`）。
 * 表不存在（无索引）或无法解析 → undefined，跳过对账。
 */
export function detectVecDimension(db: Database.Database): number | undefined {
  try {
    const row = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vec_chunks'",
      )
      .get() as { sql?: string } | undefined;
    if (!row?.sql) return undefined;
    const m = /float\s*\[\s*(\d+)\s*\]/i.exec(row.sql);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** 查询前对账：查询向量维度 ≠ 索引维度 → 模型与索引不匹配，给可操作的错误而非 sqlite-vec 晦涩报错 */
export function checkDimension(
  vector: ReadonlyArray<number>,
  diskDim: number | undefined,
): Effect.Effect<void, DomainError> {
  if (diskDim === undefined || vector.length === diskDim) return Effect.void;
  return Effect.fail(
    new ContractViolation({
      message: `查询向量维度 ${vector.length} 与索引 vec_chunks 维度 ${diskDim} 不符：嵌入模型与索引不匹配，请用当前模型重建索引`,
      phase: "runtime",
      contractId: "vector.batch",
    }),
  );
}

/**
 * 创建 StoreRead BackendFactory。
 *
 * @param backendId  后端标识（如 "store.read.sqlite"）
 * @param dbPath     SQLite DB 绝对路径（readonly 打开）；可被 profile.params.dbPath 覆盖
 *
 * load：以 readonly 模式打开 DB + 加载 sqlite-vec 扩展 + 解析索引实际维度，返回 LoadedStoreRead。
 * 维度不再从配置传入：load 时自 sqlite_master 探测磁盘事实，search 前与查询向量对账。
 * dispose：关闭 better-sqlite3 连接，永不失败。
 *
 * DB 错误统一映射为 Transient（可重试）。
 */
export function makeStoreReadFactory(args: {
  backendId: string;
  dbPath: string;
}): BackendFactory {
  const descriptor: Descriptor = {
    backendId: args.backendId,
    deviceClass: "local",
  };

  /** dbPath 解析：profile.params 可覆盖 args。load 与 instanceKey 共用同一解析 */
  const resolveDbPath = (profile: { readonly params?: Readonly<Record<string, unknown>> }): string =>
    (profile?.params?.["dbPath"] as string | undefined) ?? args.dbPath;

  return {
    backendId: args.backendId,
    descriptor,
    // dbPath 在 load 时固化（每个连接绑定一个 DB 文件），纳入 key。
    // StoreRead 阶段 1 不走 ModelPool（Fold 进程级注入），此 key 为接口一致性保留
    instanceKey: (profile) => `${args.backendId}:${resolveDbPath(profile)}`,
    load: (profile) =>
      Effect.try({
        try: () => {
          const dbPath = resolveDbPath(profile);
          const db = new Database(dbPath, { readonly: true });
          loadVectorExtension(db);
          // 磁盘事实只探测一次：vec_chunks 不存在（无索引）时为 undefined，对账跳过
          const diskDim = detectVecDimension(db);

          const model: LoadedStoreRead = {
            search: (vector, opts) =>
              checkDimension(vector, diskDim).pipe(
                Effect.flatMap(() =>
                  Effect.try({
                    try: () => runSearch(db, vector, opts),
                    catch: (e) =>
                      new Transient({
                        message: `StoreRead search failed: ${String(
                          (e as Error)?.message ?? e,
                        )}`,
                      }),
                  }),
                ),
              ),
            dispose: () =>
              Effect.sync(() => {
                try {
                  db.close();
                } catch {
                  // dispose 永不失败（never error channel）
                }
              }),
          };
          return model;
        },
        catch: (e) =>
          new Transient({
            message: `StoreRead backend "${args.backendId}" load failed: ${String(
              (e as Error)?.message ?? e,
            )}`,
          }),
      }),
    dispose: (model) => (model as LoadedStoreRead).dispose(),
  };
}
