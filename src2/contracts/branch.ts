/**
 * BranchResult —— FanOut 分支结果契约（设计 §4.6，阶段 3）
 *
 * FanOut 执行器把每个分支的产出包装为 BranchResult 数组喂给 reduce：
 *   - ok: true  → value 为分支输出（契约 = Region.branchOutput，执行期保证）
 *   - ok: false → error 为失败描述（failureMode collect/bestEffort 时进入 reduce）
 *
 * reduce 步骤的输入契约声明为 branch.result@1（D12 精确相等）。
 * value 内元素契约的精确性由 executor 构造保证（按 branchOutput 包装），标签层面不展开。
 */
import { Schema } from "effect";
import type { ContractDef } from "./contract";

export const BranchResultElem = Schema.Struct({
  /** 分支序号（expand 产出顺序） */
  index: Schema.Number,
  ok: Schema.Boolean,
  /** 分支输出（ok=true 时存在） */
  value: Schema.optional(Schema.Unknown),
  /** 失败描述（ok=false 时存在） */
  error: Schema.optional(Schema.String),
});
export type BranchResultElem = Schema.Schema.Type<typeof BranchResultElem>;

export const BranchResult = Schema.Array(BranchResultElem);
export type BranchResult = Schema.Schema.Type<typeof BranchResult>;

export const BRANCH_RESULT: ContractDef<ReadonlyArray<BranchResultElem>> = {
  contractId: "branch.result",
  version: 1,
  schema: BranchResult,
};

/** 构造成功分支结果 */
export function branchOk<T>(index: number, value: T): BranchResultElem {
  return { index, ok: true, value };
}

/** 构造失败分支结果 */
export function branchFail(index: number, error: string): BranchResultElem {
  return { index, ok: false, error };
}
