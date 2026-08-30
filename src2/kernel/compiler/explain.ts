/**
 * Explain —— 编译期静态输出（设计 §6.5 / §10.2）
 *
 * `--explain` 只编译和准备，不执行 Plan，输出最终节点树、patch、契约、角色绑定、
 * 后端 Descriptor 和预算提示（设计 §6.5 末段）。
 *
 * 这是场景 G（导出运行报告）的编译期部分；运行期 RunReport 在 Wave 5。
 */
import { contractLabel } from "../../contracts/contract";
import type { CompiledPlan } from "./compiler";
import type { CompileContext } from "./compiler";
import type { ProfileTable } from "../../capability/profiles";
import type { BackendRegistry } from "../../capability/registry";

export interface ExplainNode {
  readonly id: string;
  readonly kind: string;
  readonly input: string;
  readonly output: string;
  readonly requires: ReadonlyArray<string>;
  readonly pinned: boolean;
  readonly onFailure: string;
}

export interface ExplainBinding {
  readonly role: string;
  readonly profile: string;
  readonly backend: string;
  readonly deviceClass?: string;
  readonly dimension?: number;
}

export interface ExplainOutput {
  readonly planId: string;
  readonly planVersion: number;
  readonly fingerprint: string;
  readonly patches: ReadonlyArray<{ op: string }>;
  readonly nodes: ReadonlyArray<ExplainNode>;
  readonly bindings: ReadonlyArray<ExplainBinding>;
}

/** 生成 explain 输出（不执行 Plan） */
export function explain(compiled: CompiledPlan, ctx?: CompileContext): ExplainOutput {
  const nodes: ExplainNode[] = compiled.compiledSteps.map((cs) => ({
    id: cs.node.id,
    kind: cs.node.kind,
    input: contractLabel(cs.node.input),
    output: contractLabel(cs.node.output),
    requires: [...cs.node.requires],
    pinned: cs.node.pinned,
    onFailure: cs.node.onFailure,
  }));

  const bindings: ExplainBinding[] = [];
  const pt: ProfileTable | undefined = ctx?.profileTable;
  const br: BackendRegistry | undefined = ctx?.backendRegistry;
  if (pt && br) {
    const seen = new Set<string>();
    for (const cs of compiled.compiledSteps) {
      for (const role of cs.node.requires) {
        if (seen.has(role)) continue;
        seen.add(role);
        const profile = pt.tryResolve(role);
        if (!profile) continue;
        const backend = br.get(profile.backend);
        bindings.push({
          role,
          profile: profile.name,
          backend: profile.backend,
          deviceClass: backend?.descriptor.deviceClass,
          dimension: backend?.descriptor.dimension,
        });
      }
    }
  }

  return {
    planId: compiled.plan.id,
    planVersion: compiled.plan.version,
    fingerprint: compiled.fingerprint,
    patches: compiled.patches.map((p) => ({ op: p.op })),
    nodes,
    bindings,
  };
}
