/**
 * StepRegistry —— Step 实现的注册表（设计 §6.4 / §7.2）
 *
 * PlanCompiler 通过 node.kind 从注册表查出 StepDeclaration，校验契约、
 * 绑定角色、生成 CompiledPlan。业务步骤、PlanCompiler 和 Surface 不允许
 * 增加 provider === ... 分支（设计 §7.2）。
 */
import { ContractViolation } from "../../probes/schema-proto";
import type { AnyStepDeclaration } from "./api";
import type { StepNode } from "./node";

export class StepRegistry {
  private readonly steps = new Map<string, AnyStepDeclaration>();

  /** 注册一个步骤声明（kind 重复注册是错误） */
  register(decl: AnyStepDeclaration): void {
    if (this.steps.has(decl.kind)) {
      throw new ContractViolation({
        message: `Step kind already registered: ${decl.kind}`,
        phase: "compile",
        contractId: decl.kind,
      });
    }
    this.steps.set(decl.kind, decl);
  }

  /** 批量注册（ops 初始化用） */
  registerAll(decls: ReadonlyArray<AnyStepDeclaration>): void {
    for (const d of decls) this.register(d);
  }

  /** 按 kind 查询（未注册返回 undefined） */
  get(kind: string): AnyStepDeclaration | undefined {
    return this.steps.get(kind);
  }

  /** 解析 StepNode 对应的声明（未注册抛编译期 ContractViolation） */
  resolve(node: StepNode): AnyStepDeclaration {
    const decl = this.steps.get(node.kind);
    if (!decl) {
      throw new ContractViolation({
        message: `Unknown step kind: ${node.kind} (node id: ${node.id})`,
        phase: "compile",
        contractId: node.kind,
      });
    }
    return decl;
  }

  has(kind: string): boolean {
    return this.steps.has(kind);
  }
}

/** 创建空注册表（测试 / 自定义组合用） */
export function makeStepRegistry(): StepRegistry {
  return new StepRegistry();
}
