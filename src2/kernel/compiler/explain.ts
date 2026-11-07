/**
 * Explain —— 编译期静态输出（设计 §6.5 / §10.2）
 *
 * `--explain` 只编译和准备，不执行 Plan，输出最终节点树、patch、契约、角色绑定、
 * 后端 Descriptor 和预算提示（设计 §6.5 末段）。
 *
 * 这是场景 G（导出运行报告）的编译期部分；运行期 RunReport 在 Wave 5。
 */
import { contractLabel } from "../../contracts/contract";
import type { CompiledPlan, CompiledUnit } from "./types";
import type { CompileContext } from "./types";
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
  /** 阶段 3：Region 节点标记（loop/fanOut/subPlan）；普通步骤无此字段 */
  readonly region?: "loop" | "fanOut" | "subPlan";
  /**
   * 层级路径（§6.3 稳定寻址）：与 patch.node 同一语法，可直接复制去写 patch
   * （如 `multi-hop:body/query.rewrite`）。运行期报告路径（exec 的 steps nodeId 与
   * 同名 artifact）也用这一语法，只是带轮次/分支下标：`multi-hop[1]:body/query.rewrite`。
   */
  readonly path: string;
  /** Region 生效策略（setPolicy 后的最终值，P3-D7/D8） */
  readonly policy?: {
    maxIterations?: number;
    gainThreshold?: number;
    enoughHitsThreshold?: number;
    budgetIterations?: number;
    concurrency?: number;
    failureMode?: string;
  };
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
  /** 编译期 clamp 事实（P3-D7：params.concurrency 声明值 vs 生效值） */
  readonly clamps?: ReadonlyArray<{ target: string; declared: number; effective: number }>;
}

/** 生成 explain 输出（不执行 Plan）；Region 以路径化节点展开（路径 = patch 寻址语法） */
export function explain(compiled: CompiledPlan, ctx?: CompileContext): ExplainOutput {
  const nodes: ExplainNode[] = [];
  const collect = (units: ReadonlyArray<CompiledUnit>, prefix: string): void => {
    for (const u of units) {
      if ("decl" in u) {
        nodes.push({
          id: u.node.id,
          kind: u.node.kind,
          input: contractLabel(u.node.input),
          output: contractLabel(u.node.output),
          requires: [...u.node.requires],
          pinned: u.node.pinned,
          onFailure: u.node.onFailure,
          path: `${prefix}${u.node.id}`,
        });
      } else {
        const r = u.node;
        const path = `${prefix}${r.id}`;
        nodes.push({
          id: r.id,
          kind: r.type,
          input: contractLabel(r.input),
          output: contractLabel(r.output),
          requires: [],
          pinned: r.pinned, // Region 结构不可 remove/replace（恒 true）
          onFailure: "fail",
          region: r.type,
          path,
          policy: regionPolicyOf(r),
        });
        if (u.body) {
          const slot = r.type === "loop" ? "body" : "branch";
          collect(u.body, `${path}:${slot}/`);
        }
        if (u.subPlan) collect(u.subPlan.compiledSteps, `${path}:subplan/`);
      }
    }
  };
  collect(compiled.compiledSteps, "");

  const bindings: ExplainBinding[] = [];
  const pt: ProfileTable | undefined = ctx?.profileTable;
  const br: BackendRegistry | undefined = ctx?.backendRegistry;
  if (pt && br) {
    const seen = new Set<string>();
    for (const n of nodes) {
      for (const role of n.requires) {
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
    clamps: compiled.clamps,
  };
}

/** Region 生效策略投影（Loop：终止规则/预算；FanOut：并发/failureMode） */
function regionPolicyOf(r: import("../plan/region").RegionNode): ExplainNode["policy"] {
  if (r.type === "loop") {
    const hop = r.terminate.find((t) => t.kind === "hopLimit") as { maxIterations: number } | undefined;
    const gain = r.terminate.find((t) => t.kind === "gainBelow") as { threshold: number } | undefined;
    const enough = r.terminate.find((t) => t.kind === "enoughHits") as { threshold: number } | undefined;
    return {
      maxIterations: hop?.maxIterations,
      gainThreshold: gain?.threshold,
      enoughHitsThreshold: enough?.threshold,
      budgetIterations: r.budget?.iterations,
    };
  }
  if (r.type === "fanOut") {
    return { concurrency: r.concurrency, failureMode: r.failureMode };
  }
  return undefined;
}
