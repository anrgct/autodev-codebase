/**
 * 阶段 3 Wave 2 单测：Region 数据结构 + 编译校验（Loop/FanOut/SubPlan）
 *
 * 覆盖（Wave 2 任务清单）：
 *   1. Loop：合法编译产出 lenses；单入单出/终止规则/maxIterations/project 校验；
 *      focus 契约精确相等（D12/P3-D2 试金石：单 read/write 路径）；
 *      write 冲突；body 节点缺绑定；body 内禁 publishes、reads 限外层已发布（P3-D3）；
 *   2. FanOut：expand arrayOf 契约、branch 相邻链、reduce branch.result、concurrency 校验；
 *   3. SubPlan：引用解析、I/O 精确相等、直接/间接递归检测、嵌套深度超限；
 *   4. 层级路径 patch：body/branch 节点 remove/replace/insertAfter、expand setParams、
 *      终止规则 remove（`<region>:terminate/<kind>`，hopLimit 不可删，P3-D4）、
 *      寻址语法（`:` 槽位）的解析错误。
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { plan, fanOutRegionNode, type RegionChild } from "../plan/builder";
import { compilePlan } from "../compiler/compiler";
import { explain } from "../compiler/explain";
import type { CompileContext } from "../compiler/types";
import { makeStepRegistry } from "../step/registry";
import type { StepDeclaration } from "../step/api";
import type { ContractDef, ContractRef } from "../../contracts/contract";
import { arrayOf } from "../../contracts/contract";
import { BRANCH_RESULT } from "../../contracts/branch";
import type { TerminationRule } from "../plan/region";

// ── 测试契约 ──────────────────────────────────────────────────────────────────

const T_IN: ContractDef<string> = { contractId: "t.in", version: 1, schema: Schema.String };
const T_QUERY: ContractDef<string> = { contractId: "t.query", version: 1, schema: Schema.String };
const T_VEC = {
  contractId: "t.vec",
  version: 1,
  schema: Schema.Array(Schema.Number),
} as unknown as ContractDef<number[]>;
const T_HIT: ContractDef<{ n: number }> = { contractId: "t.hit", version: 1, schema: Schema.Struct({ n: Schema.Number }) };
const T_STATE: ContractDef<Record<string, unknown>> = {
  contractId: "t.state",
  version: 1,
  schema: Schema.Struct({}),
};

const STATE_FIELDS = [
  { key: "query", contract: T_QUERY },
  { key: "vec", contract: T_VEC },
  { key: "hits", contract: T_HIT },
] as ReadonlyArray<{ key: string; contract: ContractRef }>;

// ── 测试步骤 ──────────────────────────────────────────────────────────────────

const initStep: StepDeclaration<string, Record<string, unknown>> = {
  kind: "t.init",
  input: T_IN,
  output: T_STATE,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed({ query: input, hits: { n: 0 } }),
};

const embedStep: StepDeclaration<string, number[]> = {
  kind: "t.embed",
  input: T_QUERY,
  output: T_VEC,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed([input.length]),
};

const retrieveStep: StepDeclaration<number[], { n: number }> = {
  kind: "t.retrieve",
  input: T_VEC,
  output: T_HIT,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (vec) => Effect.succeed({ n: vec[0] ?? 0 }),
};

const mergeStep: StepDeclaration<Record<string, unknown>, Record<string, unknown>> = {
  kind: "t.merge",
  input: T_STATE,
  output: T_STATE,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (s) => Effect.succeed({ ...s, rounds: ((s["rounds"] as number) ?? 0) + 1 }),
};

/** SubPlan 内层计划用的步骤（t.in → t.hit） */
const innerMapStep: StepDeclaration<string, { n: number }> = {
  kind: "t.inner.map",
  input: T_IN,
  output: T_HIT,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed({ n: input.length }),
};

/** FanOut expand：T_QUERY → T_QUERY[] */
const expandStep: StepDeclaration<string, ReadonlyArray<string>> = {
  kind: "t.expand",
  input: T_QUERY,
  output: arrayOf(T_QUERY),
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (q) => Effect.succeed([`${q}-a`, `${q}-b`]),
};

/** FanOut reduce：branch.result@1 → t.hit */
const reduceStep: StepDeclaration<ReadonlyArray<unknown>, { n: number }> = {
  kind: "t.reduce",
  input: BRANCH_RESULT as never,
  output: T_HIT,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (results) =>
    Effect.succeed({ n: (results as ReadonlyArray<{ ok: boolean }>).filter((r) => r.ok).length }),
};

/** 发布步骤（测 body 禁 publishes） */
const publishInBody: StepDeclaration<Record<string, unknown>, Record<string, unknown>> = {
  ...mergeStep,
  kind: "t.publishInBody",
  publishes: [{ key: "t.x@1", projection: "$." }],
};

/** 读取 facts 的 body 步骤（测 reads 限外层已发布） */
const readInBody: StepDeclaration<Record<string, unknown>, Record<string, unknown>> = {
  ...mergeStep,
  kind: "t.readInBody",
  reads: ["t.outer@1"],
};

/** 循环后读取 body 内发布键的步骤（inert 语义验证用） */
const readAfterLoop: StepDeclaration<string, string> = {
  kind: "t.readAfter",
  input: T_QUERY,
  output: T_QUERY,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  reads: ["t.x@1"],
  run: (input, _p, facts) => Effect.succeed(`${input}|${String(facts.get("t.x@1"))}`),
};

const registry = makeStepRegistry();
registry.registerAll([
  initStep,
  embedStep,
  retrieveStep,
  mergeStep,
  expandStep,
  reduceStep,
  publishInBody,
  readInBody,
  readAfterLoop,
  innerMapStep,
]);

const HOPLIMIT: TerminationRule = { kind: "hopLimit", maxIterations: 3 };

function makeCtx(over: Partial<CompileContext> = {}): CompileContext {
  return { registry, ...over };
}

// ── Loop ─────────────────────────────────────────────────────────────────────

describe("LoopRegion 编译", () => {
  const buildLoop = (over: {
    focus?: never;
    terminate?: ReadonlyArray<TerminationRule>;
    body?: ReadonlyArray<StepDeclaration<any, any>>;
  } = {}) =>
    plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: over.body ?? [embedStep, retrieveStep, mergeStep],
        focus:
          over.focus ??
          ([
            { node: "t.embed", read: "$.query", write: "$.vec" },
            { node: "t.retrieve", read: "$.vec", write: "$.hits" },
            { node: "t.merge", read: "$.", write: "$." },
          ] as never),
        terminate: over.terminate ?? [HOPLIMIT],
        project: { read: "$.hits" },
        output: T_HIT,
      })
      .build({ id: "t.loop.plan" });

  it("合法 Loop 编译产出 lenses + CompiledRegion", () => {
    const compiled = compilePlan(buildLoop(), makeCtx());
    const region = compiled.compiledSteps[0];
    expect("decl" in region).toBe(false);
    if (!("decl" in region)) {
      expect(region.node.type).toBe("loop");
      expect(region.lenses?.length).toBe(3);
      expect(region.init?.decl.kind).toBe("t.init");
      expect(region.body?.length).toBe(3);
    }
  });

  it("lens get/set 语义：字段投影 + 保留其余字段", () => {
    const compiled = compilePlan(buildLoop(), makeCtx());
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      const embedLens = region.lenses!.find((l) => l.nodeId === "t.embed")!;
      const state = { query: "q", vec: [0], hits: { n: 1 } };
      expect(embedLens.get(state)).toBe("q");
      const next = embedLens.set(state, [42]) as Record<string, unknown>;
      expect(next["vec"]).toEqual([42]);
      expect(next["query"]).toBe("q"); // 其余字段保留
      const mergeLens = region.lenses!.find((l) => l.nodeId === "t.merge")!;
      expect(mergeLens.set(state, { replaced: true })).toEqual({ replaced: true }); // 根替换
    }
  });

  it("body 节点缺 focus 绑定 → 编译期报错", () => {
    const p = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [embedStep, retrieveStep],
        focus: [{ node: "t.embed", read: "$.query", write: "$.vec" }] as never,
        terminate: [HOPLIMIT],
        project: { read: "$.hits" },
        output: T_HIT,
      })
      .build({ id: "t.loop.missing" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/has no focus binding/);
  });

  it("focus 契约不匹配（D12 精确相等）→ 编译期报错", () => {
    // t.embed 的输入是 t.query@1，但绑定读 $.hits（t.hit@1）
    const p = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [embedStep],
        focus: [{ node: "t.embed", read: "$.hits", write: "$.vec" }] as never,
        terminate: [HOPLIMIT],
        project: { read: "$.hits" },
        output: T_HIT,
      })
      .build({ id: "t.loop.mismatch" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/focus read contract mismatch/);
  });

  it("write 路径冲突 → 编译期报错", () => {
    const p = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [embedStep, retrieveStep],
        focus: [
          { node: "t.embed", read: "$.query", write: "$.vec" },
          { node: "t.retrieve", read: "$.vec", write: "$.vec" },
        ] as never,
        terminate: [HOPLIMIT],
        project: { read: "$.hits" },
        output: T_HIT,
      })
      .build({ id: "t.loop.conflict" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/write path conflict/);
  });

  it("终止规则缺失 / maxIterations<=0 → 编译期报错", () => {
    expect(() => compilePlan(buildLoop({ terminate: [] }), makeCtx())).toThrowError(
      /at least one termination rule/,
    );
    expect(() =>
      compilePlan(buildLoop({ terminate: [{ kind: "hopLimit", maxIterations: 0 }] }), makeCtx()),
    ).toThrowError(/maxIterations must be > 0/);
  });

  it("project 字段契约与 Region 输出不符 → 编译期报错", () => {
    const p = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [mergeStep],
        focus: [{ node: "t.merge", read: "$.", write: "$." }] as never,
        terminate: [HOPLIMIT],
        project: { read: "$.query" }, // t.query@1 但 output 声明 t.hit@1
        output: T_HIT,
      })
      .build({ id: "t.loop.project" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/project field is/);
  });

  it("body 内 publishes 声明允许（复用兼容，CR-S12）但外部 reads 它仍报错（inert，P3-D3）", () => {
    // body 步骤带 publishes 声明（如 query.embed）可编译——发布在 body 内不生效
    expect(() =>
      compilePlan(
        buildLoop({
          body: [publishInBody],
          focus: [{ node: "t.publishInBody", read: "$.", write: "$." }] as never,
        }),
        makeCtx(),
      ),
    ).not.toThrow();
    // 但外部步骤 reads 它：顶层可达性不包含 body 内发布 → 编译期报错（不运行期 undefined）
    const after = plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body: [publishInBody],
        focus: [{ node: "t.publishInBody", read: "$.", write: "$." }] as never,
        terminate: [HOPLIMIT],
        project: { read: "$.query" },
        output: T_QUERY,
      })
      .step(readAfterLoop)
      .build({ id: "t.loop.inert" });
    expect(() => compilePlan(after, makeCtx())).toThrowError(/reads unpublished fact/);
  });

  it("body 内 reads 未在 Region 前发布 → 编译期报错（P3-D3）", () => {
    expect(() =>
      compilePlan(
        buildLoop({
          body: [readInBody],
          focus: [{ node: "t.readInBody", read: "$.", write: "$." }] as never,
        }),
        makeCtx(),
      ),
    ).toThrowError(/not published before the region/);
  });
});

// ── FanOut ───────────────────────────────────────────────────────────────────

describe("FanOutRegion 编译", () => {
  const buildFanOut = (over: { concurrency?: number; expand?: never } = {}) =>
    plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: over.expand ?? expandStep,
        item: T_QUERY,
        branch: [embedStep, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: over.concurrency ?? 2,
        failureMode: "failFast",
      })
      .build({ id: "t.fanout.plan" });

  it("合法 FanOut 编译", () => {
    const compiled = compilePlan(buildFanOut(), makeCtx());
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      expect(region.node.type).toBe("fanOut");
      expect(region.expand?.decl.kind).toBe("t.expand");
      expect(region.reduce?.decl.kind).toBe("t.reduce");
      expect(region.body?.length).toBe(2); // branch: embed + retrieve
    }
  });

  it("expand 输出非 arrayOf(item) → 编译期报错", () => {
    // expandStep 输出 arrayOf(T_QUERY)，但声明 item 为 t.vec → 失配
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_VEC,
        branch: [retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.fanout.bad" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/expand of region/);
  });

  it("branch 相邻契约断裂 → 编译期报错", () => {
    // branch: [embedStep, embedStep] → 首节点匹配 item（t.query），
    // 但第 1 个输出 t.vec 与第 2 个输入 t.query 断裂
    const p = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_QUERY,
        branch: [embedStep, embedStep],
        branchOutput: T_VEC,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.fanout.chain" });
    expect(() => compilePlan(p, makeCtx())).toThrowError(/incompatible with next input/);
  });

  it("concurrency 非正整数 → 编译期报错", () => {
    expect(() => compilePlan(buildFanOut({ concurrency: 0 }), makeCtx())).toThrowError(
      /concurrency must be a positive integer/,
    );
  });
});

// ── SubPlan ──────────────────────────────────────────────────────────────────

describe("SubPlanRegion 编译", () => {
  const innerPlan = plan(T_IN)
    .step(innerMapStep)
    .build({ id: "t.inner" });

  const makePlans = (extra: Record<string, ReturnType<typeof plan>> = {}) => {
    const plans: Record<string, unknown> = { "t.inner": innerPlan, ...extra };
    return (id: string) => plans[id] as never;
  };

  it("合法 SubPlan 编译：引用解析 + 递归编译", () => {
    const p = plan(T_IN)
      .subPlan({ id: "call-inner", plan: "t.inner", output: T_HIT })
      .build({ id: "t.outer" });
    const compiled = compilePlan(p, makeCtx({ plans: makePlans() }));
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      expect(region.node.type).toBe("subPlan");
      expect(region.subPlan?.plan.id).toBe("t.inner");
    }
  });

  it("SubPlan 透传 setParams（call-inner:subplan/t.inner.map）→ 子编译时生效", () => {
    const p = plan(T_IN)
      .subPlan({ id: "call-inner", plan: "t.inner", output: T_HIT })
      .build({ id: "t.outer.passthrough" });
    const compiled = compilePlan(p, makeCtx({ plans: makePlans() }), [
      { op: "setParams", node: "call-inner:subplan/t.inner.map", params: { marker: 7 } },
    ]);
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      const inner = region.subPlan?.compiledSteps[0];
      const params = inner && "decl" in inner ? (inner.node as { params: unknown }).params : undefined;
      expect(params).toEqual({ marker: 7 }); // 透传 patch 在子计划编译时应用（§4.7）
    }
  });

  it("未注册 Plan → 编译期报错", () => {
    const p = plan(T_IN)
      .subPlan({ id: "call-missing", plan: "t.missing", output: T_HIT })
      .build({ id: "t.outer.missing" });
    expect(() => compilePlan(p, makeCtx({ plans: makePlans() }))).toThrowError(
      /unregistered plan/,
    );
  });

  it("直接递归（plan 引用自身）→ 编译期报错", () => {
    const selfRef = plan(T_STATE)
      .subPlan({ id: "self", plan: "t.self", output: T_STATE })
      .build({ id: "t.self" });
    const plans = (id: string) => (id === "t.self" ? (selfRef as never) : undefined) as never;
    const p = plan(T_STATE)
      .subPlan({ id: "call-self", plan: "t.self", output: T_STATE })
      .build({ id: "t.outer.self" });
    expect(() => compilePlan(p, makeCtx({ plans }))).toThrowError(/SubPlan recursion detected/);
  });

  it("间接递归（A→B→A）→ 编译期报错", () => {
    const planB = plan(T_IN)
      .subPlan({ id: "call-a", plan: "t.A", output: T_HIT })
      .build({ id: "t.B" });
    const planA = plan(T_IN)
      .subPlan({ id: "call-b", plan: "t.B", output: T_HIT })
      .build({ id: "t.A" });
    const plans = (id: string) => ({ "t.A": planA, "t.B": planB })[id as string] as never;
    expect(() => compilePlan(planA, makeCtx({ plans }))).toThrowError(/SubPlan recursion detected/);
  });

  it("SubPlan 嵌套深度超限 → 编译期报错", () => {
    // 链：L1 → L2 → L3 → L4 → L5（每层 subplan 引用下一层；深度上限默认 4）
    const plans: Record<string, unknown> = {};
    const mk = (id: string, next: string | undefined) =>
      next
        ? plan(T_IN).subPlan({ id: "s", plan: next, output: T_HIT }).build({ id })
        : innerPlan;
    for (let i = 5; i >= 1; i--) plans[`L${i}`] = mk(`L${i}`, i < 5 ? `L${i + 1}` : undefined);
    const lookup = (id: string) => plans[id] as never;
    expect(() =>
      compilePlan(plans["L1"] as never, makeCtx({ plans: lookup })),
    ).toThrowError(/nesting depth/);
  });
});

// ── 层级路径 patch ───────────────────────────────────────────────────────────

describe("层级路径 patch（§6.3 稳定寻址）", () => {
  const loopPlan = plan(T_IN)
    .loop({
      id: "multi-hop",
      init: initStep,
      state: T_STATE,
      fields: STATE_FIELDS,
      body: [embedStep, retrieveStep, mergeStep],
      focus: [
        { node: "t.embed", read: "$.query", write: "$.vec" },
        { node: "t.retrieve", read: "$.vec", write: "$.hits" },
        { node: "t.merge", read: "$.", write: "$." },
      ] as never,
      terminate: [HOPLIMIT],
      project: { read: "$.hits" },
      output: T_HIT,
    })
    .build({ id: "t.patch.plan" });

  it("setParams 命中 body 内节点（multi-hop:body/t.retrieve）", () => {
    const compiled = compilePlan(
      loopPlan,
      makeCtx(),
      [{ op: "setParams", node: "multi-hop:body/t.retrieve", params: {} }],
    );
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      const body = region.body ?? [];
      const retrieve = body.find((u) => "decl" in u && u.node.id === "t.retrieve") as {
        node: { params: unknown };
      };
      expect(retrieve.node.params).toEqual({});
    }
  });

  it("FanOut expand setParams（variants:expand）", () => {
    const fanOutPlan = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_QUERY,
        branch: [embedStep, retrieveStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.patch.fanout" });
    const compiled = compilePlan(
      fanOutPlan,
      makeCtx(),
      [{ op: "setParams", node: "variants:expand", params: { n: 5 } }],
    );
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      expect((region.node as { expand: { params: unknown } }).expand.params).toEqual({ n: 5 });
    }
  });

  it("非法路径（未知槽位名）→ 编译期报错并列出合法槽位", () => {
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [
        { op: "setParams", node: "multi-hop:unknown/x", params: {} },
      ]),
    ).toThrowError(/invalid.*unknown region slot.*body, branch/s);
  });

  it("非尾段缺槽位标记（旧斜杠语法）→ 编译期报错", () => {
    // 迁移提示：`multi-hop/body/x` 里的 body 会被当成节点 id——被解析器拒绝
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [
        { op: "setParams", node: "multi-hop/body/t.retrieve", params: {} },
      ]),
    ).toThrowError(/segment "multi-hop" must be "<regionId>:<slot>"/);
  });

  it("尾段停在槽位上（multi-hop:body）→ 不是节点", () => {
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [{ op: "remove", node: "multi-hop:body" }]),
    ).toThrowError(/ends at a sequence/);
  });

  it("setParams 直接落在 Region 上（multi-hop）→ 需槽位或内部节点", () => {
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [{ op: "setParams", node: "multi-hop", params: {} }]),
    ).toThrowError(/needs a slot/);
  });

  it("单步槽位不是节点：remove multi-hop:init → 只支持 setParams", () => {
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [{ op: "remove", node: "multi-hop:init" }]),
    ).toThrowError(/init only supports setParams/);
  });

  it("setPolicy 目标是槽位而非 Region → 报错", () => {
    expect(() =>
      compilePlan(loopPlan, makeCtx(), [
        { op: "setPolicy", node: "multi-hop:init", policy: { maxIterations: 1 } },
      ]),
    ).toThrowError(/setPolicy target must be a region id/);
  });

  it("replace 命中 body 内节点（multi-hop:body/t.embed）——回归：曾把完整路径当 id", () => {
    const compiled = compilePlan(loopPlan, makeCtx(), [
      { op: "replace", node: "multi-hop:body/t.embed", with: "t.embed", params: { marker: 1 } },
    ]);
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      const embed = (region.body ?? []).find((u) => "decl" in u && u.node.id === "t.embed") as {
        node: { params: unknown };
      };
      expect(embed.node.params).toEqual({ marker: 1 });
    }
  });

  it("remove 命中 branch 内节点（variants:branch/t.retrieve）——回归", () => {
    // 删掉 retrieve 后尾节点是 embed（输出 T_VEC），故 branchOutput 声明为 T_VEC
    const fanOutPlan = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_QUERY,
        branch: [embedStep, retrieveStep],
        branchOutput: T_VEC,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.patch.fanout.remove" });
    const compiled = compilePlan(fanOutPlan, makeCtx(), [
      { op: "remove", node: "variants:branch/t.retrieve" },
    ]);
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      expect(region.body?.length).toBe(1);
      expect((region.body ?? []).every((u) => "decl" in u && u.node.id === "t.embed")).toBe(true);
    }
  });

  it("insertAfter 命中 branch 内锚点（variants:branch/t.embed）——回归", () => {
    // branchOutput 按 patch 后形状声明（插入 retrieve 后尾节点输出 T_HIT）——
    // 只有 patch 后的计划会被编译（applyPatches 是纯结构变换）
    const fanOutPlan = plan(T_QUERY)
      .fanOut({
        id: "variants",
        expand: expandStep,
        item: T_QUERY,
        branch: [embedStep],
        branchOutput: T_HIT,
        reduce: reduceStep,
        output: T_HIT,
        concurrency: 2,
        failureMode: "failFast",
      })
      .build({ id: "t.patch.fanout.insert" });
    const compiled = compilePlan(fanOutPlan, makeCtx(), [
      { op: "insertAfter", node: "variants:branch/t.embed", step: "t.retrieve" },
    ]);
    const region = compiled.compiledSteps[0];
    if (!("decl" in region)) {
      expect((region.body ?? []).map((u) => u.node.id)).toEqual(["t.embed", "t.retrieve"]);
    }
  });
});

// ── Region 结构保护（pinned）与嵌套构造 ────────────────────────────────

describe("Region 结构保护（pinned）与嵌套构造（§4.4）", () => {
  /** Loop 骨架：body 收步骤声明或已构造的 Region 节点（后者 = 嵌套） */
  const makeLoop = (body: ReadonlyArray<RegionChild>) =>
    plan(T_IN)
      .loop({
        id: "multi-hop",
        init: initStep,
        state: T_STATE,
        fields: STATE_FIELDS,
        body,
        focus: [{ node: "variants", read: "$.query", write: "$.hits" }],
        terminate: [HOPLIMIT],
        project: { read: "$.hits" },
        output: T_HIT,
      })
      .build({ id: "t.nested.loop" });

  const nestedFanOut = fanOutRegionNode({
    id: "variants",
    input: T_QUERY,
    output: T_HIT,
    expand: expandStep,
    item: T_QUERY,
    branch: [embedStep, retrieveStep],
    branchOutput: T_HIT,
    reduce: reduceStep,
    concurrency: 2,
    failureMode: "failFast",
  });

  it("builder 支持 body 内嵌 Region（Region 嵌 Region 编译通过）", () => {
    const compiled = compilePlan(makeLoop([nestedFanOut]), makeCtx());
    const loop = compiled.compiledSteps[0];
    expect("decl" in loop).toBe(false);
    if (!("decl" in loop)) {
      expect(loop.body?.length).toBe(1);
      const inner = loop.body![0];
      expect("decl" in inner).toBe(false);
      if (!("decl" in inner)) {
        expect(inner.node.type).toBe("fanOut");
        expect(inner.body?.length).toBe(2); // 内层 FanOut 的 branch 同样编译了
      }
    }
  });

  it("顶层 Region 不可 remove / replace（pinned）", () => {
    const nested = makeLoop([nestedFanOut]);
    expect(() => compilePlan(nested, makeCtx())).not.toThrow(); // 不 patch 时合法
    expect(() =>
      compilePlan(nested, makeCtx(), [{ op: "remove", node: "multi-hop" }]),
    ).toThrowError(/cannot modify pinned node: multi-hop/);
    expect(() =>
      compilePlan(nested, makeCtx(), [{ op: "replace", node: "multi-hop", with: "t.embed" }]),
    ).toThrowError(/cannot modify pinned node: multi-hop/);
  });

  it("嵌套 Region 同样不可 remove（层级路径）", () => {
    expect(() =>
      compilePlan(makeLoop([nestedFanOut]), makeCtx(), [
        { op: "remove", node: "multi-hop:body/variants" },
      ]),
    ).toThrowError(/cannot modify pinned node: variants/);
  });

  it("Region 的 setPolicy / setParams 仍可作用于嵌套 Region", () => {
    const compiled = compilePlan(makeLoop([nestedFanOut]), makeCtx(), [
      { op: "setPolicy", node: "multi-hop:body/variants", policy: { concurrency: 3 } },
      { op: "setParams", node: "multi-hop:body/variants:expand", params: { n: 1 } },
    ]);
    const loop = compiled.compiledSteps[0];
    if (!("decl" in loop)) {
      const inner = loop.body![0];
      if (!("decl" in inner) && inner.node.type === "fanOut") {
        expect(inner.node.concurrency).toBe(3);
        expect(inner.node.expand.params).toEqual({ n: 1 });
      }
    }
  });
});

// ── 终止规则寻址（P3-D4） ───────────────────────────────────────────────────

describe("终止规则寻址（<region>:terminate/<kind>，P3-D4）", () => {
  const loopWithRules = plan(T_IN)
    .loop({
      id: "multi-hop",
      init: initStep,
      state: T_STATE,
      fields: STATE_FIELDS,
      body: [embedStep, retrieveStep, mergeStep],
      focus: [
        { node: "t.embed", read: "$.query", write: "$.vec" },
        { node: "t.retrieve", read: "$.vec", write: "$.hits" },
        { node: "t.merge", read: "$.", write: "$." },
      ] as never,
      terminate: [
        HOPLIMIT,
        { kind: "gainBelow", threshold: 0.5, path: "$.hits" },
        { kind: "enoughHits", threshold: 2, path: "$.hits" },
      ],
      project: { read: "$.hits" },
      output: T_HIT,
    })
    .build({ id: "t.patch.terminate" });

  const ruleKinds = (compiled: ReturnType<typeof compilePlan>): ReadonlyArray<string> => {
    const region = compiled.plan.body.nodes.find((n) => n.id === "multi-hop") as unknown as {
      terminate: ReadonlyArray<{ kind: string }>;
    };
    return region.terminate.map((r) => r.kind);
  };

  it("默认三条规则（仅 hopLimit 必开，另两条模板可选）", () => {
    expect(ruleKinds(compilePlan(loopWithRules, makeCtx()))).toEqual([
      "hopLimit",
      "gainBelow",
      "enoughHits",
    ]);
  });

  it("remove gainBelow → 只删该条，其余保持", () => {
    const compiled = compilePlan(loopWithRules, makeCtx(), [
      { op: "remove", node: "multi-hop:terminate/gainBelow" },
    ]);
    expect(ruleKinds(compiled)).toEqual(["hopLimit", "enoughHits"]);
  });

  it("remove 全部可选规则 → 只剩 hopLimit（合法：循环跑满上界）", () => {
    const compiled = compilePlan(loopWithRules, makeCtx(), [
      { op: "remove", node: "multi-hop:terminate/gainBelow" },
      { op: "remove", node: "multi-hop:terminate/enoughHits" },
    ]);
    expect(ruleKinds(compiled)).toEqual(["hopLimit"]);
  });

  it("remove hopLimit → 编译期拒绝（循环必须有迭代上界）", () => {
    expect(() =>
      compilePlan(loopWithRules, makeCtx(), [
        { op: "remove", node: "multi-hop:terminate/hopLimit" },
      ]),
    ).toThrowError(/mandatory hopLimit/);
  });

  it("未声明的规则 kind → 报错并列出已声明规则", () => {
    expect(() =>
      compilePlan(loopWithRules, makeCtx(), [
        { op: "remove", node: "multi-hop:terminate/nope" },
      ]),
    ).toThrowError(/not found.*hopLimit/);
  });

  it("路径必须恰好落到规则 kind（不能停在 terminate）", () => {
    expect(() =>
      compilePlan(loopWithRules, makeCtx(), [{ op: "remove", node: "multi-hop:terminate" }]),
    ).toThrowError(/terminate\/<ruleKind>/);
  });

  it("非 remove 的 op 寻址 terminate → 编译期报错（终止规则不是节点）", () => {
    expect(() =>
      compilePlan(loopWithRules, makeCtx(), [
        { op: "replace", node: "multi-hop:terminate/gainBelow", with: "t.embed" },
      ]),
    ).toThrowError(/only support remove/);
  });

  it("explain 反映删除后的生效策略（gainThreshold 消失）", () => {
    const compiled = compilePlan(loopWithRules, makeCtx(), [
      { op: "remove", node: "multi-hop:terminate/gainBelow" },
    ]);
    const loopNode = explain(compiled).nodes.find((n) => n.region === "loop");
    expect(loopNode?.policy?.gainThreshold).toBeUndefined();
    expect(loopNode?.policy?.enoughHitsThreshold).toBe(2);
  });
});
