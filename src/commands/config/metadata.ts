/**
 * Configuration metadata for CLI commands
 *
 * Centralizes all configuration-related constants and validation rules.
 * This is the single source of truth for configuration key metadata.
 */

import type { CodeIndexConfig } from '../../code-index/interfaces/config'

type ConfigKey = keyof CodeIndexConfig
type ConfigValueType = 'boolean' | 'integer' | 'number' | 'string' | 'enum' | 'union'

export interface ConfigKeyMetadata {
  /** Type of the configuration value */
  type: ConfigValueType
  /** Valid enum values (for enum type) */
  enumValues?: readonly string[]
  /** Union member types (for union type) */
  unionTypes?: readonly string[]
  /** Minimum value (for integer/number types) */
  minValue?: number
  /** Maximum value (for integer/number types) */
  maxValue?: number
  /** Human-readable description */
  description?: string
}

/**
 * Metadata for all configuration keys
 *
 * This object defines:
 * - The type of each configuration value
 * - Valid enum values for enums
 * - Validation constraints (min/max values)
 *
 * IMPORTANT: When adding new configuration keys to CodeIndexConfig,
 * update this metadata as well to maintain consistency.
 */
export const CONFIG_KEY_METADATA: Record<ConfigKey, ConfigKeyMetadata> = {
  // Feature enablement
  isEnabled: { type: 'boolean', description: 'Enable code indexing feature' },

  // Embedder - General
  embedderProvider: {
    type: 'enum',
    enumValues: ['openai', 'ollama', 'openai-compatible', 'jina', 'gemini', 'mistral', 'vercel-ai-gateway', 'openrouter', 'llamacpp'] as const,
    description: 'Embedding provider to use'
  },
  embedderModelId: { type: 'string', description: 'Model identifier for embeddings' },
  embedderModelDimension: { type: 'integer', minValue: 1, description: 'Dimension of embedding vectors' },

  // Embedder - Jina
  embedderJinaApiKey: { type: 'string', description: 'Jina API key' },
  embedderJinaBaseUrl: { type: 'string', description: 'Jina API base URL (defaults to https://api.jina.ai/v1)' },
  embedderJinaBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for Jina embeddings' },

  // Embedder - Ollama
  embedderOllamaBaseUrl: { type: 'string', description: 'Ollama server base URL' },
  embedderOllamaBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for Ollama embeddings' },

  // Embedder - OpenAI
  embedderOpenAiApiKey: { type: 'string', description: 'OpenAI API key' },
  embedderOpenAiBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for OpenAI embeddings' },

  // Embedder - OpenAI Compatible
  embedderOpenAiCompatibleBaseUrl: { type: 'string', description: 'OpenAI-compatible server base URL' },
  embedderOpenAiCompatibleApiKey: { type: 'string', description: 'OpenAI-compatible API key' },
  embedderOpenAiCompatibleBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for OpenAI-compatible embeddings' },

  // Embedder - Gemini
  embedderGeminiApiKey: { type: 'string', description: 'Gemini API key' },
  embedderGeminiBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for Gemini embeddings' },

  // Embedder - Mistral
  embedderMistralApiKey: { type: 'string', description: 'Mistral API key' },
  embedderMistralBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for Mistral embeddings' },

  // Embedder - Vercel AI Gateway
  embedderVercelAiGatewayApiKey: { type: 'string', description: 'Vercel AI Gateway API key' },

  // Embedder - OpenRouter
  embedderOpenRouterApiKey: { type: 'string', description: 'OpenRouter API key' },
  embedderOpenRouterBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for OpenRouter embeddings' },

  // Embedder - LlamaCPP
  embedderGgufPath: { type: 'string', description: 'Path to LlamaCPP GGUF model file for embeddings' },
  embedderLlamaCppGpuLayers: { type: 'integer', minValue: 0, description: 'Number of GPU layers for LlamaCPP (0 for CPU only)' },

  // Vector Store
  qdrantUrl: { type: 'string', description: 'Qdrant server URL' },
  qdrantApiKey: { type: 'string', description: 'Qdrant API key' },
  vectorStoreBackend: {
    type: 'enum',
    enumValues: ['qdrant', 'sqlite'] as const,
    description: 'Vector store backend. "sqlite" is the default (zero-config, embedded in ~/.autodev-cache/); "qdrant" requires a running Qdrant service.'
  },

  // Vector Search
  vectorSearchMinScore: { type: 'number', minValue: 0, maxValue: 1, description: 'Minimum similarity score for search results' },
  vectorSearchMaxResults: { type: 'integer', minValue: 1, description: 'Maximum number of search results to return' },

  // Hybrid Search (Dense + Sparse BM25)
  hybridSearchEnabled: { type: 'boolean', description: 'Enable hybrid search (dense + sparse BM25)' },
  hybridSearchDenseWeight: { type: 'number', minValue: 0, description: 'Weight for dense (semantic) vector scores in hybrid search' },
  hybridSearchSparseWeight: { type: 'number', minValue: 0, description: 'Weight for sparse (BM25 keyword) scores in hybrid search' },

  // Reranker
  rerankerEnabled: { type: 'boolean', description: 'Enable LLM reranking for search results' },
  rerankerProvider: {
    type: 'enum',
    enumValues: ['ollama', 'openai-compatible', 'llamacpp'] as const,
    description: 'Reranker provider to use'
  },
  rerankerOllamaBaseUrl: { type: 'string', description: 'Ollama server base URL for reranking' },
  rerankerOllamaModelId: { type: 'string', description: 'Ollama model ID for reranking' },
  rerankerOpenAiCompatibleBaseUrl: { type: 'string', description: 'OpenAI-compatible server base URL for reranking' },
  rerankerOpenAiCompatibleModelId: { type: 'string', description: 'OpenAI-compatible model ID for reranking' },
  rerankerOpenAiCompatibleApiKey: { type: 'string', description: 'OpenAI-compatible API key for reranking' },
  rerankerGgufPath: { type: 'string', description: 'Path to dedicated reranker GGUF model (provider=llamacpp)' },
  rerankerLlamaCppServer: { type: 'boolean', description: 'Use llama.cpp server for reranking (auto-starts/stop server)' },
  rerankerLlamaCppServerBinPath: { type: 'string', description: 'Path to llama-server binary (used when rerankerLlamaCppServer is true)' },
  rerankerMinScore: { type: 'number', minValue: 0, maxValue: 10, description: 'Minimum score for reranked results (reranker scores are sigmoid(rawLogit) * 10, i.e. 0-10)' },
  rerankerBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for reranking' },
  rerankerConcurrency: { type: 'integer', minValue: 1, description: 'Maximum concurrent reranking requests' },
  rerankerMaxRetries: { type: 'integer', minValue: 0, description: 'Maximum number of retries for reranking' },
  rerankerRetryDelayMs: { type: 'integer', minValue: 0, description: 'Delay between reranking retries (ms)' },

  // Summarizer
  summarizerProvider: {
    type: 'enum',
    enumValues: ['ollama', 'openai-compatible', 'llamacpp'] as const,
    description: 'Summarizer provider to use'
  },
  summarizerOllamaBaseUrl: { type: 'string', description: 'Ollama server base URL for summarization' },
  summarizerOllamaModelId: { type: 'string', description: 'Ollama model ID for summarization' },
  summarizerOpenAiCompatibleBaseUrl: { type: 'string', description: 'OpenAI-compatible server base URL for summarization' },
  summarizerOpenAiCompatibleModelId: { type: 'string', description: 'OpenAI-compatible model ID for summarization' },
  summarizerOpenAiCompatibleApiKey: { type: 'string', description: 'OpenAI-compatible API key for summarization' },
  summarizerLlamaCppModelPath: { type: 'string', description: 'Path to LlamaCPP GGUF model for summarization' },
  summarizerLanguage: {
    type: 'enum',
    enumValues: ['English', 'Chinese'] as const,
    description: 'Language for summaries'
  },
  summarizerTemperature: { type: 'number', minValue: 0, maxValue: 2, description: 'Temperature for summarization' },
  summarizerBatchSize: { type: 'integer', minValue: 1, description: 'Batch size for summarization' },
  summarizerConcurrency: { type: 'integer', minValue: 1, description: 'Maximum concurrent summarization requests' },
  summarizerMaxRetries: { type: 'integer', minValue: 0, description: 'Maximum number of retries for summarization' },
  summarizerRetryDelayMs: { type: 'integer', minValue: 0, description: 'Delay between summarization retries (ms)' },

  // Highlighter (semantic highlight / line-level filtering)
  highlighterEnabled: { type: 'boolean', description: 'Enable semantic line-level highlighting for search results' },
  highlighterProvider: {
    type: 'enum',
    enumValues: ['llamacpp-llm'] as const,
    description: 'Highlight provider: llamacpp-llm (LLM prompt-based)'
  },
  highlighterGgufLlmPath: { type: 'string', description: 'Path to LLM GGUF model for prompt-based highlighting (provider=llamacpp-llm, e.g. 0.6B model)' },
  highlighterTopK: { type: 'integer', minValue: 1, description: 'Number of top-K lines to keep (topk mode)' },
  highlighterMode: {
    type: 'enum',
    enumValues: ['topk', 'threshold'] as const,
    description: 'Highlight selection mode: topk (fixed count) or threshold (score-based)'
  },
  highlighterThreshold: { type: 'number', minValue: 0, maxValue: 1, description: 'Minimum keep probability for threshold mode (0-1)' },
  highlighterConcurrency: { type: 'integer', minValue: 1, description: 'Maximum concurrent highlight requests (llamacpp-llm provider)' },

  // Escalate proxy
  escalateMode: { type: 'enum', enumValues: ['self-report', 'advisor'] as const, description: 'Escalation mode: "self-report" (inject contract, model emits <<<NEEDS_PRO>>> marker) or "advisor" (virtual advisor tool — flash calls it, proxy routes to pro). Default: advisor' },
  escalateApiBase: { type: 'string', description: 'API base URL for the upstream Anthropic-compatible LLM (default: https://api.deepseek.com/anthropic)' },
  escalateApiKey: { type: 'string', description: 'API key for upstream LLM (optional — if not set, client Authorization header is forwarded)' },
  escalateFlashModel: { type: 'string', description: 'Flash (cheap) model ID used for first attempt (default: deepseek-v4-flash)' },
  escalateProModel: { type: 'string', description: 'Pro (strong) model ID used after <<<NEEDS_PRO>>> escalation (default: deepseek-v4-pro)' },
  escalatePort: { type: 'integer', minValue: 1, maxValue: 65535, description: 'Local proxy server listening port (default: 8080)' },
  escalateHost: { type: 'string', description: 'Local proxy server listening host (default: 0.0.0.0)' },
  escalateStickyProTtlMs: { type: 'integer', minValue: 0, description: 'Sticky pro TTL in milliseconds (default: 300000 = 5 min). Set 0 to disable.' },

  escalateThinkingBudget: { type: 'integer', minValue: 0, description: 'Anthropic thinking budget tokens (default: 8000). Used when client does not provide thinking.' },
  escalateMaxTokens: { type: 'integer', minValue: 1, description: 'Default max_tokens for Anthropic Messages API (default: 4096). Used when client does not provide max_tokens.' },
  escalateForceAdvisor: { type: 'boolean', description: 'Forced-escalation switch, works in BOTH self-report and advisor modes. When true (or "true"), deterministically escalates at fixed moments based on message shape (user turn / tool error / every 5 tools / task done). In advisor mode: fakes an advisor tool_call to consult pro. In self-report mode: skips flash and dispatches directly to pro (pre-request rules) or re-answers on pro after flash (task-done). Sticky pro is auto-disabled in self-report mode. Can also be a comma-separated list of rule names to enable only specific rules, e.g. "user-turn,task-done". Default: false.' },
}

/**
 * Get all valid configuration keys
 */
export function getValidConfigKeys(): ConfigKey[] {
  return Object.keys(CONFIG_KEY_METADATA) as ConfigKey[]
}

/**
 * Get metadata for a specific configuration key
 */
export function getConfigKeyMetadata(key: string): ConfigKeyMetadata | undefined {
  return CONFIG_KEY_METADATA[key as ConfigKey]
}

/**
 * Check if a configuration key is valid
 */
export function isValidConfigKey(key: string): key is ConfigKey {
  return key in CONFIG_KEY_METADATA
}
