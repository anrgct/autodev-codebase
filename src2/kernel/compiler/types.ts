/**
 * 编译产物类型 —— CompiledPlan / CompiledStep / CompiledRegion（设计 §6.4 / §4.4-4.7）
 *
 * 从 compiler.ts 抽出以避免 compiler ↔ region 编译循环依赖：
 * compiler.ts 编排线性编译与递归入口，region.ts 实现三种 Region 的校验与编译，
 * 两者共享本文件的纯类型。
 */
import type { Plan } from "../plan/plan";
import type { RegionNode, StepRefSpec } from "../plan/region";
import type { PlanPatch } from "../patch/schema";
import type { StepNode } from "../step/node";
import type { AnyStepDeclaration } from "../step/api";
import type { FocusLens } from "./focus";
import type { StepRegistry } from "../step/registry";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";

// ─────────────────────────────────────────────────────────────────────────────
// CompiledStep：线性步骤编译产物（阶段 1 起已有）
// ─────────────────────────────────────────────────────────────────────────────

export interface CompiledStep {
  readonly node: StepNode;
  readonly decl: AnyStepDeclaration;
  /** 经 Schema decode 校验后的参数（步骤 run 接收它） */
  readonly decodedParams: unknown;
}

/** Region 内单步槽位（init/expand/reduce）的编译产物 */
export interface CompiledStepRef {
  readonly ref: StepRefSpec;
  readonly decl: AnyStepDeclaration;
  readonly decodedParams: unknown;
}

// ─────────────────────────────────────────────────────────────────────────────
// CompiledRegion：Region 编译产物（阶段 3，Wave 2）
// ─────────────────────────────────────────────────────────────────────────────

export interface CompiledRegion {
  readonly node: RegionNode;
  /** Loop：init 步骤引用（I → State） */
  readonly init?: CompiledStepRef;
  /** Loop body / FanOut branch 的编译单元树（含嵌套 Region） */
  readonly body?: ReadonlyArray<CompiledUnit>;
  /** Loop：编译期生成的 focus lens（P3-D2） */
  readonly lenses?: ReadonlyArray<FocusLens>;
  /** FanOut：expand / reduce 步骤引用 */
  readonly expand?: CompiledStepRef;
  readonly reduce?: CompiledStepRef;
  /** SubPlan：递归编译的子计划（含透传 patch） */
  readonly subPlan?: CompiledPlan;
}

export type CompiledUnit = CompiledStep | CompiledRegion;

// ─────────────────────────────────────────────────────────────────────────────
// CompiledPlan
// ─────────────────────────────────────────────────────────────────────────────

export interface CompiledPlan {
  /** 原始 Plan（body 已应用 patch） */
  readonly plan: Plan;
  /**
   * 顶层编译单元（步骤或 Region）。字段名沿用 compiledSteps（阶段 1-2 消费方
   * 只接触线性 plan；阶段 3 起元素类型扩展为 CompiledUnit union）。
   */
  readonly compiledSteps: ReadonlyArray<CompiledUnit>;
  /** 生效的 patch（来源配置层，RunReport 记录） */
  readonly patches: ReadonlyArray<PlanPatch>;
  /** 编译产物的稳定指纹（缓存键 + RunReport） */
  readonly fingerprint: string;
  /** 编译期 clamp 事实（P3-D7：params.concurrency 声明值 vs 生效值，进 explain） */
  readonly clamps?: ReadonlyArray<{ target: string; declared: number; effective: number }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// CompileContext
// ─────────────────────────────────────────────────────────────────────────────

/** Plan 查找（SubPlan 引用解析用；CLI --plan 注册表 / 测试提供） */
export type PlanLookup = (planId: string) => Plan | undefined;

/** 运行策略（编译期 clamp 输入，P3-D7 ①：params.concurrency 收敛） */
export interface CompilePolicy {
  /** Run 级并发上限（runMax；缺省不 clamp） */
  readonly maxConcurrency?: number;
}

export interface CompileContext {
  readonly registry: StepRegistry;
  /** 可选：提供时校验角色可解析 + backend 存在 */
  readonly profileTable?: ProfileTable;
  readonly backendRegistry?: BackendRegistry;
  /** 可选：SubPlan 引用的 Plan 查找（不含时 SubPlan 编译报错） */
  readonly plans?: PlanLookup;
  /** Region 嵌套深度上限（默认 4，设计 §4.4） */
  readonly maxRegionDepth?: number;
  /** 运行策略（P3-D7：编译期 clamp 步骤 params.concurrency，声明值 vs 生效值入 clamps） */
  readonly policy?: CompilePolicy;
}

/** 默认 Region 嵌套深度上限 */
export const DEFAULT_MAX_REGION_DEPTH = 4;
