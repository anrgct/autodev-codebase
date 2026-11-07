/**
 * EmbedQuery 后端防御单测：空向量不变量（两跳空查询事故的对齐修复）
 *
 * embed 出口必须拒绝空向量（[]）——embedder 对空/纯空白文本可能返回 []，
 * 放过会一路传到 store 维度对账处变成晦涩的 ContractViolation。
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { makeEmbedQueryFactory } from "../backends/embed-query";
import type { IEmbedder } from "../../../src/code-index/interfaces/embedder";

/** 按文本返回向量：空文本 → []（模拟真实 embedder 对空串的行为） */
function fakeEmbedder(): IEmbedder {
  return {
    createEmbeddings: async (texts: string[]) => ({
      embeddings: texts.map((t) => (t.length === 0 ? [] : [1, 2, 3])),
    }),
    validateConfiguration: async () => ({ valid: true }),
    get embedderInfo() {
      return { name: "llamacpp" as const };
    },
    get optimalBatchSize() {
      return 1;
    },
    get poolingMode() {
      return "last-token" as const;
    },
  } as IEmbedder;
}

const factory = makeEmbedQueryFactory({
  backendId: "embed.query.fake",
  createEmbedder: fakeEmbedder,
  deviceClass: "local",
});

describe("makeEmbedQueryFactory", () => {
  it("warmup 探测维度作为真值", async () => {
    const model = (await Effect.runPromise(factory.load({} as never))) as { dimension: number };
    expect(model.dimension).toBe(3);
  });

  it("正常文本返回向量", async () => {
    const model = (await Effect.runPromise(factory.load({} as never))) as {
      embed: (t: string) => Effect.Effect<number[], unknown>;
    };
    const vec = await Effect.runPromise(model.embed("hello") as never);
    expect(vec).toEqual([1, 2, 3]);
  });

  it("空文本 → 空向量被拒绝（Transient，不流向下游）", async () => {
    const model = (await Effect.runPromise(factory.load({} as never))) as {
      embed: (t: string) => Effect.Effect<number[], unknown>;
    };
    const err = await Effect.runPromise(Effect.flip(model.embed("") as never));
    expect(err).toMatchObject({ _tag: "Transient" });
  });
});
