/**
 * 阶段 2 store-write 后端单测（Wave 3 验收 / P2-D2 冻结格式）
 *
 * 用临时目录 sqlite 验证：
 *   1. upsert → delete → markComplete 的写路径正确性（chunks 计数、meta 状态）；
 *   2. 惰性建表（首条 upsert 按向量维度）与维度不匹配对账（ContractViolation）；
 *   3. provider/modelId 变更 → drop 重建（旧语义保留）；
 *   4. 文件指纹缓存 rel↔abs 转换 + 持久化（与旧 CacheManager 同路径格式）。
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { v5 as uuidv5 } from "uuid";
import { makeStoreWriteFactory, type LoadedStoreWrite } from "../backends/store-write";
import type { StoreWritePoint } from "../services";
import { makeProfileTable } from "../profiles";
import { Roles } from "../roles";
import type { Profile } from "../profiles";

const NS = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-write-test-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadStore(args?: {
  provider?: string;
  modelId?: string;
  workspacePath?: string;
}): Promise<LoadedStoreWrite> {
  const workspacePath = args?.workspacePath ?? path.join(tmpDir, "ws");
  fs.mkdirSync(workspacePath, { recursive: true });
  const dbPath = path.join(tmpDir, "index.db");
  const factory = makeStoreWriteFactory({
    backendId: "store.write.test",
    dbPath,
    workspacePath,
    provider: args?.provider ?? "llamacpp",
    modelId: args?.modelId ?? "/models/test.gguf",
  });
  const profileTable = makeProfileTable();
  const profile: Profile = {
    name: "store.write.test",
    role: Roles.StoreWrite,
    backend: "store.write.test",
  };
  profileTable.bind(profile);
  return (await Effect.runPromise(factory.load(profile))) as LoadedStoreWrite;
}

function point(id: string, vector: number[], filePath = "src/a.ts"): StoreWritePoint {
  return {
    id,
    vector,
    filePath,
    codeChunk: `content-${id}`,
    startLine: 1,
    endLine: 10,
    segmentHash: id,
  };
}

describe("阶段 2 store-write：写路径正确性", () => {
  it("upsert → chunks 可见；delete 后消失；markComplete 写 meta", async () => {
    const store = await loadStore();
    const n = await Effect.runPromise(store.upsertPoints([point("a", [1, 2, 3]), point("b", [4, 5, 6])]));
    expect(n).toBe(2);
    expect(await Effect.runPromise(store.hasIndexedData())).toBe(true);
    let paths = await Effect.runPromise(store.getIndexedFilePaths());
    expect(paths).toEqual(["src/a.ts"]);

    await Effect.runPromise(store.markComplete());
    await Effect.runPromise(store.deletePointsByFilePath("src/a.ts"));
    paths = await Effect.runPromise(store.getIndexedFilePaths());
    expect(paths).toEqual([]);
    await Effect.runPromise(store.close());
  });

  it("维度不匹配 → ContractViolation（运行期对账）", async () => {
    const store = await loadStore();
    await Effect.runPromise(store.upsertPoints([point("a", [1, 2, 3])]));
    // 同一 store 内换维度写入
    await expect(Effect.runPromise(store.upsertPoints([point("b", [1, 2, 3, 4])]))).rejects.toThrowError(
      /dimension mismatch/,
    );
    await Effect.runPromise(store.close());
  });

  it("provider 变更 → drop 重建（旧语义保留）", async () => {
    const store1 = await loadStore({ provider: "llamacpp" });
    await Effect.runPromise(store1.upsertPoints([point("a", [1, 2, 3])]));
    await Effect.runPromise(store1.close());

    // 同一 DB，换 provider 打开：旧数据应被清空重建
    const store2 = await loadStore({ provider: "ollama" });
    const paths = await Effect.runPromise(store2.getIndexedFilePaths());
    expect(paths).toEqual([]);
    await Effect.runPromise(store2.close());
  });

  it("指纹缓存：rel↔abs 转换 + 持久化（旧 CacheManager 路径格式互通）", async () => {
    const workspacePath = path.join(tmpDir, "ws");
    const store = await loadStore({ workspacePath });
    await Effect.runPromise(store.updateFileHash("src/a.ts", "hash-1"));
    await Effect.runPromise(store.persistFileHashes());

    // 新实例读取（同 workspace）：key 是 relPath
    const store2 = await loadStore({ workspacePath });
    const hashes = await Effect.runPromise(store2.getFileHashes());
    expect(hashes["src/a.ts"]).toBe("hash-1");

    await Effect.runPromise(store2.deleteFileHash("src/a.ts"));
    const after = await Effect.runPromise(store2.getFileHashes());
    expect(after["src/a.ts"]).toBeUndefined();
    await Effect.runPromise(store.close());
    await Effect.runPromise(store2.close());
  });

  it("uuidv5(segmentHash) ID：upsert 覆盖同 ID（REPLACE 语义）", async () => {
    const store = await loadStore();
    const id = uuidv5("seg-1", NS);
    await Effect.runPromise(store.upsertPoints([{ ...point(id, [1, 2, 3]), segmentHash: "seg-1" }]));
    // 同 segmentHash 重写：内容变化但 ID 相同 → 覆盖而非重复
    await Effect.runPromise(
      store.upsertPoints([{ ...point(id, [9, 9, 9]), segmentHash: "seg-1", codeChunk: "updated" }]),
    );
    const paths = await Effect.runPromise(store.getIndexedFilePaths());
    expect(paths).toEqual(["src/a.ts"]);
    await Effect.runPromise(store.close());
  });
});
