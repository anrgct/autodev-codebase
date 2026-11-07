import { describe, it, expect } from "vitest"
import {
  resolveQueryPrefix,
  resolveDocumentPrefix,
  QWEN_PREFILL_TEMPLATE,
  JINA_QUERY_PREFIX,
} from "./instruction-prefix"
import { IEmbedder } from "../interfaces"

// ============================================================================
// resolveQueryPrefix 测试
// ============================================================================

describe("resolveQueryPrefix", () => {
  // ── llamacpp（专用 embedding 模型） ──────────────
  describe("llamacpp provider (dedicated embedding models)", () => {
    it('returns "Query: " prefix for jina-embeddings-v5 models', () => {
      const result = resolveQueryPrefix("find auth", "llamacpp", "jina-embeddings-v5-nano-retrieval")
      expect(result).toBe("Query: find auth")
    })

    it("prevents duplicate prefix for jina models", () => {
      const result = resolveQueryPrefix("Query: find auth", "llamacpp", "jina-embeddings-v5-nano-retrieval")
      expect(result).toBe("Query: find auth")
    })

    it("returns query unchanged for non-jina models", () => {
      const result = resolveQueryPrefix("find auth", "llamacpp", "mxbai-embed-large-v1-f16")
      expect(result).toBe("find auth")
    })

    it("returns query unchanged when modelId is undefined", () => {
      const result = resolveQueryPrefix("find auth", "llamacpp", undefined)
      expect(result).toBe("find auth")
    })
  })

  // ── ollama + qwen3-embedding ─────────────────────
  describe("ollama + qwen3-embedding models", () => {
    it("applies prefill to qwen3-embedding:0.6b", () => {
      const result = resolveQueryPrefix("test function", "ollama", "qwen3-embedding:0.6b")
      expect(result).toBe(QWEN_PREFILL_TEMPLATE + "test function")
    })

    it("applies prefill to qwen3-embedding:4b", () => {
      const result = resolveQueryPrefix("async await", "ollama", "qwen3-embedding:4b")
      expect(result).toBe(QWEN_PREFILL_TEMPLATE + "async await")
      expect(result).toContain("Instruct:")
      expect(result).toContain("Query: async await")
    })

    it("applies prefill to qwen3-embedding:8b", () => {
      const result = resolveQueryPrefix("db connection", "ollama", "qwen3-embedding:8b")
      expect(result).toContain("Instruct:")
      expect(result).toContain("Query: db connection")
    })

    it("prevents duplicate prefill", () => {
      const prefilled = QWEN_PREFILL_TEMPLATE + "existing query"
      const result = resolveQueryPrefix(prefilled, "ollama", "qwen3-embedding:0.6b")
      expect(result).toBe(prefilled)
    })

    it("does NOT apply to non-qwen3 ollama models", () => {
      expect(resolveQueryPrefix("test", "ollama", "nomic-embed-text")).toBe("test")
      expect(resolveQueryPrefix("test", "ollama", "mxbai-embed-large")).toBe("test")
    })

    it("does NOT apply when modelId is undefined", () => {
      expect(resolveQueryPrefix("test", "ollama", undefined)).toBe("test")
    })

    it("does NOT apply when modelId is empty", () => {
      expect(resolveQueryPrefix("test", "ollama", "")).toBe("test")
    })

    it("does NOT apply to qwen-embedding (wrong pattern)", () => {
      expect(resolveQueryPrefix("test", "ollama", "qwen-embedding")).toBe("test")
    })
  })

  // ── 其他 provider 不受影响 ───────────────────────
  describe("other providers", () => {
    it("returns query unchanged for openai", () => {
      expect(resolveQueryPrefix("test", "openai", "text-embedding-3-small")).toBe("test")
    })

    it("returns query unchanged for gemini", () => {
      expect(resolveQueryPrefix("test", "gemini", "text-embedding-004")).toBe("test")
    })

    it("returns query unchanged for mistral", () => {
      expect(resolveQueryPrefix("test", "mistral", "codestral-embed-2505")).toBe("test")
    })

    it("returns query unchanged for openai-compatible", () => {
      expect(resolveQueryPrefix("test", "openai-compatible", "text-embedding-3-small")).toBe("test")
    })
  })

  // ── 复杂查询 ─────────────────────────────────────
  describe("complex queries", () => {
    it("handles multi-line queries", () => {
      const result = resolveQueryPrefix("find async\nfunctions", "ollama", "qwen3-embedding:4b")
      expect(result).toContain("Instruct:")
      expect(result).toContain("Query: find async\nfunctions")
    })

    it("handles queries with special characters", () => {
      const result = resolveQueryPrefix("React.useEffect() [state]", "ollama", "qwen3-embedding:8b")
      expect(result).toContain("Query: React.useEffect() [state]")
    })
  })
})

// ============================================================================
// resolveDocumentPrefix 测试
// ============================================================================

describe("resolveDocumentPrefix", () => {
  function createMockEmbedder(name: string, modelPath?: string): IEmbedder {
    return {
      embedderInfo: { name: name as any },
      modelPath,
      createEmbeddings: async () => ({ embeddings: [] }),
      validateConfiguration: async () => ({ valid: true }),
      optimalBatchSize: 1,
      poolingMode: "mean",
    } as unknown as IEmbedder
  }

  describe("llamacpp provider", () => {
    it('returns "Query: " for jina-embeddings-v5 models', () => {
      const embedder = createMockEmbedder(
        "llamacpp",
        "models/jina-embeddings-v5-nano-retrieval-Q8_0.gguf",
      )
      expect(resolveDocumentPrefix(embedder)).toBe("Query: ")
    })

    it("returns undefined for non-jina models", () => {
      const embedder = createMockEmbedder("llamacpp", "models/mxbai-embed-large-v1-f16.gguf")
      expect(resolveDocumentPrefix(embedder)).toBeUndefined()
    })
  })

  describe("unrelated providers", () => {
    const providers = ["ollama", "openai", "jina", "openai-compatible"]
    for (const provider of providers) {
      it(`returns undefined for ${provider}`, () => {
        const embedder = createMockEmbedder(
          provider,
          "jina-embeddings-v5-nano-retrieval.gguf",
        )
        expect(resolveDocumentPrefix(embedder)).toBeUndefined()
      })
    }
  })

  describe("edge cases", () => {
    it("returns undefined when embedder has no modelPath", () => {
      const embedder = createMockEmbedder("llamacpp")
      expect(resolveDocumentPrefix(embedder)).toBeUndefined()
    })

    it("extracts model name from full GGUF path", () => {
      const embedder = createMockEmbedder(
        "llamacpp",
        "/home/user/models/jina-embeddings-v5-text-nano-retrieval-GGUF/v5-nano-retrieval-Q8_0.gguf",
      )
      expect(resolveDocumentPrefix(embedder)).toBe(JINA_QUERY_PREFIX)
    })
  })
})
