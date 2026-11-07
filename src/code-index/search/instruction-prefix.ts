import { EmbedderProvider, IEmbedder } from "../interfaces"
import { getGlobalLogger } from "../../utils/logger"

// ============================================================================
// 模板常量
// ============================================================================

/** Qwen3 embedding 模型专用预填充模板（ollama provider） */
export const QWEN_PREFILL_TEMPLATE =
  "Instruct: Given a search query, retrieve relevant passages that answer the query.\nQuery: "

/** jina-embeddings-v5 检索模型前缀 */
export const JINA_QUERY_PREFIX = "Query: "

// ============================================================================
// 内部工具
// ============================================================================

/** 检查模型 ID 是否包含 jina-embeddings-v5 */
function _isJinaV5Model(modelId: string): boolean {
  return modelId.includes("jina-embeddings-v5")
}

/** 获取 logger 实例（惰性） */
function _logger() {
  return getGlobalLogger()
}

// ============================================================================
// Query 端前缀解析
// ============================================================================

/**
 * 统一解析 query 端的前缀/预填充。
 * 覆盖所有 provider，一次调用返回完整处理后的 query。
 *
 * @param query    原始搜索查询
 * @param provider embedder provider 名称
 * @param modelId  模型 ID（可选，用于 jina/qwen3 模型匹配）
 * @returns 处理后的查询字符串
 */
export function resolveQueryPrefix(
  query: string,
  provider: EmbedderProvider,
  modelId?: string,
): string {
  const log = _logger()

  // ── 1. llamacpp（专用 embedding 模型） ──────────────
  if (provider === "llamacpp") {
    if (modelId && _isJinaV5Model(modelId)) {
      if (query.startsWith(JINA_QUERY_PREFIX)) return query
      const result = JINA_QUERY_PREFIX + query
      log.debug(`[Prefix] resolveQueryPrefix(llamacpp, jina): "${result.slice(0, 120)}..."`)
      return result
    }
    return query
  }

  // ── 2. ollama + qwen3-embedding ─────────────────────
  if (provider === "ollama" && modelId) {
    const qwenRegex = /^qwen3-embedding:/
    if (qwenRegex.test(modelId)) {
      if (query.startsWith(QWEN_PREFILL_TEMPLATE)) return query
      const result = QWEN_PREFILL_TEMPLATE + query
      log.debug(`[Prefix] resolveQueryPrefix(ollama, qwen3): "${result.slice(0, 120)}..."`)
      return result
    }
  }

  // ── 3. 其他 provider：无前缀 ────────────────────────
  log.debug(`[Prefix] resolveQueryPrefix(${provider}): no prefix (modelId=${modelId ?? "undefined"})`)
  return query
}

// ============================================================================
// Document 端前缀解析
// ============================================================================

/**
 * 解析索引（document）端的前缀。
 * 从 IEmbedder 实例中提取 provider/modelId 信息，返回对应前缀。
 *
 * @param embedder embedder 实例
 * @returns 前缀字符串，不需要时返回 undefined
 */
export function resolveDocumentPrefix(embedder: IEmbedder): string | undefined {
  const log = _logger()
  const provider = embedder.embedderInfo.name

  // document 端前缀仅对 llamacpp 的 jina 模型有意义
  if (provider !== "llamacpp") {
    return undefined
  }

  // 通过 (as any) 提取 modelId（各 embedder 实现字段名不一致）
  const anyEmbedder = embedder as any
  const modelId: string | undefined =
    anyEmbedder.modelPath // LlamaCppEmbedder
    || anyEmbedder.defaultModelId
    || anyEmbedder.modelId

  if (!modelId) return undefined

  // 直接匹配
  if (_isJinaV5Model(modelId)) {
    log.debug(`[Prefix] resolveDocumentPrefix(${provider}): "Query: " (jina model)`)
    return JINA_QUERY_PREFIX
  }

  // GGUF 文件路径提取文件名后再匹配
  const modelFileName = modelId.split("/").pop()?.split(".")[0] || modelId
  if (_isJinaV5Model(modelFileName)) {
    log.debug(`[Prefix] resolveDocumentPrefix(${provider}): "Query: " (jina model, from path)`)
    return JINA_QUERY_PREFIX
  }

  log.debug(`[Prefix] resolveDocumentPrefix(${provider}): no prefix needed (${modelFileName})`)
  return undefined
}
