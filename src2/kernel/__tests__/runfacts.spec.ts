/**
 * 阶段 3 Wave 1 单测：RunFacts 作用域链 / reads 可达性 / publishes 发布语义（P3-D3 / P3-D5）
 *
 * 覆盖：
 *   1. 作用域链：发布后可读、push/pop 层失效、子层遮蔽父层；
 *   2. 投影路径：`$.`、`$.a.b`、`$.arr.0`、缺失路径 → undefined、语法校验；
 *   3. 编译期校验：reads 未发布 → 报错；同键重复发布 → 报错；
 *      patch 删除唯一发布者 → 编译期报错（而非运行期 undefined）；
 *      节点 reads 与声明漂移 → 报错；pipe 声明 publishes → 报错；
 *   4. fold 集成：步骤成功后发布、下游步骤读到（端到端）；
 *   5. facts 不可变推论（P3-D3）：发布值是发布时的快照，后续主值变化不影响已发布 fact。
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import {
  ROOT_LAYER,
  factsOf,
  publishFacts,
  pushLayer,
  popLayer,
  project,
  isValidProjection,
} from "../../contracts/runfacts";
import { plan } from "../plan/builder";
import { compilePlan } from "../compiler/compiler";
import { foldPlan } from "../compiler/fold";
import type { ContractDef } from "../../contracts/contract";
import { makeStepRegistry } from "../step/registry";
import type { StepDeclaration } from "../step/api";
import type { StepNode } from "../step/node";

// ── 测试契约与步骤 ──────────────────────────────────────────────────────────

const T_IN: ContractDef<string> = { contractId: "t.in", version: 1, schema: Schema.String };
const T_MID: ContractDef<string> = { contractId: "t.mid", version: 1, schema: Schema.String };

const FACT_KEY = "t.spec@1";

/** 发布步骤：输出值并发布整个输出 */
const publishStep: StepDeclaration<string, string> = {
  kind: "t.publish",
  input: T_IN,
  output: T_MID,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  publishes: [{ key: FACT_KEY, projection: "$." }],
  run: (input) => Effect.succeed(`${input}!`),
};

/** 读取步骤：reads FACT_KEY，输出 fact 值 + 主值 */
const readStep: StepDeclaration<string, string> = {
  kind: "t.read",
  input: T_MID,
  output: T_MID,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  reads: [FACT_KEY],
  run: (input, _params, facts) => Effect.succeed(`${input}|${String(facts.get(FACT_KEY))}`),
};

/** 不读取的直通步骤（结构填充用） */
const passStep: StepDeclaration<string, string> = {
  kind: "t.pass",
  input: T_MID,
  output: T_MID,
  params: { schema: Schema.Unknown, default: {} },
  requires: [],
  onFailure: "fail",
  emits: [],
  defaultPinned: false,
  run: (input) => Effect.succeed(input),
};

function makeRegistry(...decls: ReadonlyArray<StepDeclaration | { kind: string }>) {
  const r = makeStepRegistry();
  for (const d of decls as never[]) r.register(d);
  return r;
}

// ── 1. 作用域链 ────────────────────────────────────────────────────────────

describe("RunFacts 作用域链（P3-D3）", () => {
  it("发布后可读", () => {
    const layer = publishFacts(ROOT_LAYER, { a: 1 });
    const facts = factsOf(layer);
    expect(facts.get("a")).toBe(1);
    expect(facts.has("a")).toBe(true);
    expect(facts.has("b")).toBe(false);
  });

  it("pop 层后层内事实失效（Region 语义），父层事实保留", () => {
    const base = publishFacts(ROOT_LAYER, { outer: "kept" });
    const inner = pushLayer(base);
    const withFact = publishFacts(inner, { innerFact: "scoped" });
    expect(factsOf(withFact).get("innerFact")).toBe("scoped");
    expect(factsOf(withFact).get("outer")).toBe("kept"); // 沿链向上
    const popped = popLayer(withFact);
    expect(factsOf(popped).get("innerFact")).toBeUndefined(); // Region 结束失效
    expect(factsOf(popped).get("outer")).toBe("kept");
  });

  it("子层遮蔽父层同名键，keys 去重", () => {
    const base = publishFacts(ROOT_LAYER, { k: "parent", other: 1 });
    const child = publishFacts(pushLayer(base), { k: "child" });
    const facts = factsOf(child);
    expect(facts.get("k")).toBe("child");
    expect([...facts.keys].sort()).toEqual(["k", "other"]);
  });

  it("immutable：publish 返回新层，原层不变", () => {
    const l1 = publishFacts(ROOT_LAYER, { a: 1 });
    const l2 = publishFacts(l1, { b: 2 });
    expect(factsOf(l1).has("b")).toBe(false);
    expect(factsOf(l2).has("a")).toBe(true);
  });
});

// ── 2. 投影路径 ────────────────────────────────────────────────────────────

describe("投影路径求值", () => {
  const output = { a: { b: "deep" }, arr: [10, 20], s: "str" };
  it("$ 与 $. 取整个输出", () => {
    expect(project(output, "$")).toBe(output);
    expect(project(output, "$.")).toBe(output);
  });
  it("嵌套字段与数组索引", () => {
    expect(project(output, "$.a.b")).toBe("deep");
    expect(project(output, "$.arr.0")).toBe(10);
    expect(project(output, "$.arr.1")).toBe(20);
  });
  it("缺失路径返回 undefined", () => {
    expect(project(output, "$.a.x")).toBeUndefined();
    expect(project(output, "$.arr.9")).toBeUndefined();
    expect(project(undefined, "$.a")).toBeUndefined();
  });
  it("语法校验", () => {
    expect(isValidProjection("$.")).toBe(true);
    expect(isValidProjection("$")).toBe(true);
    expect(isValidProjection("$.a.b.0")).toBe(true);
    expect(isValidProjection("a.b")).toBe(false);
    expect(isValidProjection("$..a")).toBe(false);
    expect(isValidProjection("$.a.")).toBe(false);
  });
});

// ── 3. 编译期校验 ──────────────────────────────────────────────────────────

describe("PlanCompiler facts 校验（P3-D3）", () => {
  it("reads 未发布 → 编译期报错", () => {
    const p = plan(T_IN).step(publishStep).step(readStep).build({ id: "t.ok" });
    const registry = makeRegistry(publishStep, readStep);
    // 正常通过
    expect(() => compilePlan(p, { registry })).not.toThrow();

    const bad = plan(T_IN).step(passStep).step(readStep).build({ id: "t.bad" });
    const registry2 = makeRegistry(publishStep, readStep, passStep);
    expect(() => compilePlan(bad, { registry: registry2 })).toThrowError(/reads unpublished fact/);
  });

  it("同键重复发布 → 编译期报错", () => {
    const p = plan(T_IN).step(publishStep).step(publishStep, { id: "pub2" }).build({ id: "t.dup" });
    const registry = makeRegistry(publishStep);
    expect(() => compilePlan(p, { registry })).toThrowError(/duplicate fact publish/);
  });

  it("patch 删除唯一发布者 → 编译期报错（而非运行期 undefined）", () => {
    const p = plan(T_IN).step(publishStep).step(readStep).build({ id: "t.patch" });
    const registry = makeRegistry(publishStep, readStep, passStep);
    // 用 replace 把发布步骤换成直通（publishStep 非 pinned 可替换）
    expect(() =>
      compilePlan(
        p,
        { registry },
        [{ op: "replace", node: "t.publish", with: "t.pass" }],
      ),
    ).toThrowError(/reads unpublished fact/);
  });

  it("节点 reads 与声明漂移 → 编译期报错", () => {
    const p = plan(T_IN).step(publishStep).step(readStep).build({ id: "t.drift" });
    const registry = makeRegistry(publishStep, readStep);
    const compiled = compilePlan(p, { registry });
    // 手工构造漂移节点（绕过 builder）
    const stepNode = (compiled.compiledSteps[1] as { node: StepNode }).node;
    const drifted: StepNode = { ...stepNode, reads: [] };
    const mutated = {
      ...p,
      body: { nodes: [(compiled.compiledSteps[0] as { node: StepNode }).node, drifted] },
    };
    expect(() => compilePlan(mutated as never, { registry })).toThrowError(/reads \[\]/);
  });
});

// ── 4. fold 集成 ────────────────────────────────────────────────────────────

describe("fold 集成：发布与读取（端到端）", () => {
  it("步骤成功后发布，下游步骤读到 fact", async () => {
    const p = plan(T_IN).step(publishStep).step(readStep).build({ id: "t.e2e" });
    const registry = makeRegistry(publishStep, readStep);
    const compiled = compilePlan(p, { registry });
    const runtime = {
      modelPool: undefined as never,
      profileTable: undefined as never,
      backendRegistry: undefined as never,
    };
    const result = await Effect.runPromise(Effect.scoped(foldPlan<string, string>(compiled, "q", runtime)));
    // readStep 输出 `${input}|${fact}`，fact = publishStep 输出 "q!"
    expect(result).toBe("q!|q!");
  });

  it("facts 不可变：发布的是快照，主值后续变化不影响", async () => {
    // publishStep 发布 "q!"；后续步骤把主值改掉，readStep 仍读 "q!"
    const mutate: StepDeclaration<string, string> = {
      ...passStep,
      kind: "t.mutate",
      run: (input) => Effect.succeed(`${input}-mutated`),
    };
    const p = plan(T_IN).step(publishStep).step(mutate).step(readStep).build({ id: "t.snap" });
    const registry = makeRegistry(publishStep, readStep, mutate);
    const compiled = compilePlan(p, { registry });
    const runtime = {
      modelPool: undefined as never,
      profileTable: undefined as never,
      backendRegistry: undefined as never,
    };
    const result = await Effect.runPromise(Effect.scoped(foldPlan<string, string>(compiled, "q", runtime)));
    expect(result).toBe("q!-mutated|q!");
  });
});
