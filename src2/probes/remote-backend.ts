/**
 * P0.3 远程后端探针（设计文档 §8.5 / §9.5）
 *
 * 验证目标：
 *   1. HTTP 请求可被 Effect 取消（AbortController），取消时 abort 被调用，不留悬空请求
 *   2. 远程后端调用异常映射为稳定领域错误（401→Unauthorized / 429→RateLimited / 5xx→Transient）
 *   3. Scope 清理：请求完成或取消后无遗留
 *
 * 实现：Effect.async + AbortController，注册取消 finalizer 调 controller.abort()。
 * 远程后端是"可中断"语义（与 native 的 uninterruptible 对照，见 native-backend.ts）。
 */
import { Effect } from "effect";
import { Unauthorized, RateLimited, Transient, Cancelled, MalformedResponse, type DomainError } from "./schema-proto";

// ─────────────────────────────────────────────────────────────────────────────
// 可注入的 fetcher（测试用 fake，生产用 global fetch）
// ─────────────────────────────────────────────────────────────────────────────
export type Fetcher = {
  fetch(url: string, init?: RequestInit): Promise<Response>;
};

export const globalFetcher: Fetcher = { fetch: (u, i) => fetch(u, i) };

// ─────────────────────────────────────────────────────────────────────────────
// abortableRequest：可取消的 HTTP 调用
//
// Effect.async 注册：
//   - 启动 fetch（带 AbortController.signal）
//   - 返回取消 finalizer：controller.abort()
// 取消（interrupt / race 胜出 / timeout）时 effect 调用 finalizer，abort fetch。
// ─────────────────────────────────────────────────────────────────────────────
export function abortableRequest(
  fetcher: Fetcher,
  url: string,
  init: RequestInit = {},
): Effect.Effect<Response, Transient | Cancelled, never> {
  // Effect.async 返回的 finalizer 只在 effect 被“取消”时执行（成功完成不执行），
  // 这正是 abort 的正确语义：正常读完 body 不 abort，取消才 abort 在途请求。
  // 经探针验证：race / timeout / Fiber.interrupt（fork 与取消在同一 scope）
  // 都可靠触发此 finalizer。
  return Effect.async<Response, Transient | Cancelled>((resume) => {
    const controller = new AbortController();
    fetcher
      .fetch(url, { ...init, signal: controller.signal })
      .then((resp) => resume(Effect.succeed(resp)))
      .catch((err: unknown) => {
        const e = err as { name?: string; message?: string };
        if (e?.name === "AbortError" || controller.signal.aborted) {
          resume(Effect.fail(new Cancelled({ message: "request aborted" })));
        } else {
          resume(Effect.fail(new Transient({ message: String(e?.message ?? err) })));
        }
      });
    // 取消 finalizer：abort 在途请求
    return Effect.sync(() => controller.abort());
  });
}

/** HTTP 状态码 → 领域错误（设计文档：后端负责把厂商异常映射成稳定领域错误） */
export function statusToError(status: number, body: string): DomainError | null {
  if (status === 401 || status === 403) return new Unauthorized({ message: `HTTP ${status}: ${body}` });
  if (status === 429) return new RateLimited({ message: `HTTP 429: ${body}` });
  if (status >= 500) return new Transient({ message: `HTTP ${status}: ${body}` });
  return null;
}

/**
 * 完整远程调用：abortableRequest + 状态码归并 + JSON 解析。
 * 失败映射为 DomainError（ParseError 在 surface 归并，这里直接映射为 MalformedResponse）。
 */
export function remoteJson<T = unknown>(
  fetcher: Fetcher,
  url: string,
  init: RequestInit = {},
): Effect.Effect<T, DomainError, never> {
  return Effect.gen(function* (_) {
    const resp = yield* _(abortableRequest(fetcher, url, init));
    const text = yield* _(Effect.tryPromise({ try: () => resp.text(), catch: (e) => new Transient({ message: String(e) }) }));
    const mapped = statusToError(resp.status, text);
    if (mapped) return yield* _(Effect.fail(mapped));
    try {
      return JSON.parse(text) as T;
    } catch {
      return yield* _(Effect.fail(new MalformedResponse({ message: "invalid JSON", raw: text.slice(0, 200) })));
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Ollama embedder（远程能力探针）
// POST /api/embeddings { model, prompt } -> { embedding: number[] }
// ─────────────────────────────────────────────────────────────────────────────
export interface OllamaEmbedder {
  readonly baseUrl: string;
  readonly model: string;
  embed(prompt: string): Effect.Effect<number[], DomainError, never>;
}

export function makeOllamaEmbedder(fetcher: Fetcher, baseUrl: string, model: string): OllamaEmbedder {
  return {
    baseUrl,
    model,
    embed(prompt: string) {
      return Effect.gen(function* (_) {
        const body = JSON.stringify({ model, prompt });
        const r = yield* _(remoteJson<{ embedding?: number[] }>(fetcher, `${baseUrl}/api/embeddings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }));
        if (!Array.isArray(r.embedding)) {
          return yield* _(Effect.fail(new MalformedResponse({ message: "missing embedding array" })));
        }
        return r.embedding;
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// FakeFetcher：测试用，可控延迟、可观测 abort
// ─────────────────────────────────────────────────────────────────────────────
export interface FakeFetcher extends Fetcher {
  /** abort 是否被调用（验证取消语义） */
  abortCalled: boolean;
  /** 完成的请求次数 */
  completed: number;
  /** 下一次响应（可设为永不完成以测试取消） */
  setResponse(resp: Response): void;
  setNeverComplete(): void;
}

export function makeFakeFetcher(opts: { status?: number; body?: unknown; delayMs?: number } = {}): FakeFetcher {
  let mode: "response" | "never" = "response";
  let nextResp = new Response(JSON.stringify(opts.body ?? { ok: true }), { status: opts.status ?? 200 });
  const delayMs = opts.delayMs ?? 0;
  const state = { abortCalled: false, completed: 0 };
  return {
    get abortCalled() {
      return state.abortCalled;
    },
    get completed() {
      return state.completed;
    },
    setResponse(resp: Response) {
      nextResp = resp;
      mode = "response";
    },
    setNeverComplete() {
      mode = "never";
    },
    fetch(_url: string, init?: RequestInit) {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => {
        state.abortCalled = true;
      });
      return new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => {
          if (mode === "never") return; // 永不 resolve，只能靠 abort
          state.completed += 1;
          resolve(nextResp.clone());
        }, delayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    },
  };
}
