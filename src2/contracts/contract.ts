/**
 * Contract 标签 —— Plan/Step 输入输出的契约标识（设计 §5.1 / D12）
 *
 * 每个跨步骤值同时具备：
 *   - TypeScript 静态类型（builder 用）
 *   - Effect Schema（配置/patch/运行期校验用）
 *   - 稳定的 contractId + version（PlanCompiler 比较用）
 *
 * D12（永久决策）：兼容性判定 = contractId + version 精确相等 + 显式声明的相邻版本迁移，
 * 不做结构化子类型推断。连接判定 = 等值比较 + 迁移注册表查找。
 *
 * 校验范围（重要）：PlanCompiler 只比较契约标签，**不在运行时校验数据形状**——
 * 步骤间传递的值不经 Schema decode（性能考虑）。Schema 用于参数校验（compilePlan
 * 的 decodeParams）与序列化边界。步骤实现负责保证产出值符合自己的输出契约。
 */
import type * as Schema from "effect/Schema";

// ─────────────────────────────────────────────────────────────────────────────
// ContractDef：一个契约的完整定义（id + version + schema）
// ─────────────────────────────────────────────────────────────────────────────

export interface ContractDef<T> {
  readonly contractId: string;
  readonly version: number;
  readonly schema: Schema.Schema<T>;
}

/** 契约标签的字符串形式（`contractId@version`），用于诊断与 RunReport */
export function contractLabel(def: { contractId: string; version: number }): string {
  return `${def.contractId}@${def.version}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 迁移注册表（D12：显式声明的相邻版本迁移）
//
// 阶段 1 只有一个版本，注册表为空。结构预留：后续新增版本时注册迁移函数。
// ─────────────────────────────────────────────────────────────────────────────

type MigrationKey = string; // `${fromLabel}->${toLabel}`
const migrations = new Map<MigrationKey, (input: unknown) => unknown>();

export function registerMigration(
  from: ContractDef<unknown>,
  to: ContractDef<unknown>,
  fn: (input: unknown) => unknown,
): void {
  migrations.set(`${contractLabel(from)}->${contractLabel(to)}`, fn);
}

/** 契约标签的最小形状（ContractDef 与 ContractLabel 都满足） */
export interface ContractRef {
  readonly contractId: string;
  readonly version: number;
}

/**
 * 相邻契约兼容性检查（D12）。
 * true = 输出可直接喂给输入（精确相等）或存在显式迁移。
 */
export function isCompatible(out: ContractRef, inp: ContractRef): boolean {
  if (out.contractId === inp.contractId && out.version === inp.version) return true;
  return migrations.has(`${contractLabel(out)}->${contractLabel(inp)}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 1 契约实例
//
// search.default 的契约链：
//   search.input@1 → query.spec@1 → query.spec@1 → vector.batch@1 → hit.set@1 → ... → hit.set@1
//   (parse)          (template)      (embed)        (retrieve)       (rerank)        (assemble)
// ─────────────────────────────────────────────────────────────────────────────

import { Schema as S } from "effect";
import { QuerySpec } from "./query";
import { VectorBatch } from "./vector";
import { HitSet } from "./hit";

/** Surface 搜索输入（Plan 的 input 契约） */
export const SearchInput = S.Struct({
  query: S.String,
  pathFilters: S.optional(S.Array(S.String)),
  limit: S.optional(S.Number),
  minScore: S.optional(S.Number),
});
export type SearchInput = S.Schema.Type<typeof SearchInput>;

export const SEARCH_INPUT: ContractDef<SearchInput> = {
  contractId: "search.input",
  version: 1,
  schema: SearchInput,
};

export const QUERY_SPEC: ContractDef<QuerySpec> = {
  contractId: "query.spec",
  version: 1,
  schema: QuerySpec,
};

export const VECTOR_BATCH: ContractDef<VectorBatch> = {
  contractId: "vector.batch",
  version: 1,
  schema: VectorBatch,
};

export const HIT_SET: ContractDef<HitSet> = {
  contractId: "hit.set",
  version: 1,
  schema: HitSet,
};
