/**
 * StepNode —— Plan 中的步骤实例数据（设计 §4.3）
 *
 * StepNode 是纯数据（不含函数），引用 StepRegistry 中的 kind。
 * 具体实现由 PlanCompiler 在编译时从 StepRegistry 查出并绑定。
 *
 * 阶段 3 起启用 reads（RunFacts 读取声明，P3-D3/D17 清偿）与 publishes
 * （从 StepDeclaration 投影）；PlanCompiler 校验 reads 可达性。
 */
import type { OnFailure, StepMode } from "./api";
import type { Role } from "../../capability/roles";
import type { PublishDecl } from "../../contracts/runfacts";
import type { RegionNode } from "../plan/region";

/** 契约标签（运行期比较用，D12 精确相等） */
export interface ContractLabel {
  readonly contractId: string;
  readonly version: number;
}

/** 角色到 Profile 的覆盖绑定（阶段 1 占位，全局 Profile 表提供默认绑定） */
export interface RoleBinding {
  readonly role: Role;
  readonly profile: string;
}

export interface StepNode {
  /** Plan 内稳定且唯一的实例路径（如 "retrieve"、"query.embed"） */
  readonly id: string;
  /** StepRegistry 中的实现标识 */
  readonly kind: string;
  /** 声明种类：step（单值）或 pipe（流式，设计 §4.3.1；阶段 2 起） */
  readonly mode: StepMode;
  /** 输入契约标签（从 StepDeclaration.input 投影） */
  readonly input: ContractLabel;
  /** 输出契约标签（从 StepDeclaration.output 投影） */
  readonly output: ContractLabel;
  /** 已通过步骤 Schema 校验的参数（阶段 1 从 defaultParams 或 patch 来） */
  readonly params: unknown;
  /** 能力角色集合（从 StepDeclaration.requires 投影） */
  readonly requires: ReadonlyArray<Role>;
  /** 可选的角色到 Profile 覆盖 */
  readonly bindings: ReadonlyArray<RoleBinding>;
  readonly onFailure: OnFailure;
  readonly emits: ReadonlyArray<string>;
  readonly pinned: boolean;
  /**
   * 声明读取的 RunFacts 键（设计 §5.5）。
   * 阶段 3 起启用：PlanCompiler 校验每个键在该节点之前必被发布（可达性）。
   */
  readonly reads: ReadonlyArray<string>;
  /** 发布声明（从 StepDeclaration.publishes 投影；Fold 在步骤成功后统一写入） */
  readonly publishes: ReadonlyArray<PublishDecl>;
}

/**
 * PlanNode —— Sequence 的节点（设计 §4.2）。
 * 阶段 3（Wave 2）起为 StepNode ∪ RegionNode（Loop/FanOut/SubPlan，设计 §4.4）。
 */
export type PlanNode = StepNode | RegionNode;

/** 步骤节点类型守卫（与 RegionNode 的 type 字段区分；builder 子体列表入参用） */
export function isStepNode(n: unknown): n is StepNode {
  return (
    typeof n === "object" &&
    n !== null &&
    "kind" in n &&
    "pinned" in n &&
    !("type" in n)
  );
}

/** 从 StepDeclaration 构造 StepNode 的工厂（builder 用） */
export function makeStepNode(
  id: string,
  decl: {
    kind: string;
    mode?: StepMode;
    input: ContractLabel;
    output: ContractLabel;
    requires: ReadonlyArray<Role>;
    onFailure: OnFailure;
    emits: ReadonlyArray<string>;
    defaultPinned: boolean;
    reads?: ReadonlyArray<string>;
    publishes?: ReadonlyArray<PublishDecl>;
  },
  overrides: {
    params?: unknown;
    bindings?: ReadonlyArray<RoleBinding>;
    pinned?: boolean;
  } = {},
): StepNode {
  return {
    id,
    kind: decl.kind,
    mode: decl.mode ?? "step",
    input: decl.input,
    output: decl.output,
    params: overrides.params,
    requires: decl.requires,
    bindings: overrides.bindings ?? [],
    onFailure: decl.onFailure,
    emits: decl.emits,
    pinned: overrides.pinned ?? decl.defaultPinned,
    reads: decl.reads ?? [], // 从声明投影（阶段 3 启用，§5.5/P3-D3）
    publishes: decl.publishes ?? [],
  };
}
