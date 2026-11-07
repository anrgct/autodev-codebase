/**
 * PlanTemplate —— 计划模板描述（阶段 3，P3-D8：配置触发非脚本触发）
 *
 * Surface 通过 `--plan` 选择模板，并把运行输入（归一化检索规模 + 用户显式覆盖）
 * 交给模板自有的策略钩子；模板把输入翻译成作用于自身 Region 的 setPolicy patch。
 * 这样 Region id（"multi-hop" / "variants"）与阈值语义（如 2× 单跳产出）留在
 * 领域模板内，Surface 只做配置读取与归一化，不涉计划内部结构。
 */
import type { Plan } from "../kernel/plan/plan";
import type { PlanPatch } from "../kernel/patch/schema";

/** 策略派生输入（Surface 归一化后的运行输入；具体含义由各模板解释） */
export interface PolicyInputs {
  /**
   * 归一化后的有效检索 limit（与 StoreRead 的钳制/缺省口径一致，
   * 即 validateLimit(args.limit ?? config.vectorSearchMaxResults)）。
   */
  readonly effectiveLimit?: number;
  /** 用户显式覆盖的 Loop 迭代上限（hopLimit） */
  readonly maxIterations?: number;
  /** 用户显式覆盖的轮间增益阈值（gainBelow） */
  readonly gainThreshold?: number;
  /** 用户显式覆盖的 FanOut 并发声明 */
  readonly concurrency?: number;
  /**
   * 用户显式关闭的 Loop 终止规则 kind（如 "enoughHits" / "gainBelow"）。
   * hopLimit 不可关（循环必须有迭代上界，P3-D4）——模板/编译器会拒绝。
   */
  readonly disableRules?: ReadonlyArray<string>;
}

export interface PlanTemplate {
  readonly plan: Plan<any, any>;
  /**
   * 把运行输入翻译为该模板自身的 Region 策略 patch（缺省表示无策略）。
   * 未指定的输入项应保持模板默认，不产生对应 patch。
   */
  readonly policyPatches?: (inputs: PolicyInputs) => ReadonlyArray<PlanPatch>;
}
