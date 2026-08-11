/**
 * P0.7 基线测量脚本（设计文档 §15.3，参考数据非门槛）
 *
 * 测量项：
 *   1. Effect runPromise 一次调用 overhead（Surface 边界成本）
 *   2. Schema decode overhead（契约校验成本）
 *   3. ollama embed 延迟（F2LLM-v2-80M，3 次取中位数）
 *
 * 完整搜索冷/热启动、索引吞吐需 src2 搜索 Plan（阶段 1）落地后才能测，
 * 本脚本只测 effect 技术栈自身的固定成本。
 *
 * 运行：npx tsx src2/probes/baseline.ts
 */
import { Effect, Schema } from "effect";
import { makeOllamaEmbedder, globalFetcher } from "./remote-backend";

async function main() {
  console.log("=== P0.7 基线测量 ===\n");

  // 1. runPromise 一次 overhead
  {
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      await Effect.runPromise(Effect.succeed(i));
    }
    const total = performance.now() - t0;
    console.log(`runPromise(succeed) x1000: ${total.toFixed(2)} ms, 单次≈${(total / 1000).toFixed(4)} ms`);
  }

  // 2. Schema decode overhead
  {
    const S = Schema.Struct({ a: Schema.String, b: Schema.Number, c: Schema.Array(Schema.Number) });
    const sample = { a: "x", b: 1, c: [1, 2, 3] };
    const t0 = performance.now();
    for (let i = 0; i < 50000; i++) {
      Schema.decodeUnknownSync(S)(sample);
    }
    console.log(`Schema decode x50000: ${(performance.now() - t0).toFixed(2)} ms, 单次≈${((performance.now() - t0) / 50000).toFixed(5)} ms`);
  }

  // 3. ollama embed 延迟（F2LLM）
  try {
    const tagsRes = await fetch("http://localhost:11434/api/tags");
    if (!tagsRes.ok) throw new Error("ollama not reachable");
    const tags = (await tagsRes.json()) as { models?: { name: string }[] };
    const model = tags.models?.map((m) => m.name).find((n) => n.includes("F2LLM"));
    if (!model) {
      console.log("ollama embed: F2LLM 模型未找到，跳过");
    } else {
      const emb = makeOllamaEmbedder(globalFetcher, "http://localhost:11434", model);
      const query = "hello world this is a semantic search test query";
      const times: number[] = [];
      let dim = 0;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        const vec = await Effect.runPromise(emb.embed(query));
        times.push(performance.now() - t);
        dim = vec.length;
      }
      times.sort((a, b) => a - b);
      console.log(`ollama embed (${model}) dim=${dim} x3: [${times.map((t) => t.toFixed(1)).join(", ")}] ms, 中位数=${times[1].toFixed(1)} ms`);
    }
  } catch (e) {
    console.log(`ollama embed: 不可达，跳过 (${(e as Error).message})`);
  }

  console.log("\n=== 基线测量完成 ===");
}

main().catch((e) => {
  console.error("baseline failed:", e);
  process.exit(1);
});
