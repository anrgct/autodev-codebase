/**
 * 阶段 3 Wave 6 单测：setPolicy patch + policy 覆盖
 *
 * 覆盖：
 *   - setPolicy 覆盖 maxIterations / gainThreshold / budgetIterations / concurrency 生效；
 *   - 未指定的项保持原值；
 *   - 非法值（maxIterations=0 / concurrency=0）→ patch 后编译期报错（副作用前，P3-D8）；
 *   - 策略误用（loop 上设 concurrency）→ 编译期报错；
 *   - explain 输出生效 policy（声明值 vs 生效值可诊断）；
 *   - PlanTemplate.policyPatches：模板派生（enoughHits=2×limit、disableRules → remove 终止规则）。
 */
import { describe, expect, it } from "vitest";
import { plan } from "../plan/builder";
import { compilePlan } from "../compiler/compiler";
import { explain } from "../compiler/explain";
import { makeStepRegistry } from "../step/registry";
import type { PlanPatch } from "../patch/schema";
import { searchTwoHopPlan, twoHopPolicyPatches } from "../../plans/search-two-hop";
import { searchMultiQueryPlan } from "../../plans/search-multi-query";
import { makeDefaultStepRegistry } from "../../platform/node/app-layer";
import { makeBackendRegistry } from "../../capability/registry";
import { makeProfileTable } from "../../capability/profiles";
import { makeGenerateRemoteFactory } from "../../capability/backends/generate";
import { Roles } from "../../capability/roles";
import type { StepDeclaration } from "../step/api";
import type { ContractDef } from "../../contracts/contract";
import { Schema, Effect } from "effect";

const registry = makeDefaultStepRegistry();

/** 提供 EmbedQuery/Generate/Rerank/StoreRead 绑定的编译上下文（无真实模型，仅编译） */
function makeCtx() {
  const backendRegistry = makeBackendRegistry();
  backendRegistry.register(
    makeGenerateRemoteFactory({
      backendId: "generate.fake",
      provider: "openai-compatible",
      baseUrl: "http://localhost:9/v1",
      modelId: "fake",
    }),
  );
  // 编译期只校验 profile→backend 可解析（不 load）；其余角色绑到同一 fake 后端
  const dummy = {
    backendId: "capability.fake",
    descriptor: { backendId: "capability.fake", deviceClass: "remote" as const },
    instanceKey: () => "capability.fake",
    load: () => Effect.succeed({}),
    dispose: () => Effect.succeed(undefined),
  };
  backendRegistry.register(dummy);
  const profileTable = makeProfileTable();
  profileTable.bind({ name: "generate.fake", role: Roles.Generate, backend: "generate.fake" });
  profileTable.bind({ name: "embed.fake", role: Roles.EmbedQuery, backend: "capability.fake" });
  profileTable.bind({ name: "rerank.fake", role: Roles.Rerank, backend: "capability.fake" });
  profileTable.bind({ name: "storeread.fake", role: Roles.StoreRead, backend: "capability.fake" });
  return { registry, backendRegistry, profileTable };
}

describe("setPolicy patch（P3-D4/CR-S07/P3-D8）", () => {
  it("two-hop：覆盖 maxIterations + gainThreshold + budgetIterations 生效", () => {
    const patches: PlanPatch[] = [
      { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 1, gainThreshold: 0.5 } },
      { op: "setPolicy", node: "multi-hop", policy: { budgetIterations: 2 } },
    ];
    const compiled = compilePlan(searchTwoHopPlan as never, makeCtx(), patches);
    const regionNode = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as {
      terminate: ReadonlyArray<{ kind: string; maxIterations?: number; threshold?: number }>;
      budget?: { iterations?: number };
    };
    const hop = regionNode.terminate.find((t) => t.kind === "hopLimit");
    const gain = regionNode.terminate.find((t) => t.kind === "gainBelow");
    expect(hop?.maxIterations).toBe(1);
    expect(gain?.threshold).toBe(0.5);
    expect(regionNode.budget?.iterations).toBe(2);
    // 未指定的 enoughHits 保持缺省（不存在则 undefined）
  });

  it("multi-query：覆盖 concurrency 生效", () => {
    const compiled = compilePlan(searchMultiQueryPlan as never, makeCtx(), [
      { op: "setPolicy", node: "variants", policy: { concurrency: 7 } },
    ]);
    const regionNode = compiled.plan.body.nodes.find((n) => n.id === "variants") as {
      concurrency: number;
    };
    expect(regionNode.concurrency).toBe(7);
  });

  it("非法值（maxIterations=0）→ 编译期报错（副作用前）", () => {
    expect(() =>
      compilePlan(searchTwoHopPlan as never, makeCtx(), [
        { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 0 } },
      ]),
    ).toThrowError(/maxIterations must be > 0/);
  });

  it("非法值（concurrency=0）→ 编译期报错", () => {
    expect(() =>
      compilePlan(searchMultiQueryPlan as never, makeCtx(), [
        { op: "setPolicy", node: "variants", policy: { concurrency: 0 } },
      ]),
    ).toThrowError(/concurrency must be a positive integer/);
  });

  it("策略误用（loop 上设 concurrency）→ 编译期报错", () => {
    expect(() =>
      compilePlan(searchTwoHopPlan as never, makeCtx(), [
        { op: "setPolicy", node: "multi-hop", policy: { concurrency: 2 } },
      ]),
    ).toThrowError(/not applicable to loop/);
  });

  it("explain 输出生效 policy", () => {
    const compiled = compilePlan(searchTwoHopPlan as never, makeCtx(), [
      { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 2 } },
    ]);
    const out = explain(compiled);
    const region = out.nodes.find((n) => n.region === "loop");
    expect(region?.policy?.maxIterations).toBe(2);
    expect(region?.policy?.gainThreshold).toBe(0.1); // 模板缺省
  });

  it("退化等价（C-5 预演）：maxIterations=1 → 单轮即停", () => {
    const compiled = compilePlan(searchTwoHopPlan as never, makeCtx(), [
      { op: "setPolicy", node: "multi-hop", policy: { maxIterations: 1 } },
    ]);
    const regionNode = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as {
      terminate: ReadonlyArray<{ kind: string; maxIterations?: number }>;
    };
    expect(regionNode.terminate.find((t) => t.kind === "hopLimit")?.maxIterations).toBe(1);
  });
});

// ── 模板策略派生（P3-D8：Region id / 阈值语义留在领域模板内） ─────────────────
describe("PlanTemplate.policyPatches（two-hop）", () => {
  const kindsOf = (compiled: ReturnType<typeof compilePlan>): ReadonlyArray<string> => {
    const region = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as unknown as {
      terminate: ReadonlyArray<{ kind: string }>;
    };
    return region.terminate.map((t) => t.kind);
  };

  it("effectiveLimit → enoughHits 阈值 2×（不传则保持模板缺省）", () => {
    expect(twoHopPolicyPatches({})).toEqual([]);
    expect(twoHopPolicyPatches({ effectiveLimit: 35 })).toEqual([
      { op: "setPolicy", node: "multi-hop", policy: { enoughHitsThreshold: 70 } },
    ]);
  });

  it("用户覆盖 maxIterations / gainThreshold 生效", () => {
    const compiled = compilePlan(searchTwoHopPlan as never, makeCtx(), [
      ...twoHopPolicyPatches({ maxIterations: 2, gainThreshold: 0.5 }),
    ]);
    const region = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as {
      terminate: ReadonlyArray<{ kind: string; maxIterations?: number; threshold?: number }>;
    };
    expect(region.terminate.find((t) => t.kind === "hopLimit")?.maxIterations).toBe(2);
    expect(region.terminate.find((t) => t.kind === "gainBelow")?.threshold).toBe(0.5);
  });

  it("disableRules → remove 终止规则（可关 gainBelow/enoughHits）", () => {
    const compiled = compilePlan(searchTwoHopPlan as never, makeCtx(), [
      ...twoHopPolicyPatches({ disableRules: ["gainBelow", "enoughHits"] }),
    ]);
    expect(kindsOf(compiled)).toEqual(["hopLimit"]);
  });

  it("disableRules 含 hopLimit → patch 层拒绝（循环必须有上界）", () => {
    expect(() =>
      compilePlan(searchTwoHopPlan as never, makeCtx(), [
        ...twoHopPolicyPatches({ disableRules: ["hopLimit"] }),
      ]),
    ).toThrowError(/mandatory hopLimit/);
  });
});

// 引用保持（makeStepRegistry 直接用于自定义小场景）
describe("setPolicy 嵌套路径与目标校验", () => {
  const T_IN: ContractDef<string> = { contractId: "t.in", version: 1, schema: Schema.String };
  const passStep: StepDeclaration<string, string> = {
    kind: "t.pass6",
    input: T_IN,
    output: T_IN,
    params: { schema: Schema.Unknown, default: {} },
    requires: [],
    onFailure: "fail",
    emits: [],
    defaultPinned: false,
    run: (input) => Effect.succeed(input),
  };
  const reg2 = makeStepRegistry();
  reg2.register(passStep);

  it("目标不是 Region → 编译期报错", () => {
    const p = plan(T_IN).step(passStep).build({ id: "t.policy.step" });
    expect(() =>
      compilePlan(p as never, { registry: reg2 }, [
        { op: "setPolicy", node: "t.pass6", policy: { concurrency: 1 } },
      ]),
    ).toThrowError(/regions only/);
  });

  it("目标不存在 → 编译期报错", () => {
    const p = plan(T_IN).step(passStep).build({ id: "t.policy.missing" });
    expect(() =>
      compilePlan(p as never, { registry: reg2 }, [
        { op: "setPolicy", node: "no-such", policy: { concurrency: 1 } },
      ]),
    ).toThrowError(/setPolicy target not found/);
  });
});
