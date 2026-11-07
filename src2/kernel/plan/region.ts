/**
 * Region 数据结构 —— Loop / FanOut / SubPlan（设计 §4.4-4.7 / P3-D2 / P3-D4 / P3-D7）
 *
 * Region 是受限结构化组合节点（纯数据，不含函数）。所有 Region 满足（§4.4）：
 *   - 单一输入、单一输出；
 *   - 子体仍是 Sequence 或已注册 Plan；
 *   - 嵌套深度有上限（默认 4，编译选项可配）；
 *   - 无任意 goto、回边或跨 Region alias；
 *   - 预算、错误传播和 artifact 归属在 Region 边界明确。
 *
 * 校验在 compiler/region.ts（结构/契约/递归），执行在 fold 的 runRegion（Wave 3）。
 */
import type { ContractRef } from "../../contracts/contract";
import type { Sequence } from "./sequence";
import type { PlanPatch } from "../patch/schema";

// ─────────────────────────────────────────────────────────────────────────────
// 共享：步骤引用（Region 内引用 StepRegistry kind 的单步槽位）
// ─────────────────────────────────────────────────────────────────────────────

/** Region 内单步引用（init / expand / reduce）：kind + 可选实例 id + 参数 */
export interface StepRefSpec {
  /** StepRegistry kind */
  readonly kind: string;
  /** 实例 id（缺省 = kind；稳定寻址与报告用） */
  readonly id?: string;
  /** 参数（编译期经声明 Schema 校验） */
  readonly params?: unknown;
}

/** failureMode（§4.6）：failFast / collect / bestEffort（bestEffort 失败必须入报告） */
export type FailureMode = "failFast" | "collect" | "bestEffort";

// ─────────────────────────────────────────────────────────────────────────────
// LoopRegion（§4.5 / P3-D1 / P3-D2 / P3-D4）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 终止规则（P3-D4：声明式数据，评估归 Loop 执行器）。
 *   - hopLimit：迭代硬上限（必填且 >0）；
 *   - enoughHits：State 数组字段长度 ≥ threshold 终止；
 *   - gainBelow：State 数值字段（轮间增益，由 mergeState 类步骤写入）< threshold 终止；
 * 每次终止记录四元组：命中规则、观测值、迭代次数、剩余预算（入 RunReport control）。
 */
export type TerminationRule =
  | { readonly kind: "hopLimit"; readonly maxIterations: number }
  | { readonly kind: "enoughHits"; readonly threshold: number; readonly path: string }
  | { readonly kind: "gainBelow"; readonly threshold: number; readonly path: string };

/**
 * LoopBudget（§4.5 字段 / P3-D4 决策）：不做独立账本，声明收敛为 BudgetLedger
 * 维度消费；耗尽 → BudgetExhausted 正常终止（可追溯，不伪装成功）。
 */
export interface LoopBudget {
  /** 迭代次数预算（BudgetLedger iterations 维度，阶段 3 新增） */
  readonly iterations?: number;
  /** 总调用次数上限 */
  readonly calls?: number;
  /** 总 token 上限 */
  readonly tokens?: number;
  /** 总成本上限 */
  readonly cost?: number;
  /** 总模型加载次数上限 */
  readonly loads?: number;
}

/** State 顶层字段契约表（focus lens 契约精确相等校验用，D12/P3-D2） */
export interface StateFieldDef {
  /** State 顶层字段名（focus read/write 路径段） */
  readonly key: string;
  /** 字段契约（与复用步骤的输入/输出契约做精确相等比较） */
  readonly contract: ContractRef;
}

/**
 * FocusBinding（§4.5 / P3-D2）：编译器生成 get/set lens，把 State 投影为节点
 * 声明的输入契约、输出写回指定字段。路径限制为 `$.field`（顶层字段）或 `$.`（State 根）。
 * 预判方案（P3-D2 开放点）：每节点单读单写；two-hop body 为试金石。
 */
export interface FocusBinding {
  /** body 内节点 id */
  readonly node: string;
  /** State 输入字段路径（`$.field` 或 `$.`＝整个 State） */
  readonly read: string;
  /** State 输出字段路径（`$.field` 或 `$.`＝回写完整 State，body 尾节点 mergeState 用） */
  readonly write: string;
}

/** State → Region 输出的投影（如 two-hop：`$.accumulatedHits` → hit.set@2） */
export interface ProjectSpec {
  /** State 字段路径（`$.field` 或 `$.`） */
  readonly read: string;
}

export interface LoopRegion<I = unknown, S = unknown, O = unknown> {
  readonly type: "loop";
  /**
   * Region 是结构化骨架，不是可被 patch 增删的步骤：恒为 true（设计 §4.4）。
   * patch 的 remove/replace 经 ensureNotPinned 拒绝改动（"Region 结构不可 remove/replace"）。
   */
  readonly pinned: true;
  readonly id: string;
  /** Region 输入契约（init 的输入） */
  readonly input: ContractRef;
  /** Region 输出契约（project 字段的契约） */
  readonly output: ContractRef;
  /** State 契约（init 输出 / body 根读写锚点） */
  readonly state: ContractRef;
  /** State 顶层字段契约表 */
  readonly fields: ReadonlyArray<StateFieldDef>;
  /** 初始化步骤引用：I → State（如 twohop.init：QuerySpec → TwoHopState） */
  readonly init: StepRefSpec;
  /** 循环体（每节点经 focus 与 State 交互；无 focus 的节点不允许） */
  readonly body: Sequence;
  /** focus 绑定（body 内每个节点恰好一条；write 路径互异） */
  readonly focus: ReadonlyArray<FocusBinding>;
  /** 终止规则（必含一个 hopLimit，maxIterations > 0） */
  readonly terminate: ReadonlyArray<TerminationRule>;
  /** 预算声明（收敛为 BudgetLedger 维度） */
  readonly budget?: LoopBudget;
  /** State → Out 投影 */
  readonly project: ProjectSpec;
}

// ─────────────────────────────────────────────────────────────────────────────
// FanOutRegion（§4.6 / P3-D7）
// ─────────────────────────────────────────────────────────────────────────────

export interface FanOutRegion<I = unknown, O = unknown> {
  readonly type: "fanOut";
  /** Region 是结构化骨架：恒为 true（同 LoopRegion，设计 §4.4） */
  readonly pinned: true;
  readonly id: string;
  readonly input: ContractRef;
  readonly output: ContractRef;
  /** 展开步骤引用：I → arrayOf(item)（arrayOf 契约约定见 contracts/contract.ts） */
  readonly expand: StepRefSpec;
  /** 分支输入契约（expand 输出数组元素；branch 首节点输入） */
  readonly item: ContractRef;
  /** 分支体（自然链式相邻契约校验：item → branchOutput） */
  readonly branch: Sequence;
  /** 分支输出契约（branch 尾节点输出；executor 据此包装 BranchResult） */
  readonly branchOutput: ContractRef;
  /** 合并步骤引用：branch.result@1（Array<BranchResult>）→ O */
  readonly reduce: StepRefSpec;
  /** 声明并发（生效值 = min(声明, runMax)，执行器入口运行期 clamp，P3-D7） */
  readonly concurrency: number;
  readonly failureMode: FailureMode;
}

// ─────────────────────────────────────────────────────────────────────────────
// SubPlanRegion（§4.7 / P3-D3）
// ─────────────────────────────────────────────────────────────────────────────

export interface SubPlanRegion<I = unknown, O = unknown> {
  readonly type: "subPlan";
  /** Region 是结构化骨架：恒为 true（同 LoopRegion，设计 §4.4） */
  readonly pinned: true;
  readonly id: string;
  readonly input: ContractRef;
  readonly output: ContractRef;
  /** 引用的已注册 Plan id（编译期解析 + 递归检测） */
  readonly plan: string;
  /** facts imports：子计划可见的父 facts 键集合（显式传入；子内发布对父不可见，P3-D3） */
  readonly imports?: ReadonlyArray<string>;
  /** 透传给子计划的 patch（§4.7 可选字段） */
  readonly patches?: ReadonlyArray<PlanPatch>;
}

// ─────────────────────────────────────────────────────────────────────────────
// RegionNode union 与辅助
// ─────────────────────────────────────────────────────────────────────────────

export type RegionNode = LoopRegion | FanOutRegion | SubPlanRegion;

/** 类型守卫 */
export function isRegionNode(n: unknown): n is RegionNode {
  return (
    typeof n === "object" &&
    n !== null &&
    "type" in n &&
    ((n as { type: string }).type === "loop" ||
      (n as { type: string }).type === "fanOut" ||
      (n as { type: string }).type === "subPlan")
  );
}

export function isLoopRegion(n: unknown): n is LoopRegion {
  return isRegionNode(n) && (n as { type: string }).type === "loop";
}

export function isFanOutRegion(n: unknown): n is FanOutRegion {
  return isRegionNode(n) && (n as { type: string }).type === "fanOut";
}

export function isSubPlanRegion(n: unknown): n is SubPlanRegion {
  return isRegionNode(n) && (n as { type: string }).type === "subPlan";
}

/** Region 的输入契约标签（相邻契约校验统一走 label 形状） */
export function regionInput(n: RegionNode): ContractRef {
  return n.input;
}

export function regionOutput(n: RegionNode): ContractRef {
  return n.output;
}
