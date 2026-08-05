/**
 * Dispatcher — request forwarding, escalation, downgrade, streaming peek-and-passthrough.
 *
 * Responsibilities:
 *   1. Send the request to the upstream API (with the appropriate tier
 *      contract injected into the system prompt and the `model` field set
 *      to the target tier ID).
 *   2. For non-stream responses: read the whole body, look for the
 *      `<<<NEEDS_PRO>>>` (flash → pro escalation) or `<<<NEEDS_FLASH>>>`
 *      (pro → flash downgrade) marker, and switch tiers accordingly.
 *   3. For stream responses: read a tiny peek buffer (up to PEEK_MAX_CHARS
 *      of accumulated SSE text_delta content), look for the marker, and:
 *        - on match: cancel the current stream, retry against the other
 *          tier, return its stream
 *        - on no match: passthrough the buffered chunk and pipe the rest
 *          of the original stream to the client.
 *
 * The peek-and-passthrough design keeps the latency overhead of the proxy
 * at ~50ms in the common (no-switch) case while still allowing a clean
 * tier switch when the model self-reports.
 *
 * Path tracking:
 *   - `['flash']` — flash response, no switch
 *   - `['flash', 'pro']` — flash escalated to pro
 *   - `['flash', 'pro', 'flash']` — flash escalated, then pro downgraded
 *   - (the pro-downgrade case is rare but supported)
 *
 * NOTE: This file now uses the Anthropic Messages API format exclusively.
 * All format operations are delegated to `./anthropic-protocol`.
 */

import { randomUUID } from 'node:crypto'
import { fetch, Pool, type Dispatcher } from 'undici'
import {
  ADVISOR_TOOL_NAME,
  injectAdvisorTool,
  injectContract,
  proFinishToolDefinition,
  type AnthropicMessage,
  type AnthropicClientRequestBody,
} from './contract'
import type {
  AnthropicStreamEvent,
  AnthropicContentBlock,
  ContentBlockStartEvent,
} from './anthropic-protocol'
import {
  isMessageStop,
  getStopReason,
  buildAdvisorBeginEvent as buildProtoAdvisorBegin,
  buildAdvisorEndEvent as buildProtoAdvisorEnd,
  buildTierSwitchEvent as buildProtoTierSwitch,
  buildTierSwitchDelta as buildProtoTierSwitchDelta,
  buildProxyErrorEvent as buildProtoProxyError,
  buildMessageStartEvent as buildProtoMessageStart,
  parseNonStreamResponse,
  extractTextFromBlocks,
  extractThinkingFromBlocks,
  extractFirstToolUse,
  buildToolResultMessage,
  buildAssistantToolUseMessage,
  ensureAssistantThinkingBlocks,
  stripAdvisorMarkersFromThinking,
  stripProxySwitchMarkersFromThinking,
  buildUserTextMessage,
  buildAssistantTextMessage,
  ContentBlockIndexRewriter,
  ANTHROPIC_VERSION,
} from './anthropic-protocol'
import { detectEscalationMarker, detectMarkerPrefix, stripNeedsProMarker } from './detector'
import { SseLineBuffer, type SseLine } from './sse-buffer'
import type { DispatchResult, EscalateConfig, EscalationReason } from './types'
import { StickyStore } from './sticky'

/**
 * Default upstream request timeout (5 minutes).
 */
const UPSTREAM_TIMEOUT_MS = 600_000

/**
 * Hard ceiling on how much text we accumulate in the streaming peek loop
 * before forcing a decision. In practice `detectMarkerPrefix` decides
 * within the first 1–2 text chunks, so this is just a safety net.
 */
const PEEK_MAX_CONTENT_CHARS = 1024

/**
 * Extract concatenated assistant text from an Anthropic non-streaming
 * response body. Returns the raw body unchanged if it is not a recognizable
 * Anthropic message response.
 */
function extractChatContent(body: string): string {
  const parsed = parseNonStreamResponse(body)
  if (!parsed) return body
  return extractTextFromBlocks(parsed.content)
}

/**
 * Extract assistant thinking from an Anthropic non-streaming response.
 */
function extractChatThinking(body: string): string {
  const parsed = parseNonStreamResponse(body)
  if (!parsed) return ''
  return parsed.content
    .filter((b): b is AnthropicContentBlock & { thinking: string } => b.type === 'thinking' && typeof b.thinking === 'string')
    .map((b) => b.thinking as string)
    .join('')
}

/**
 * Inject a forced-escalation announcement as a thinking block at the head of
 * the pro response's content array (non-stream direct-pro path). Used by
 * forced self-report to surface the proxy-internal marker — which rule
 * triggered the escalation — to the client's think panel.
 */
function injectForcedAnnounceNonStream(proResponseText: string, announce: string): Buffer {
  const parsed = parseNonStreamResponse(proResponseText)
  if (!parsed) {
    // Unparseable — fall back to the stripped text (announce lost, but don't break the response).
    return Buffer.from(stripNeedsProMarker(proResponseText), 'utf-8')
  }
  const newContent: AnthropicContentBlock[] = [
    { type: 'thinking', thinking: announce },
    ...parsed.content,
  ]
  const newBody = JSON.stringify({ ...parsed, content: newContent })
  return Buffer.from(newBody, 'utf-8')
}

/**
 * Build a flash assistant message from the parsed non-stream response content
 * blocks, for the task-done rule. Thinking blocks are preserved as-is (type
 * 'thinking', with their original signature) so pro sees the same structure
 * flash produced — reasoning in a thinking block, answer in a text block.
 */
function buildFlashAssistantMessage(content: AnthropicContentBlock[]): AnthropicMessage {
  const blocks: AnthropicContentBlock[] = []
  for (const b of content) {
    if (b.type === 'thinking' && b.thinking) {
      blocks.push(b)
    } else if (b.type === 'text' && b.text) {
      blocks.push(b)
    }
  }
  if (blocks.length === 0) {
    return { role: 'assistant', content: '[flash produced no textual content]' }
  }
  return { role: 'assistant', content: blocks }
}

/**
 * Build a flash assistant message from accumulated thinking/text strings
 * (streaming task-done path). Thinking is reconstructed as a proper thinking
 * block (with collected signature) so pro sees the same structure flash
 * produced.
 */
function buildFlashAssistantMessageFromAccumulated(
  thinking: string | undefined,
  thinkingSignature: string | undefined,
  text: string | undefined,
): AnthropicMessage | null {
  if (!thinking && !text) return null
  const blocks: AnthropicContentBlock[] = []
  if (thinking) {
    blocks.push({ type: 'thinking', thinking, ...(thinkingSignature ? { signature: thinkingSignature } : {}) })
  }
  if (text) {
    blocks.push({ type: 'text', text })
  }
  return { role: 'assistant', content: blocks }
}

/** Internal — never throw across the dispatcher boundary; convert to a structured error result. */
export class DispatcherError extends Error {
  constructor(message: string, public readonly status: number = 502) {
    super(message)
    this.name = 'DispatcherError'
  }
}

export interface DispatcherOptions {
  config: EscalateConfig
  logger?: { debug?: (msg: string) => void; info?: (msg: string) => void; warn?: (msg: string) => void }
  /** Override the underlying fetch (used in tests). */
  fetchImpl?: typeof fetch
  /** Override the undici Pool (used in tests). */
  dispatcher?: Dispatcher
}

/**
 * Build the upstream request headers from the client's headers and our config.
 *
 * Anthropic Messages API headers:
 *   - `x-api-key` (instead of `Authorization: Bearer`)
 *   - `anthropic-version: 2023-06-01`
 *
 * Authorization priority:
 *   1. If `config.apiKey` is set, use it as `x-api-key`.
 *   2. Otherwise forward the client's `x-api-key` header verbatim.
 *   3. If neither is set, send no `x-api-key` header.
 *
 * Hop-by-hop headers are dropped.
 */
function buildUpstreamHeaders(clientHeaders: Record<string, string | string[] | undefined>, config: EscalateConfig): Record<string, string> {
  const out: Record<string, string> = {}
  const DROP = new Set([
    'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailers', 'transfer-encoding', 'upgrade', 'content-length'
  ])
  for (const [k, v] of Object.entries(clientHeaders)) {
    if (v === undefined) continue
    const lk = k.toLowerCase()
    if (DROP.has(lk)) continue
    // Skip both old-style Authorization and client x-api-key when we have a configured key
    if ((lk === 'authorization' || lk === 'x-api-key') && config.apiKey) continue
    out[lk] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  if (config.apiKey) {
    out['x-api-key'] = config.apiKey
  }
  out['anthropic-version'] = ANTHROPIC_VERSION
  if (!out['content-type']) {
    out['content-type'] = 'application/json'
  }
  if (!out['accept']) {
    out['accept'] = 'application/json'
  }
  return out
}

/** Build upstream response headers — same drop rules + inject our annotation headers. */
function buildResponseHeaders(upstreamHeaders: Headers | Record<string, string | string[] | undefined>, extras: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const DROP = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailers', 'transfer-encoding', 'upgrade'
  ])
  const iter = upstreamHeaders instanceof Headers
    ? Array.from(upstreamHeaders.entries())
    : Object.entries(upstreamHeaders)
  for (const [k, v] of iter) {
    if (v === undefined) continue
    const lk = k.toLowerCase()
    if (DROP.has(lk)) continue
    if (lk === 'content-length') continue
    out[lk] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  for (const [k, v] of Object.entries(extras)) {
    out[k.toLowerCase()] = v
  }
  return out
}

/** Convert undici Headers-like to a plain Record. */
function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of headers.entries()) {
    out[k] = v
  }
  return out
}

/**
 * Extract messages from a parsed body, returning null on missing/invalid data.
 */
function extractMessages(rawBody: unknown): AnthropicMessage[] | null {
  if (!rawBody || typeof rawBody !== 'object') return null
  const body = rawBody as Record<string, unknown>
  const msgs = body['messages']
  if (!Array.isArray(msgs)) return null
  return msgs as AnthropicMessage[]
}

// ---------------------------------------------------------------------------
// Advisor tool call helpers (Anthropic format)
// ---------------------------------------------------------------------------

/**
 * Shape of an advisor tool call extracted from content blocks.
 */
interface NormalizedToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

/**
 * Extract the `question` string from a normalized tool call's input.
 */
function extractAdvisorQuestion(toolCall: NormalizedToolCall): string | undefined {
  if (typeof toolCall.input === 'object' && toolCall.input !== null) {
    const q = (toolCall.input as Record<string, unknown>)['question']
    if (typeof q === 'string' && q.length > 0) return q
  }
  return undefined
}

/**
 * Find the first `advisor` tool_use content block in an assistant message.
 * Returns null if no advisor call is present.
 */
export function extractAdvisorToolCall(
  message: AnthropicMessage | undefined | null
): NormalizedToolCall | null {
  if (!message || message.role !== 'assistant') return null
  if (!Array.isArray(message.content)) return null
  const block = message.content.find(
    (b): b is AnthropicContentBlock & { id: string; name: string } =>
      b.type === 'tool_use' && b.name === ADVISOR_TOOL_NAME && typeof b.id === 'string'
  )
  if (!block) return null
  return {
    id: block.id,
    name: block.name,
    input: (block.input as Record<string, unknown>) ?? {},
  }
}

/**
 * Extract ALL `advisor` tool_use content blocks from an assistant message.
 * Returns an empty array if none found.
 */
export function extractAllAdvisorToolCalls(
  message: AnthropicMessage | undefined | null
): NormalizedToolCall[] {
  if (!message || message.role !== 'assistant') return []
  if (!Array.isArray(message.content)) return []
  return message.content
    .filter((b): b is AnthropicContentBlock & { id: string; name: string } => {
      if (b.type !== 'tool_use') return false
      if (b.name !== ADVISOR_TOOL_NAME) return false
      return typeof b.id === 'string'
    })
    .map((b) => ({
      id: b.id,
      name: b.name,
      input: (b.input as Record<string, unknown>) ?? {},
    }))
}

// ---------------------------------------------------------------------------
// Forced-advisor trigger detection (stateless, based on messages shape)
// ---------------------------------------------------------------------------

/**
 * Preset questions for forced-advisor triggers. Hardcoded per spec — the
 * whole point of forced mode is a deterministic question, not one the model
 * composes. See docs/plans/260630-force-advisor.md.
 */
const FORCE_ADVISOR_USER_TURN_QUESTION = '用户指令的核心需求？是否有歧义？'
const FORCE_ADVISOR_TOOL_ERROR_QUESTION = '工具报错的原因？修复建议？'
const FORCE_ADVISOR_TOOL_COUNT_QUESTION = '当前方向是否正确？是否有错漏？下一步建议？'
const FORCE_ADVISOR_TASK_DONE_QUESTION = '任务完成了吗？'
const FORCE_ADVISOR_TOOL_COUNT_INTERVAL = 5

/** Valid forced-advisor rule names (comma-separated config string values). */
export const FORCE_ADVISOR_RULE_NAMES = ['user-turn', 'tool-error', 'tool-count', 'task-done'] as const
export type ForcedAdvisorRuleName = (typeof FORCE_ADVISOR_RULE_NAMES)[number]


/**
 * Build the user message that consults pro as a forced advisor, with a context
 * string tailored to the trigger type. Each trigger has different timing:
 *
 *   user-turn   — flash is about to start answering a fresh user message
 *   tool-error  — a tool just errored, flash needs recovery guidance
 *   tool-count  — flash is mid-tool-loop, evaluate direction
 *   task-done   — flash already answered (post-response), verify completion
 */
function buildForcedAdvisorPromptByType(
  type: ForcedAdvisorTrigger['type'],
  question: string
): AnthropicMessage {
  const context = {
    'user-turn':
      'You are pro model in advisor mode, the flash model is about to answer the user. ' +
      'Based on the conversation above, give flash concise actionable guidance.',
    'tool-error':
      'A tool just returned an error. You are pro model in advisor mode. ' +
      'Help flash understand the root cause and how to recover.',
    'tool-count':
      'Flash has been working through tool calls. You are pro model in advisor mode. ' +
      'Evaluate whether the current approach is on track and what to do next.',
    'task-done':
      'Flash has just answered the user. You are pro model in advisor mode. ' +
      'Verify whether the task is fully complete or if something is missing.',
  }[type]
  return { role: 'user', content: `[Forced advisor — ${context} Task: ${question}]` }
}

/**
 * Build the user message for forced self-report takeover. Same trigger types
 * as advisor, but the role is "takeover agent" — pro must act directly with
 * tools to complete the task, not stop after advising.
 *
 *   user-turn   — take over from the start, make your own plan
 *   tool-error  — a tool errored, diagnose and fix it yourself
 *   tool-count  — mid-task check, correct course or conclude if already done
 *   task-done   — flash gave a final answer, verify and either confirm or continue
 */
function buildForcedSelfReportPromptByType(
  type: ForcedAdvisorTrigger['type'],
  question: string,
): AnthropicMessage {
  const context = {
    'user-turn':
      'You are taking over this task from the start. Do not assume any prior approach is correct — make your own judgment about the user\'s intent.',
    'tool-error':
      'You are taking over after a tool error. Re-evaluate the situation independently — do not assume the previous approach was correct. Decide for yourself whether to fix the error, try a different approach, or conclude the task.',
    'tool-count':
      'You are taking over mid-task. Re-evaluate whether the current direction is on track. Correct course if needed, or conclude the task if it is already complete.',
    'task-done':
      'The flash model has given the answer above. Judge whether the task is truly complete based on the conversation context — do NOT repeat steps already done in the context to verify. If complete, confirm concisely. If something is missing or wrong, fix it.',
  }[type]
  return { role: 'user', content: `[Forced takeover — ${context} Task: ${question}. IMPORTANT: do NOT stop after merely answering the question — go on and execute the actual work with tool calls. Only give a final answer without tools when the task is genuinely complete. You have only ONE turn of control — after this turn the task is handed back to flash model. Before calling tools, briefly state your full plan so flash model can continue if needed.]` }
}

/**
 * Prefix of the user message the proxy sends to pro when FLASH voluntarily
 * calls the advisor tool (the non-forced path).
 */
const ADVISOR_CONSULT_PROMPT_PREFIX =
  'Advisor consultation — analyze and answer, do not repeat this prefix'

/** Build the user message that consults pro for a voluntary (flash-initiated) advisor call. */
function buildAdvisorConsultPrompt(question: string): AnthropicMessage {
  return { role: 'user', content: `[${ADVISOR_CONSULT_PROMPT_PREFIX}] ${question}` }
}

export type ForcedAdvisorTrigger =
  | { type: 'user-turn'; question: string }
  | { type: 'tool-error'; question: string }
  | { type: 'tool-count'; question: string }
  | { type: 'task-done'; question: string }

/**
 * Count real (non-advisor) tool-use *rounds* across all messages. A single
 * assistant message that issues multiple `tool_use` blocks in one turn counts
 * as ONE round — batched calls must not accelerate the cadence, otherwise a
 * single productive turn (e.g. 5 parallel reads) would immediately trigger an
 * advisor check-in the very next request. Advisor tool_use blocks (forced or
 * voluntary) are excluded so they don't pollute the "every N real tools"
 * cadence.
 */
export function countRealToolUses(messages: AnthropicMessage[]): number {
  let n = 0
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    if (m.content.some((b) => b.type === 'tool_use' && b.name !== ADVISOR_TOOL_NAME)) n++
  }
  return n
}

/**
 * Heuristic: does this `tool_result` block represent an error? Anthropic
 * defines an `is_error` flag, but most clients only put error text in the
 * content. Conservative pattern match on the content string. Tunable.
 *
 * Three layers:
 *   1. Anthropic native `is_error` flag.
 *   2. Plain-text error prefixes (`Error:`, `Err:`) or `<error>` tags.
 *   3. JSON-wrapped tool results whose payload carries an `error` field —
 *      common for MCP / search tools (e.g. `{"total_count":0,"error":"..."}`)
 *      that don't set `is_error`, especially after OpenAI→Anthropic conversion
 *      (newapi etc.) where the OpenAI tool protocol has no error flag at all.
 */
export function isToolResultError(block: AnthropicContentBlock): boolean {
  if (block.is_error === true) return true
  const c = block.content
  if (typeof c === 'string') {
    if (/^\s*(error|err):\s/i.test(c)) return true
    if (c.includes('<error>')) return true
    // JSON-wrapped payload with an error field. Only attempt parse when the
    // content looks like a JSON object to avoid overhead on plain text, and
    // require `error` to be a non-empty string (so `{error_count:0}` or
    // `{error:null}` don't false-positive).
    const trimmed = c.trimStart()
    if (trimmed.charCodeAt(0) === 123 /* '{' */) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed['error'] === 'string' && parsed['error'].length > 0) return true
          if (parsed['isError'] === true) return true
        }
      } catch { /* not valid JSON — ignore */ }
    }
  }
  return false
}

/**
 * Detect whether the proxy should force an advisor consultation BEFORE
 * entering the flash loop. Purely a function of the messages shape —
 * stateless (see docs/plans/260630-force-advisor.md decision 2 for why the
 * trailing-message shape is sufficient for de-duplication).
 *
 * Priority: tool-error > tool-count; user-turn is mutually exclusive with the
 * tool-* rules (they key off different trailing shapes). At most one trigger.
 *
 * Tool-loop detection requires the trailing user message to be composed
 * ENTIRELY of tool_result blocks. A mixed message (tool_result + text) means
 * the user appended a new instruction alongside the tool results → treat it
 * as a fresh user turn (rule 1), not a tool-loop step.
 */
export function detectForcedAdvisor(messages: AnthropicMessage[]): ForcedAdvisorTrigger | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return null

  const blocks = Array.isArray(last.content) ? last.content : []
  const toolResults = blocks.filter((b) => b.type === 'tool_result')

  // Only a trailing user message made up entirely of tool_result blocks is a
  // tool-loop step. A mixed tool_result + text message is a fresh user turn
  // (the user appended a new instruction alongside the tool results).
  const isPureToolResults = blocks.length > 0 && toolResults.length === blocks.length
  if (!isPureToolResults) {
    return { type: 'user-turn', question: FORCE_ADVISOR_USER_TURN_QUESTION }
  }

  // Trailing user message carries tool_result(s) → we're inside a tool loop.
  // Rule 3 (error) takes priority over rule 2 (count).
  if (toolResults.some((b) => isToolResultError(b))) {
    return { type: 'tool-error', question: FORCE_ADVISOR_TOOL_ERROR_QUESTION }
  }

  const n = countRealToolUses(messages)
  if (n > 0 && n % FORCE_ADVISOR_TOOL_COUNT_INTERVAL === 0) {
    return { type: 'tool-count', question: FORCE_ADVISOR_TOOL_COUNT_QUESTION }
  }
  return null
}

const FORCE_ADVISOR_RULE_SET = new Set<ForcedAdvisorRuleName>(FORCE_ADVISOR_RULE_NAMES)

/**
 * Resolve the raw `forceAdvisor` config value to an enabled rules set.
 *
 * - `true` → `'all'` (every rule is enabled)
 * - `false` → `false` (forced advisor disabled)
 * - comma-separated string like `"user-turn,tool-error"` → a `Set` of those rules
 *
 * Invalid rule names in the string are silently ignored.
 */
export function resolveForceAdvisorRules(forceAdvisor: boolean | string): 'all' | Set<ForcedAdvisorRuleName> | false {
  if (forceAdvisor === false || forceAdvisor === 'false') return false
  if (forceAdvisor === true || forceAdvisor === 'true') return 'all'
  if (typeof forceAdvisor === 'string') {
    const names = forceAdvisor.split(',').map((s) => s.trim()).filter(Boolean)
    const result = new Set<ForcedAdvisorRuleName>()
    for (const name of names) {
      if (FORCE_ADVISOR_RULE_SET.has(name as ForcedAdvisorRuleName)) {
        result.add(name as ForcedAdvisorRuleName)
      }
    }
    return result.size > 0 ? result : false
  }
  return false
}

/** Check whether a detected trigger is allowed by the current enabled-rules config. */
export function isTriggerEnabled(
  trigger: ForcedAdvisorTrigger,
  enabledRules: 'all' | Set<ForcedAdvisorRuleName>
): boolean {
  if (enabledRules === 'all') return true
  return enabledRules.has(trigger.type)
}

// ---------------------------------------------------------------------------
// Event-type helpers
// ---------------------------------------------------------------------------

/** Check if an SSE line is a content_block_start for text. */
function isTextBlockStart(line: SseLine): boolean {
  const ev = line.anthropicEvent
  return ev?.type === 'content_block_start' && ev.content_block.type === 'text'
}

/** Check if an SSE line is a content_block_start for thinking. */
function isThinkingBlockStart(line: SseLine): boolean {
  const ev = line.anthropicEvent
  return ev?.type === 'content_block_start' && ev.content_block.type === 'thinking'
}

/** Check if an SSE line is a text_delta. */
function isTextDelta(line: SseLine): string | undefined {
  const ev = line.anthropicEvent
  if (ev?.type !== 'content_block_delta') return undefined
  if (ev.delta.type !== 'text_delta') return undefined
  return ev.delta.text
}

/** Check if an SSE line is a thinking_delta. */
function isThinkingDelta(line: SseLine): string | undefined {
  const ev = line.anthropicEvent
  if (ev?.type !== 'content_block_delta') return undefined
  if (ev.delta.type !== 'thinking_delta') return undefined
  return ev.delta.thinking
}

/** Check if an SSE line is a content_block_stop. */
function isContentBlockStop(line: SseLine): boolean {
  return line.anthropicEvent?.type === 'content_block_stop'
}

/** Check if an SSE line is a message_delta (carries stop_reason). */
function isMessageDeltaEvent(line: SseLine): boolean {
  return line.anthropicEvent?.type === 'message_delta'
}

// ---------------------------------------------------------------------------
// Annotation helpers
// ---------------------------------------------------------------------------

/** Normalize `apiBase` to remove trailing slash. */
function normalizeBase(apiBase: string): string {
  return apiBase.replace(/\/+$/, '')
}

/**
 * Build the annotation headers we attach to the upstream response so
 * clients (and their UIs) can see what the proxy actually did.
 */
function annotationHeaders(opts: {
  finalModel: 'flash' | 'pro'
  switchedFrom?: 'flash' | 'pro'
  path: Array<'flash' | 'pro'>
  reason?: string
}): Record<string, string> {
  const switchedFrom = opts.switchedFrom ?? opts.finalModel
  const out: Record<string, string> = {
    'X-Escalated-To': opts.finalModel,
    'X-Escalated-From': switchedFrom,
    'X-Escalation-Path': opts.path.join('->'),
  }
  if (opts.reason) {
    out['X-Escalation-Reason'] = sanitizeHeaderValue(opts.reason)
  }
  return out
}

/**
 * Sanitize a value for use in an HTTP header — URL-encode any character
 * outside the printable ASCII range (0x20–0x7E).
 */
function sanitizeHeaderValue(raw: string): string {
  if (!raw) return raw
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  let out = ''
  for (let i = 0; i < collapsed.length; i++) {
    const cp = collapsed.charCodeAt(i)
    if (cp >= 0x20 && cp <= 0x7e) {
      out += collapsed[i]
    } else {
      out += encodeURIComponent(collapsed[i])
    }
  }
  return out
}

/** Concatenate two Uint8Arrays (null-safe). */
function concatBytes(a: Uint8Array | null, b: Uint8Array): Uint8Array {
  if (a === null) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** Check if an event: line at index `li` is orphaned (no following data: line). */
function isOrphanedContentBlockEvent(lines: SseLine[], li: number): boolean {
  const line = lines[li]
  if (!line.isEvent) return false
  if (line.eventType !== 'content_block_start' &&
      line.eventType !== 'content_block_delta' &&
      line.eventType !== 'content_block_stop') return false
  const nextLine = li + 1 < lines.length ? lines[li + 1] : null
  return !nextLine || !nextLine.isData
}

/**
 * Check if an event: line at index `li` begins a content_block event whose
 * data: line belongs to a tool_use block (e.g. pro's dummy `finish` tool_call).
 * The event: line must be swallowed together with its data: line, otherwise
 * the client receives a bare `event:` line with no following `data:` line
 * (the data: line is swallowed later by the toolUseIndices branch). We peek
 * the next line's parsed anthropicEvent to decide at the event: line already.
 */
function isToolUseContentBlockEvent(lines: SseLine[], li: number, toolUseIndices: Set<number>): boolean {
  const line = lines[li]
  if (!line.isEvent) return false
  if (line.eventType !== 'content_block_start' &&
      line.eventType !== 'content_block_delta' &&
      line.eventType !== 'content_block_stop') return false
  const nextLine = li + 1 < lines.length ? lines[li + 1] : null
  if (!nextLine || !nextLine.isData || !nextLine.anthropicEvent) return false
  const ev = nextLine.anthropicEvent
  // content_block_start opening a tool_use block
  if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') return true
  // delta/stop for a block index already known to be tool_use
  if ((ev.type === 'content_block_delta' || ev.type === 'content_block_stop') && toolUseIndices.has(ev.index)) return true
  return false
}

/**
 * Drain a reader into a WritableStreamDefaultController until the reader is
 * done. Used after a tier switch to forward the final tier's response with
 * no further marker inspection.
 *
 * In passthrough mode, we still go through SseLineBuffer for each chunk
 * so that content_block indices can be rewritten via ContentBlockIndexRewriter
 * (needed when synthetic events have been injected between sub-streams).
 */
async function pumpReaderToController(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: ReadableStreamDefaultController<Uint8Array>,
  rewriter?: ContentBlockIndexRewriter
): Promise<void> {
  if (!rewriter) {
    // Fast path: no index rewriting needed.
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      if (value) controller.enqueue(value)
    }
  }

  // Slow path: rewrite content_block indices.
  rewriter.beginSubStream()
  const sseBuf = new SseLineBuffer()
  while (true) {
    const { value, done } = await reader.read()
    if (done) return
    if (!value || value.length === 0) continue
    const { lines } = sseBuf.feed(value)
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]
      // Drop orphaned content_block event: lines (no following data:).
      if (isOrphanedContentBlockEvent(lines, li)) continue
      if (line.anthropicEvent) {
        const event = line.anthropicEvent
        if (event.type === 'content_block_start' || event.type === 'content_block_delta' || event.type === 'content_block_stop') {
          controller.enqueue(rewriteIndexInLine(line, rewriter))
          continue
        }
      }
      controller.enqueue(line.bytes)
    }
  }
}

/**
 * Rewrite the index in a content_block event line using the rewriter.
 */
function rewriteIndexInLine(line: SseLine, rewriter: ContentBlockIndexRewriter, forceIndex?: number): Uint8Array {
  // The line bytes are the raw text. We need to rewrite the `index` field
  // in the data payload. For Anthropic SSE, the data is on the `data:` line.
  // The previous lines (event:) and subsequent blank lines are not modified.
  // We reconstruct the entire event bytes.
  if (!line.isData || !line.anthropicEvent) {
    return line.bytes
  }
  const event = line.anthropicEvent
  if (event.type !== 'content_block_start' && event.type !== 'content_block_delta' && event.type !== 'content_block_stop') {
    return line.bytes
  }
  // When forceIndex is set (thinking-block fusion), pin the index instead of
  // going through the rewriter's per-sub-stream mapping.
  const newIndex = forceIndex !== undefined
    ? forceIndex
    : rewriter.rewriteBlockIndex(event.index, event.type === 'content_block_start')
  const newPayload = JSON.stringify({ ...event, index: newIndex })
  return Buffer.from(`data: ${newPayload}\n`, 'utf-8')
}

/**
 * Build a synthetic thinking content block from accumulated text. Used in
 * advisor mode to rewrite flash's pre-advisor text (transition words like
 * "好的，我来测试一下") into a thinking block, so it shows up in the client's
 * thinking panel rather than as final answer text.
 *
 * The block uses a single index for start/delta/stop (one index per block).
 */
function buildThinkingBlockBytes(thinkingText: string, rewriter: ContentBlockIndexRewriter): Uint8Array {
  const idx = rewriter.allocate()
  const start = `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } })}\n\n`
  const delta = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: thinkingText } })}\n\n`
  const stop = `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`
  return Buffer.from(start + delta + stop, 'utf-8')
}

/**
 * Flush remaining lines from `lines[startIdx]` onward into the controller,
 * with optional index rewriting.
 */
function flushRemainingLines(
  controller: ReadableStreamDefaultController<Uint8Array>,
  lines: SseLine[],
  startIdx: number,
  rewriter?: ContentBlockIndexRewriter
): void {
  for (let i = startIdx; i < lines.length; i++) {
    try {
      if (rewriter && lines[i].anthropicEvent) {
        controller.enqueue(rewriteIndexInLine(lines[i], rewriter))
      } else {
        controller.enqueue(lines[i].bytes)
      }
    } catch { /* noop */ }
  }
}

// ===========================================================================
// EscalateDispatcher class
// ===========================================================================

export class EscalateDispatcher {
  private readonly config: EscalateConfig
  private readonly logger: NonNullable<DispatcherOptions['logger']>
  private readonly fetchImpl: typeof fetch
  private readonly pool: Dispatcher | undefined
  /** Sticky pro session store (null when disabled). */
  private readonly stickyStore: StickyStore | null

  constructor(opts: DispatcherOptions) {
    this.config = opts.config
    this.logger = opts.logger ?? {}
    this.fetchImpl = opts.fetchImpl ?? (fetch as unknown as typeof fetch)
    this.pool = opts.dispatcher
    // Sticky pro is disabled when forced-advisor is active in self-report mode:
    // forced is deterministic (re-evaluated every request by message shape),
    // sticky is probabilistic (memorizes past escalations). Mixing them would
    // let a forced escalation "stick" and bypass flash on later requests that
    // should not escalate, breaking the per-request rule semantics.
    const forcedActive = this.config.mode === 'self-report'
      && resolveForceAdvisorRules(this.config.forceAdvisor) !== false
    this.stickyStore = this.config.stickyProTtlMs > 0 && !forcedActive
      ? new StickyStore({ ttlMs: this.config.stickyProTtlMs })
      : null
    if (this.stickyStore) {
      this.stickyStore.startCleanup()
    }
  }

  // ----------------------------------------------------------------------
  // Body builders (Anthropic Messages API format)
  // ----------------------------------------------------------------------

  /**
   * Build a flash request body — inject the flash-side contract, force model.
   */
  private buildFlashBody(rawBody: unknown): Record<string, unknown> {
    const body = (rawBody ?? {}) as Record<string, unknown>
    return injectContract(body, this.config.flashModel, this.config.proModel)
  }

  /**
   * Build a pro request body — inject the pro-side contract, force model.
   */
  private buildProBody(rawBody: unknown): Record<string, unknown> {
    const body = (rawBody ?? {}) as Record<string, unknown>
    return injectContract(body, this.config.proModel, this.config.proModel)
  }

  /**
   * Build a pro body for forced self-report: inject pro contract, force model,
   * KEEP client tools (unlike advisor's buildProAdvisorBody which strips them),
   * and append framing messages so pro acts as an independent "takeover" agent
   * rather than a passive continuation of flash's work.
   *
   * The framing messages are built by `buildForcedAdvisorPromptByType` (reused
   * from advisor mode) — for pre-request triggers it's just the framing user
   * message; for task-done it's [flash's assistant message, task-done framing].
   */
  private buildForcedProBody(
    rawBody: unknown,
    prependMessages: AnthropicMessage[],
  ): Record<string, unknown> {
    const base = (rawBody ?? {}) as Record<string, unknown>
    const originalMessages = Array.isArray(base['messages']) ? base['messages'] as AnthropicMessage[] : []
    const bodyWithMessages: Record<string, unknown> = {
      ...base,
      messages: [...originalMessages, ...prependMessages],
    }
    return injectContract(bodyWithMessages, this.config.proModel, this.config.proModel)
  }

  /**
   * Build a body targeted at a specific tier (used by downgrade retry to flash).
   */
  private buildFlashRetryBody(rawBody: unknown): Record<string, unknown> {
    return this.buildFlashBody(rawBody)
  }

  // ----------------------------------------------------------------------
  // Advisor mode body builders (Anthropic format)
  // ----------------------------------------------------------------------

  /**
   * Build a flash body for advisor mode: append the `advisor` tool definition.
   * Note: intentionally does NOT call `injectContract()` — advisor mode uses
   * the `advisor` tool exclusively, not the self-report markers.
   */
  private buildFlashAdvisorBody(
    rawBody: unknown,
    messages?: AnthropicMessage[]
  ): Record<string, unknown> {
    const base = (rawBody ?? {}) as Record<string, unknown>
    const bodyWithMessages: Record<string, unknown> = messages
      ? { ...base, messages }
      : base
    const withModel: Record<string, unknown> = { ...bodyWithMessages, model: this.config.flashModel }
    return injectAdvisorTool(withModel)
  }

  /**
   * Build a pro body for advisor mode: target the pro model, strip all client
   * tools, and inject ONE no-op `finish` tool. Pro is a passive advisor — it
   * must NOT have access to the `advisor` tool or any client tools. The dummy
   * `finish` tool exists only so agentic models have a tool to call instead
   * of spinning in their reasoning; see `proFinishToolDefinition`.
   */
  private buildProAdvisorBody(
    rawBody: unknown,
    messages: AnthropicMessage[]
  ): Record<string, unknown> {
    const base = (rawBody ?? {}) as Record<string, unknown>
    const {
      tools: _tools,
      tool_choice: _tc,
      ...rest
    } = {
      ...base,
      messages,
      model: this.config.proModel,
    } as Record<string, unknown> & { tools?: unknown; tool_choice?: unknown }
    void _tools
    void _tc
    // Ensure max_tokens is set (Anthropic required field)
    if (typeof rest['max_tokens'] !== 'number') {
      rest['max_tokens'] = this.config.maxTokens
    }
    // Give pro ONE no-op `finish` tool. Pro must NOT receive client tools or
    // the advisor tool, but agentic models spin in their reasoning ("let me
    // search the code...") when they have no tools at all. A single dummy
    // tool they can call to signal "done" satisfies that impulse. Any
    // `finish` tool_call is IGNORED — pro's advice is taken from its
    // text/thinking content (extractTextFromBlocks skips tool_use blocks).
    rest['tools'] = [proFinishToolDefinition]
    return rest
  }

  // ----------------------------------------------------------------------
  // Upstream call
  // ----------------------------------------------------------------------

  /**
   * Make a single upstream call using Anthropic Messages API.
   * The URL is `${apiBase}/v1/messages`.
   */
  private async callUpstream(
    body: Record<string, unknown>,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<Response> {
    const url = `${normalizeBase(this.config.apiBase)}/v1/messages`
    const headers = buildUpstreamHeaders(clientHeaders, this.config)

    // Combine the internal timeout with the client-disconnect signal.
    const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    const effectiveSignal = clientSignal
      ? AbortSignal.any([timeoutSignal, clientSignal])
      : timeoutSignal

    // Ensure required max_tokens field is present
    const safeBody = { ...body }
    // Normalize history so reasoning models (e.g. DeepSeek) accept it: every
    // assistant message must carry a thinking block in thinking mode. Clients
    // frequently drop the thinking block when replaying prior tool turns.
    if (Array.isArray(safeBody['messages'])) {
      const msgs = safeBody['messages'] as AnthropicMessage[]
      // First ensure every assistant message carries a thinking block
      // (DeepSeek rejects history lacking reasoning_content).
      const normalized = ensureAssistantThinkingBlocks(msgs)
      // Then strip the proxy-internal markers THIS mode injects, so the model
      // never sees them echoed back in replayed history and starts mimicking
      // them. The two modes produce disjoint markers, so each strips only its
      // own — self-report emits `--- [proxy: ...] ---` tier-switch /
      // `[proxy error: ...]` lines; advisor emits `<proxy-advisor-consult>`
      // tags. Stripping the wrong set would be a no-op but semantically wrong.
      safeBody['messages'] = this.config.mode === 'advisor'
        ? stripAdvisorMarkersFromThinking(normalized)
        : stripProxySwitchMarkersFromThinking(normalized)
    }
    if (typeof safeBody['max_tokens'] !== 'number') {
      safeBody['max_tokens'] = this.config.maxTokens
    }
    // Ensure thinking field for models that need explicit enablement
    if (safeBody['thinking'] === undefined) {
      safeBody['thinking'] = { type: 'enabled', budget_tokens: this.config.thinkingBudget }
    }

    const init: Record<string, unknown> = {
      method: 'POST',
      headers,
      body: JSON.stringify(safeBody),
      signal: effectiveSignal,
    }
    if (this.pool) {
      init['dispatcher'] = this.pool
    }
    return (await this.fetchImpl(url, init as never)) as unknown as Response
  }

  // ----------------------------------------------------------------------
  // Advisor history helpers — rewrite orphaned advisor tool_use calls
  // ----------------------------------------------------------------------

  /**
   * Walk the inbound `messages` and rewrite any assistant message whose
   * content blocks include an `advisor` tool_use with no matching tool_result
   * message after it.
   *
   * The orphaned advisor tool_use is replaced with a `user` message that
   * surfaces the question and asks the model to answer directly.
   */
  private rewriteOrphanedAdvisorCalls(
    messages: AnthropicMessage[]
  ): AnthropicMessage[] {
    const result: AnthropicMessage[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]

      // Quick path: not an assistant message with content blocks.
      if (m.role !== 'assistant' || !Array.isArray(m.content)) {
        result.push(m)
        continue
      }

      // Look forward for any matching tool_result.
      const laterToolResultIds = new Set<string>()
      for (let j = i + 1; j < messages.length; j++) {
        const lm = messages[j]
        if (lm.role === 'user' && Array.isArray(lm.content)) {
          for (const block of lm.content) {
            if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              laterToolResultIds.add(block.tool_use_id)
            }
          }
        }
      }

      const advisorBlocks = m.content.filter(
        (b) => b.type === 'tool_use' && b.name === ADVISOR_TOOL_NAME
      )
      const nonAdvisorBlocks = m.content.filter(
        (b) => !(b.type === 'tool_use' && b.name === ADVISOR_TOOL_NAME)
      )

      const orphanedAdvisorBlocks = advisorBlocks.filter(
        (b) => typeof b.id !== 'string' || !laterToolResultIds.has(b.id)
      )

      if (orphanedAdvisorBlocks.length === 0) {
        result.push(m)
        continue
      }

      // Build the user prompt that surfaces each orphaned advisor question.
      const questions = orphanedAdvisorBlocks.map((b) => {
        if (b.input && typeof b.input === 'object') {
          const q = (b.input as Record<string, unknown>)['question']
          if (typeof q === 'string' && q.length > 0) return q
        }
        return b.name
      })
      const plural = questions.length > 1 ? 's' : ''
      const list = questions.map((q) => `- ${q}`).join('\n')
      const userPrompt =
        `[Earlier you attempted to call the advisor tool with the following question${plural}]:\n${list}\n\n` +
        `Please proceed with your best answer based on your own analysis.`

      result.push({ role: 'user', content: userPrompt })

      // If the assistant message had non-advisor content blocks, preserve them.
      if (nonAdvisorBlocks.length > 0) {
        result.push({
          role: 'assistant',
          content: nonAdvisorBlocks,
        })
      }
    }
    return result
  }

  // ----------------------------------------------------------------------
  // Main dispatch entry
  // ----------------------------------------------------------------------

  /**
   * Dispatch a chat-completion request, applying flash ↔ pro switching
   * (escalation + downgrade) as needed.
   */
  async dispatch(
    rawBody: unknown,
    isStream: boolean,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<DispatchResult> {
    if (this.config.mode === 'advisor') {
      if (isStream) {
        return this.dispatchAdvisorStream(rawBody, clientHeaders, clientSignal)
      }
      return this.dispatchAdvisorNonStream(rawBody, clientHeaders, clientSignal)
    }

    // Forced self-report: deterministically escalate to pro based on message
    // shape (user-turn / tool-error / tool-count). Evaluated BEFORE sticky
    // lookup — forced is deterministic (per-request rules), sticky is
    // probabilistic (memorized). When forced is active in self-report mode,
    // stickyStore is null (see constructor), so this is the only early-exit.
    const forcedRules = resolveForceAdvisorRules(this.config.forceAdvisor)
    if (forcedRules && this.config.mode === 'self-report') {
      const msgs = extractMessages(rawBody)
      const trigger = msgs ? detectForcedAdvisor(msgs) : null
      if (trigger && isTriggerEnabled(trigger, forcedRules)) {
        const announce = `--- [proxy: forced escalate by rule "${trigger.type}" — flash skipped, direct pro] ---`
        this.logger.info?.(`[escalate] forced self-report (${trigger.type}) — skipping flash, direct pro`)
        return this.dispatchDirectPro(rawBody, isStream, clientHeaders, clientSignal, {
          proReason: 'forced',
          announce,
          prependMessages: [buildForcedSelfReportPromptByType(trigger.type, trigger.question)],
        })
      }
    }

    // Sticky pro: if this conversation prefix was recently escalated, skip flash.
    if (this.stickyStore) {
      const msgs = extractMessages(rawBody)
      if (msgs) {
        const sticky = this.stickyStore.lookup(msgs)
        if (sticky === 'pro') {
          this.logger.info?.(`[escalate] sticky pro HIT — dispatching directly to pro`)
          return this.dispatchDirectPro(rawBody, isStream, clientHeaders, clientSignal)
        }
      }
    }

    if (isStream) {
      return this.dispatchStream(rawBody, clientHeaders, clientSignal)
    }
    return this.dispatchNonStream(rawBody, clientHeaders, clientSignal)
  }

  // ----------------------------------------------------------------------
  // Direct pro dispatch (sticky pro hit)
  // ----------------------------------------------------------------------

  private async dispatchDirectPro(
    rawBody: unknown,
    isStream: boolean,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal,
    opts?: { proReason?: EscalationReason; announce?: string; prependMessages?: AnthropicMessage[] }
  ): Promise<DispatchResult> {
    if (isStream) {
      return this.dispatchDirectProStream(rawBody, clientHeaders, clientSignal, opts)
    }
    return this.dispatchDirectProNonStream(rawBody, clientHeaders, clientSignal, opts)
  }

  private async dispatchDirectProNonStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal,
    opts?: { proReason?: EscalationReason; announce?: string; prependMessages?: AnthropicMessage[] }
  ): Promise<DispatchResult> {
    const proReason = opts?.proReason ?? 'passthrough'
    const announce = opts?.announce
    const proBody = opts?.prependMessages
      ? this.buildForcedProBody(rawBody, opts.prependMessages)
      : this.buildProBody(rawBody)
    const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)
    const path: Array<'flash' | 'pro'> = ['pro']

    if (!proResp.ok) {
      const errBuf = Buffer.from(await proResp.arrayBuffer())
      const msgs = extractMessages(rawBody)
      if (msgs) this.stickyStore?.clear(msgs)
      return {
        finalModel: 'pro',
        reason: 'error',
        path,
        status: proResp.status,
        headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'pro', path })),
        body: errBuf,
        isStream: false,
      }
    }

    const proText = await proResp.text()
    const proContent = extractChatContent(proText)
    const proDetect = detectEscalationMarker(proContent)

    if (proDetect.matched && proDetect.direction === 'flash') {
      const msgs = extractMessages(rawBody)
      if (msgs) this.stickyStore?.clear(msgs)
      this.logger.info?.(`[escalate] sticky pro: pro downgraded (${proDetect.reason ?? 'bare'}) — retrying on flash`)
      const flashBody = this.buildFlashRetryBody(rawBody)
      const flashResp = await this.callUpstream(flashBody, clientHeaders, clientSignal)
      path.push('flash')

      if (!flashResp.ok) {
        const errBuf = Buffer.from(await flashResp.arrayBuffer())
        return {
          finalModel: 'flash',
          reason: 'downgrade',
          path,
          status: flashResp.status,
          headers: buildResponseHeaders(flashResp.headers, annotationHeaders({
            finalModel: 'flash', switchedFrom: 'pro', path, reason: proDetect.reason ?? 'downgrade',
          })),
          body: errBuf,
          isStream: false,
        }
      }
      const flashBuf = Buffer.from(await flashResp.arrayBuffer())
      return {
        finalModel: 'flash',
        reason: 'downgrade',
        path,
        status: flashResp.status,
        headers: buildResponseHeaders(flashResp.headers, annotationHeaders({
          finalModel: 'flash', switchedFrom: 'pro', path, reason: proDetect.reason ?? 'downgrade',
        })),
        body: flashBuf,
        isStream: false,
      }
    }

    return {
      finalModel: 'pro',
      reason: proReason,
      path,
      status: proResp.status,
      headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'pro', path })),
      body: announce
        ? injectForcedAnnounceNonStream(proText, announce)
        : Buffer.from(stripNeedsProMarker(proText), 'utf-8'),
      isStream: false,
    }
  }

  private async dispatchDirectProStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal,
    opts?: { proReason?: EscalationReason; announce?: string; prependMessages?: AnthropicMessage[] }
  ): Promise<DispatchResult> {
    const proReason = opts?.proReason ?? 'passthrough'
    const announce = opts?.announce
    const proBody = opts?.prependMessages
      ? this.buildForcedProBody(rawBody, opts.prependMessages)
      : this.buildProBody(rawBody)
    const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)

    if (!proResp.ok || !proResp.body) {
      const errBuf = proResp.body ? Buffer.from(await proResp.arrayBuffer()) : Buffer.from('')
      const msgs = extractMessages(rawBody)
      if (msgs) this.stickyStore?.clear(msgs)
      return {
        finalModel: 'pro',
        reason: 'error',
        path: ['pro'],
        status: proResp.status,
        headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'pro', path: ['pro'] })),
        body: errBuf,
        isStream: false,
      }
    }

    const dispatcher = this
    const proReader = proResp.body.getReader()
    const msgs = extractMessages(rawBody)
    let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = proReader

    const localAbort = new AbortController()
    const localSignal = localAbort.signal
    const onLocalAbort = () => {
      if (!localSignal.aborted) localAbort.abort(clientSignal?.reason)
    }
    if (clientSignal) {
      if (clientSignal.aborted) {
        localAbort.abort(clientSignal.reason)
      } else {
        clientSignal.addEventListener('abort', onLocalAbort, { once: true })
      }
    }

    const rewriter = new ContentBlockIndexRewriter()
    rewriter.reset()

    const passthrough = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (announce) {
            // Forced self-report: synthesize message_start + announce thinking
            // block BEFORE pro stream, so the client sees the marker in the
            // think panel. pro's own message_start is swallowed below.
            controller.enqueue(buildProtoMessageStart(dispatcher.config.proModel))
            controller.enqueue(buildThinkingBlockBytes(announce, rewriter))
          }
          const proResult = await dispatcher.peekTierStream(controller, proReader, 'flash', rewriter, {
            swallowMessageStart: !!announce,
          })
          if (proResult.outcome === 'done') {
            currentReader = null
            controller.close()
            return
          }

          if (msgs) dispatcher.stickyStore?.clear(msgs)
          dispatcher.logger.info?.(`[escalate] sticky pro: <<<NEEDS_FLASH>>> detected — downgrading to flash`)

          controller.enqueue(buildProtoTierSwitch('pro', 'flash', proResult.reason, dispatcher.config.flashModel, rewriter))
          currentReader = null

          const flashBody = dispatcher.buildFlashRetryBody(rawBody)
          const flashResp = await dispatcher.callUpstream(flashBody, clientHeaders, localSignal)
          if (!flashResp.ok || !flashResp.body) {
            const errText = flashResp.body ? await flashResp.text().catch(() => '') : ''
            controller.enqueue(buildProtoProxyError(flashResp.status, errText, dispatcher.config.flashModel, rewriter))
            controller.close()
            return
          }

          const flashReader = flashResp.body.getReader()
          currentReader = flashReader
          await pumpReaderToController(flashReader, controller, rewriter)
          currentReader = null
          controller.close()
        } catch (err) {
          try {
            controller.enqueue(buildProtoProxyError(500, err instanceof Error ? err.message : String(err), dispatcher.config.flashModel, rewriter))
          } catch { /* noop */ }
          try { controller.close() } catch { /* noop */ }
        }
      },
      async cancel(reason) {
        if (!localSignal.aborted) localAbort.abort(reason)
        try { await currentReader?.cancel(reason) } catch { /* noop */ }
      },
    })

    return {
      finalModel: 'pro',
      reason: proReason,
      path: ['pro'],
      status: proResp.status,
      headers: buildResponseHeaders(proResp.headers, {}),
      body: passthrough,
      isStream: true,
    }
  }

  // ----------------------------------------------------------------------
  // Non-streaming path (self-report)
  // ----------------------------------------------------------------------

  private async dispatchNonStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<DispatchResult> {
    const flashBody = this.buildFlashBody(rawBody)
    const flashResp = await this.callUpstream(flashBody, clientHeaders, clientSignal)
    const path: Array<'flash' | 'pro'> = ['flash']

    if (!flashResp.ok) {
      const errBuf = Buffer.from(await flashResp.arrayBuffer())
      return {
        finalModel: 'flash',
        reason: 'error',
        path,
        status: flashResp.status,
        headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path })),
        body: errBuf,
        isStream: false,
      }
    }

    const flashText = await flashResp.text()
    const flashContent = extractChatContent(flashText)
    const flashDetect = detectEscalationMarker(flashContent)

    if (!flashDetect.matched) {
      // ---- Forced self-report: task-done rule ----
      // flash answered without an escalation marker. If the task-done rule is
      // enabled and flash produced no tool_use, re-answer on pro (flash content
      // is discarded — it was never sent to the client in non-stream mode).
      const forcedRulesTd = resolveForceAdvisorRules(this.config.forceAdvisor)
      if (forcedRulesTd && this.config.mode === 'self-report'
          && isTriggerEnabled({ type: 'task-done', question: FORCE_ADVISOR_TASK_DONE_QUESTION }, forcedRulesTd)) {
        const flashParsedTd = parseNonStreamResponse(flashText)
        const flashHadToolUse = flashParsedTd
          ? flashParsedTd.content.some((b) => b.type === 'tool_use')
          : false
        if (!flashHadToolUse) {
          this.logger.info?.(`[escalate] forced self-report (task-done) — flash answered without tools, re-answering on pro`)
          path.push('pro')
          const flashAssistantMsg = flashParsedTd
            ? buildFlashAssistantMessage(flashParsedTd.content)
            : { role: 'assistant' as const, content: '[flash produced no textual content]' }
          const framingMsg = buildForcedSelfReportPromptByType('task-done', FORCE_ADVISOR_TASK_DONE_QUESTION)
          const proBodyTd = this.buildForcedProBody(rawBody, [flashAssistantMsg, framingMsg])
          const proRespTd = await this.callUpstream(proBodyTd, clientHeaders, clientSignal)
          if (!proRespTd.ok) {
            const errBuf = Buffer.from(await proRespTd.arrayBuffer())
            return {
              finalModel: 'pro',
              reason: 'forced',
              path,
              status: proRespTd.status,
              headers: buildResponseHeaders(proRespTd.headers, annotationHeaders({ finalModel: 'pro', path })),
              body: errBuf,
              isStream: false,
            }
          }
          const proTextTd = await proRespTd.text()
          const announceTd = `--- [proxy: forced escalate by rule "task-done" — pro reanswering] ---`
          return {
            finalModel: 'pro',
            reason: 'forced',
            path,
            status: proRespTd.status,
            headers: buildResponseHeaders(proRespTd.headers, annotationHeaders({ finalModel: 'pro', path })),
            body: injectForcedAnnounceNonStream(proTextTd, announceTd),
            isStream: false,
          }
        }
      }

      return {
        finalModel: 'flash',
        reason: 'non-stream',
        path,
        status: flashResp.status,
        headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path })),
        body: Buffer.from(stripNeedsProMarker(flashText), 'utf-8'),
        isStream: false,
      }
    }

    if (flashDetect.direction !== 'pro') {
      this.logger.warn?.(`[escalate] flash model emitted unexpected <<<NEEDS_FLASH>>> — treating as passthrough`)
      return {
        finalModel: 'flash',
        reason: 'non-stream',
        path,
        status: flashResp.status,
        headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path })),
        body: Buffer.from(stripNeedsProMarker(flashText), 'utf-8'),
        isStream: false,
      }
    }

    this.logger.info?.(`[escalate] <<<NEEDS_PRO>>> detected (${flashDetect.reason ?? 'bare'}) — retrying on pro`)

    const proBody = this.buildProBody(rawBody)
    const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)
    path.push('pro')

    if (!proResp.ok) {
      const errBuf = Buffer.from(await proResp.arrayBuffer())
      return {
        finalModel: 'pro',
        reason: 'self-report',
        path,
        status: proResp.status,
        headers: buildResponseHeaders(proResp.headers, annotationHeaders({
          finalModel: 'pro', switchedFrom: 'flash', path, reason: flashDetect.reason ?? 'self-report',
        })),
        body: errBuf,
        isStream: false,
      }
    }

    const proText = await proResp.text()
    const proContent = extractChatContent(proText)
    const proDetect = detectEscalationMarker(proContent)

    const msgs = extractMessages(rawBody)
    if (msgs) this.stickyStore?.storeUpgrade(msgs)

    if (proDetect.matched && proDetect.direction === 'flash') {
      this.logger.info?.(`[escalate] <<<NEEDS_FLASH>>> detected on pro (${proDetect.reason ?? 'bare'}) — downgrading to flash`)
      if (msgs) this.stickyStore?.clear(msgs)

      const flashRetryBody = this.buildFlashRetryBody(rawBody)
      const flashRetryResp = await this.callUpstream(flashRetryBody, clientHeaders, clientSignal)
      path.push('flash')

      if (!flashRetryResp.ok) {
        const errBuf = Buffer.from(await flashRetryResp.arrayBuffer())
        return {
          finalModel: 'flash',
          reason: 'downgrade',
          path,
          status: flashRetryResp.status,
          headers: buildResponseHeaders(flashRetryResp.headers, annotationHeaders({
            finalModel: 'flash', switchedFrom: 'pro', path, reason: proDetect.reason ?? 'downgrade',
          })),
          body: errBuf,
          isStream: false,
        }
      }
      const flashRetryBuf = Buffer.from(await flashRetryResp.arrayBuffer())
      return {
        finalModel: 'flash',
        reason: 'downgrade',
        path,
        status: flashRetryResp.status,
        headers: buildResponseHeaders(flashRetryResp.headers, annotationHeaders({
          finalModel: 'flash', switchedFrom: 'pro', path, reason: proDetect.reason ?? 'downgrade',
        })),
        body: flashRetryBuf,
        isStream: false,
      }
    }

    return {
      finalModel: 'pro',
      reason: 'self-report',
      path,
      status: proResp.status,
      headers: buildResponseHeaders(proResp.headers, annotationHeaders({
        finalModel: 'pro', switchedFrom: 'flash', path, reason: flashDetect.reason ?? 'self-report',
      })),
      body: Buffer.from(stripNeedsProMarker(proText), 'utf-8'),
      isStream: false,
    }
  }

  // ----------------------------------------------------------------------
  // Streaming path (self-report)
  // ----------------------------------------------------------------------

  private async dispatchStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<DispatchResult> {
    const flashBody = this.buildFlashBody(rawBody)
    const flashResp = await this.callUpstream(flashBody, clientHeaders, clientSignal)

    if (!flashResp.ok || !flashResp.body) {
      const errBuf = flashResp.body
        ? Buffer.from(await flashResp.arrayBuffer())
        : Buffer.from('')
      return {
        finalModel: 'flash',
        reason: 'error',
        path: ['flash'],
        status: flashResp.status,
        headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path: ['flash'] })),
        body: errBuf,
        isStream: false,
      }
    }

    const dispatcher = this
    const flashReader = flashResp.body.getReader()
    let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = flashReader

    const localAbort = new AbortController()
    const localSignal = localAbort.signal
    const onLocalAbort = () => {
      if (!localSignal.aborted) localAbort.abort(clientSignal?.reason)
    }
    if (clientSignal) {
      if (clientSignal.aborted) {
        localAbort.abort(clientSignal.reason)
      } else {
        clientSignal.addEventListener('abort', onLocalAbort, { once: true })
      }
    }

    // Content block index rewriter — starts at 0 for the flash stream.
    // Each sub-stream's content_block indices are rewritten through this
    // rewriter to produce continuous indices across the entire client stream.
    const rewriter = new ContentBlockIndexRewriter()
    rewriter.reset()

    // task-done rule: when enabled, flash's termination events are swallowed
    // so a pro sub-stream can be appended after flash. Evaluated once.
    const taskDoneEnabled = dispatcher.config.mode === 'self-report'
      && (() => {
        const r = resolveForceAdvisorRules(dispatcher.config.forceAdvisor)
        return r !== false && isTriggerEnabled({ type: 'task-done', question: FORCE_ADVISOR_TASK_DONE_QUESTION }, r)
      })()

    const passthrough = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          // ---- Flash peek: forward thinking, inspect text for NEEDS_PRO. ----
          // swallowThinkingStop: if flash escalates, keep its thinking block open
          // so pro's thinking can be fused into the SAME client block (the
          // marker is injected as a delta, not a separate thinking block).
          const flashResult = await dispatcher.peekTierStream(controller, flashReader, 'pro', rewriter, {
            swallowThinkingStop: true,
            swallowTermination: taskDoneEnabled,
          })
          if (flashResult.outcome === 'done') {
            // ---- task-done rule: flash answered without NEEDS_PRO. ----
            // If enabled and flash produced no tool_use, append a pro
            // sub-stream as text_delta (flash content already streamed).
            if (taskDoneEnabled && !flashResult.hadToolUse) {
              const announceTd = `--- [proxy: forced escalate by rule "task-done" — pro reanswering] ---`
              dispatcher.logger.info?.(`[escalate] forced self-report (task-done) — appending pro`)

              // Open a text block: forced marker + pro's thinking/text (all as
              // text_delta). The block stays open so pro's thinking/text append
              // to it; pro's tool_use closes it and passes through as an
              // independent block (handled by streamProAsTextWithTools).
              const textIdx = rewriter.allocate()
              controller.enqueue(Buffer.from(
                `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: textIdx, content_block: { type: 'text', text: '' } })}\n\n` +
                `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: textIdx, delta: { type: 'text_delta', text: '\n\n' + announceTd + '\n\n' } })}\n\n`,
                'utf-8'
              ))

              // Call pro: thinking+text → text_delta on textIdx, tool_use →
              // transparent independent block. streamProAsTextWithTools closes
              // the text block and emits message_delta+message_stop on end.
              // Forced takeover: pro receives flash's think+content (downgraded
              // to text) + the task-done framing so it can independently judge
              // completion or continue with tools.
              const flashAssistantMsg = buildFlashAssistantMessageFromAccumulated(
                flashResult.flashThinking, flashResult.flashThinkingSignature, flashResult.flashText
              )
              const framingMsg = buildForcedSelfReportPromptByType('task-done', FORCE_ADVISOR_TASK_DONE_QUESTION)
              const prependMsgs = flashAssistantMsg ? [flashAssistantMsg, framingMsg] : [framingMsg]
              const proBodyTd = dispatcher.buildForcedProBody(rawBody, prependMsgs)
              const proRespTd = await dispatcher.callUpstream(proBodyTd, clientHeaders, localSignal)
              if (!proRespTd.ok || !proRespTd.body) {
                const errText = proRespTd.body ? await proRespTd.text().catch(() => '') : ''
                controller.enqueue(Buffer.from(
                  `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: textIdx })}\n\n`,
                  'utf-8'
                ))
                controller.enqueue(buildProtoProxyError(proRespTd.status, errText, dispatcher.config.proModel, rewriter))
                currentReader = null
                controller.close()
                return
              }

              const proReaderTd = proRespTd.body.getReader()
              currentReader = proReaderTd
              await dispatcher.streamProAsTextWithTools(proReaderTd, controller, textIdx, rewriter)

              currentReader = null
              controller.close()
              return
            }

            // Non-task-done: re-synthesize swallowed termination events + close
            if (flashResult.stopReason) {
              controller.enqueue(Buffer.from(
                `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: flashResult.stopReason, stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n` +
                `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
                'utf-8'
              ))
            }
            controller.close()
            return
          }

          // ---- Switched: flash → pro. ----
          const msgs = extractMessages(rawBody)
          if (msgs) dispatcher.stickyStore?.storeUpgrade(msgs)
          dispatcher.logger.info?.(`[escalate] <<<NEEDS_PRO>>> detected in stream — switching to pro`)

          const proBody = dispatcher.buildProBody(rawBody)
          const proResp = await dispatcher.callUpstream(proBody, clientHeaders, localSignal)
          if (!proResp.ok || !proResp.body) {
            const errText = proResp.body ? await proResp.text().catch(() => '') : ''
            controller.enqueue(buildProtoProxyError(proResp.status, errText, dispatcher.config.proModel, rewriter))
            controller.close()
            return
          }

          // ---- Pro peek: forward thinking, watch for NEEDS_FLASH downgrade. ----
          const proReader = proResp.body.getReader()
          currentReader = proReader
          const fuseIndex = flashResult.lastThinkingIndex
          let proResult: { outcome: 'done' } | { outcome: 'switched'; reason?: string }
          if (fuseIndex !== undefined) {
            // Fuse: inject the tier-switch marker as a delta on the still-open
            // flash thinking block, then continue pro's thinking on the same
            // index (swallow pro's content_block_start so no SECOND thinking
            // block opens). Result: ONE thinking block containing
            // flash-reasoning + marker + pro-reasoning.
            controller.enqueue(buildProtoTierSwitchDelta('flash', 'pro', flashResult.reason, fuseIndex))
            proResult = await dispatcher.peekTierStream(controller, proReader, 'flash', rewriter, {
              swallowThinkingStart: true,
              forceThinkingIndex: fuseIndex,
              swallowMessageStart: true,
            })
          } else {
            // Flash had no thinking block — fall back to a standalone marker.
            controller.enqueue(buildProtoTierSwitch('flash', 'pro', flashResult.reason, dispatcher.config.proModel, rewriter))
            proResult = await dispatcher.peekTierStream(controller, proReader, 'flash', rewriter, {
              swallowMessageStart: true,
            })
          }
          if (proResult.outcome === 'done') {
            currentReader = null
            controller.close()
            return
          }

          // ---- Switched: pro → flash (downgrade). ----
          if (msgs) dispatcher.stickyStore?.clear(msgs)
          dispatcher.logger.info?.(`[escalate] <<<NEEDS_FLASH>>> detected in pro stream — downgrading to flash`)

          controller.enqueue(buildProtoTierSwitch('pro', 'flash', proResult.reason, dispatcher.config.flashModel, rewriter))
          currentReader = null

          const flashRetryBody = dispatcher.buildFlashRetryBody(rawBody)
          const flashRetryResp = await dispatcher.callUpstream(flashRetryBody, clientHeaders, localSignal)
          if (!flashRetryResp.ok || !flashRetryResp.body) {
            const errText = flashRetryResp.body ? await flashRetryResp.text().catch(() => '') : ''
            controller.enqueue(buildProtoProxyError(flashRetryResp.status, errText, dispatcher.config.flashModel, rewriter))
            controller.close()
            return
          }

          // Pump flash retry directly — no further peeking.
          const flashRetryReader = flashRetryResp.body.getReader()
          currentReader = flashRetryReader
          await pumpReaderToController(flashRetryReader, controller, rewriter)
          currentReader = null
          controller.close()
        } catch (err) {
          try {
            controller.enqueue(buildProtoProxyError(500, err instanceof Error ? err.message : String(err), dispatcher.config.flashModel, rewriter))
          } catch { /* noop */ }
          try { controller.close() } catch { /* noop */ }
        }
      },
      async cancel(reason) {
        if (!localSignal.aborted) localAbort.abort(reason)
        try { await currentReader?.cancel(reason) } catch { /* noop */ }
      },
    })

    return {
      finalModel: 'flash',
      reason: 'passthrough',
      path: ['flash'],
      status: flashResp.status,
      headers: buildResponseHeaders(flashResp.headers, {}),
      body: passthrough,
      isStream: true,
    }
  }

  // ----------------------------------------------------------------------
  // Peek one tier's SSE stream — Anthropic format
  // ----------------------------------------------------------------------

  /**
   * Peek one tier's Anthropic SSE stream and forward bytes to `controller`:
   *   - `thinking_delta` events → forwarded immediately (TTFB).
   *   - `text_delta` events → buffered and run through `detectMarkerPrefix`:
   *       * `matched-<expectedDirection>` → cancel reader, return 'switched'.
   *       * `no-marker` → flush the text block buffer, switch to passthrough.
   *       * `need-more` → keep buffering (partial marker prefix).
   *   - Content block start/stop events for text blocks → buffered alongside
   *     the deltas so the event sequence stays consistent.
   *   - Content block start/stop for thinking → forwarded immediately.
   *   - `message_delta` / `message_stop` → NOT forwarded (intermediate
   *     sub-stream termination is invisible to the client).
   *
   * All forwarded content_block_* events have their `index` field rewritten
   * through the `rewriter` to ensure continuous indices across sub-streams.
   */
  private async peekTierStream(
    controller: ReadableStreamDefaultController<Uint8Array>,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    expectedDirection: 'pro' | 'flash',
    rewriter: ContentBlockIndexRewriter,
    options?: {
      /** Swallow the thinking block's content_block_stop to keep it open for fusion. Buffered and flushed only if this peek ends in 'done'. */
      swallowThinkingStop?: boolean
      /** Swallow the thinking block's content_block_start (fuse into an already-open block). */
      swallowThinkingStart?: boolean
      /** Pin all thinking events (start/delta/stop) to this index (fusion). */
      forceThinkingIndex?: number
      /** Swallow message_start entirely (intermediate sub-streams — only the first sub-stream's message_start should reach the client). */
      swallowMessageStart?: boolean
      /** Swallow message_delta + message_stop (task-done mode: the caller will append a pro sub-stream and emit its own termination). stopReason is captured for the caller to re-synthesize if needed. */
      swallowTermination?: boolean
    },
  ): Promise<{ outcome: 'done'; hadToolUse?: boolean; stopReason?: string; lastThinkingIndex?: number; flashThinking?: string; flashThinkingSignature?: string; flashText?: string } | { outcome: 'switched'; reason?: string; lastThinkingIndex?: number }> {
    const swallowThinkingStop = options?.swallowThinkingStop ?? false
    const swallowThinkingStart = options?.swallowThinkingStart ?? false
    const forceThinkingIndex = options?.forceThinkingIndex
    const swallowMessageStart = options?.swallowMessageStart ?? false
    const swallowTermination = options?.swallowTermination ?? false
    rewriter.beginSubStream()
    const sseBuf = new SseLineBuffer()
    let textBlockAcc = ''          // Accumulated text_delta.text for marker detection
    let textBlockBufferedBytes: Uint8Array | null = null  // Buffered bytes for the current text block
    let bufferingTextBlock = false // True when we're inside a text block (start seen, not yet stopped)
    let mode: 'peeking' | 'passthrough' = 'peeking'
    let hadToolUse = false         // task-done: did the sub-stream contain a tool_use block?
    let stopReason: string | undefined  // task-done: captured from message_delta when swallowTermination
    let flashThinkingAcc = ''      // task-done: accumulated thinking_delta.thinking (for flashAssistantMsg)
    let flashThinkingSig: string | undefined  // task-done: accumulated signature_delta (for thinking block reconstruction)
    let flashTextAcc = ''          // task-done: accumulated text_delta.text (for flashAssistantMsg)
    // --- thinking-block fusion state ---
    // When fusing flash + pro thinking into ONE client block, flash's thinking
    // stop is swallowed (block left open), the marker is injected as a delta,
    // then pro's thinking start is swallowed and its deltas are pinned to the
    // same index. See `dispatchStream` flash→pro branch.
    let inThinkingBlock = false                 // currently inside a thinking content block
    let lastThinkingIndex: number | undefined   // rewritten index of the most recent thinking block
    let pendingThinkingStopBytes: Uint8Array | null = null  // buffered thinking stop (flushed on 'done')
    let swallowNextBlank = false  // thinking stop's trailing blank line must be buffered too (not forwarded early)
    // --- pending event: line (event:/data: pairing) ---
    // A content_block_* `event:` line is deferred until its `data:` line
    // arrives, then disposed into the SAME bucket as the data: line. This
    // prevents orphan `event:` lines from leaking when the data: is buffered
    // (text block, swallowed thinking stop) or dropped (swallowed thinking
    // start). Mirrors `peekAdvisorStream`'s pendingEventLine mechanism.
    let pendingEventLine: SseLine | null = null

    /**
     * Dispose of the deferred event: line into the same bucket as its data:.
     */
    const flushPendingEventTo = (target: 'client' | 'text' | 'thinkingStop' | 'drop') => {
      if (pendingEventLine === null) return
      if (target === 'client') {
        controller.enqueue(rewriteIndexInLine(pendingEventLine, rewriter))
      } else if (target === 'text') {
        textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, rewriteIndexInLine(pendingEventLine, rewriter))
      } else if (target === 'thinkingStop') {
        pendingThinkingStopBytes = concatBytes(pendingThinkingStopBytes, rewriteIndexInLine(pendingEventLine, rewriter))
      }
      // 'drop': discard entirely
      pendingEventLine = null
    }

    /**
     * Flush the buffered text block to the controller, rewriting indices.
     */
    const flushTextBlock = () => {
      // Flush any buffered thinking stop FIRST — it arrived before the text
      // block started (SSE order: thinking_stop → text_start), so it must
      // precede the text block in the client stream.
      if (pendingThinkingStopBytes !== null) {
        controller.enqueue(pendingThinkingStopBytes)
        pendingThinkingStopBytes = null
      }
      if (textBlockBufferedBytes !== null) {
        controller.enqueue(textBlockBufferedBytes)
        textBlockBufferedBytes = null
      }
      textBlockAcc = ''
      bufferingTextBlock = false
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        // Flush a buffered thinking stop (fusion mode that didn't escalate).
        if (pendingThinkingStopBytes !== null) {
          controller.enqueue(pendingThinkingStopBytes)
          pendingThinkingStopBytes = null
        }
        flushTextBlock()
        return { outcome: 'done', hadToolUse, stopReason, lastThinkingIndex, flashThinking: swallowTermination ? flashThinkingAcc : undefined, flashThinkingSignature: swallowTermination ? flashThinkingSig : undefined, flashText: swallowTermination ? flashTextAcc : undefined }
      }
      if (!value || value.length === 0) continue

      if (mode === 'passthrough') {
        // In passthrough, we still need to go through the SSE buffer for
        // index rewriting (since synthetic events may have been injected).
        const { lines } = sseBuf.feed(value)
        for (const line of lines) {
          // Swallow termination event: lines (task-done mode) — must pair with
          // the data: line swallow below, otherwise orphan event: lines leak.
          if (swallowTermination && line.isEvent &&
              (line.eventType === 'message_delta' || line.eventType === 'message_stop')) {
            continue
          }
          if (line.anthropicEvent) {
            const ev = line.anthropicEvent
            // Track tool_use for task-done detection
            if (ev.type === 'content_block_start') {
              const ct = (ev as ContentBlockStartEvent).content_block
              if (ct && typeof ct === 'object' && 'type' in ct && ct.type === 'tool_use') hadToolUse = true
            }
            // Swallow termination events when requested (task-done mode)
            if (swallowTermination && (ev.type === 'message_delta' || ev.type === 'message_stop')) {
              if (ev.type === 'message_delta') {
                const sr = (ev as { delta?: { stop_reason?: string } }).delta?.stop_reason
                if (sr) stopReason = sr
              }
              continue
            }
            if (swallowTermination) {
              const td = isTextDelta(line)
              if (td !== undefined) flashTextAcc += td
              const thd = isThinkingDelta(line)
              if (thd !== undefined) flashThinkingAcc += thd
              if (ev.type === 'content_block_delta') {
                const delta = (ev as { delta?: { type?: string; signature?: string } }).delta
                if (delta?.type === 'signature_delta' && delta.signature) {
                  flashThinkingSig = (flashThinkingSig ?? '') + delta.signature
                }
              }
            }
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          } else {
            controller.enqueue(line.bytes)
          }
        }
        continue
      }

      const { lines, leftover } = sseBuf.feed(value)

      for (let li = 0; li < lines.length; li++) {
        const line = lines[li]

        // Non-data lines.
        if (!line.isData) {
          // content_block_* event: lines — defer until the data: line arrives so
          // event:/data: stay paired (no orphan event: when the data: is later
          // buffered or swallowed). Only defer when a data: line actually
          // follows; otherwise drop (orphan).
          if (line.isEvent && (
            line.eventType === 'content_block_start' ||
            line.eventType === 'content_block_delta' ||
            line.eventType === 'content_block_stop'
          )) {
            const nextLine = li + 1 < lines.length ? lines[li + 1] : null
            if (nextLine && nextLine.isData) {
              pendingEventLine = line
            }
            // else: orphan event: with no data: — drop silently.
            continue
          }
          // message_start event: line — swallow for intermediate sub-streams.
          if (swallowMessageStart && line.isEvent && line.eventType === 'message_start') {
            continue
          }
          // Swallow termination event: lines (task-done mode) — paired with
          // the data: line swallow in the event handlers below.
          if (swallowTermination && line.isEvent &&
              (line.eventType === 'message_delta' || line.eventType === 'message_stop')) {
            continue
          }
          // Other non-data lines (blank separators, ping/message_delta/message_stop
          // event: lines) — forward, or buffer if inside a text block.
          if (bufferingTextBlock) {
            textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, line.bytes)
          } else if (swallowNextBlank && !line.isEvent) {
            // Blank line terminating the swallowed thinking-stop SSE event —
            // buffer it with the rest so the event stays complete on flush.
            pendingThinkingStopBytes = concatBytes(pendingThinkingStopBytes, line.bytes)
            swallowNextBlank = false
          } else {
            controller.enqueue(line.bytes)
          }
          continue
        }

        if (!line.anthropicEvent) {
          // Non-parseable data line — forward if not buffering text.
          if (bufferingTextBlock) {
            textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, line.bytes)
          } else {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        const event = line.anthropicEvent

        // --- thinking_delta: forward immediately ---
        const thinkText = isThinkingDelta(line)
        if (thinkText !== undefined) {
          if (swallowTermination) flashThinkingAcc += thinkText
          // If we were buffering a text block, something is wrong (thinking
          // shouldn't appear during a text block). Flush defensively.
          if (bufferingTextBlock) {
            flushTextBlock()
          }
          flushPendingEventTo('client')
          // Fusion: pin the index so flash/pro thinking share one client block.
          const thinkForceIdx = inThinkingBlock && forceThinkingIndex !== undefined ? forceThinkingIndex : undefined
          controller.enqueue(rewriteIndexInLine(line, rewriter, thinkForceIdx))
          continue
        }

        // --- text_delta: buffer for marker detection ---
        const txt = isTextDelta(line)
        if (txt !== undefined) {
          flushPendingEventTo('text')
          textBlockAcc += txt
          if (swallowTermination) flashTextAcc += txt
          textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, rewriteIndexInLine(line, rewriter))

          const decision = detectMarkerPrefix(textBlockAcc)
          if ((decision === 'matched-pro' && expectedDirection === 'pro') ||
              (decision === 'matched-flash' && expectedDirection === 'flash')) {
            const det = detectEscalationMarker(textBlockAcc)
            try { await reader.cancel() } catch { /* noop */ }
            // Drop pendingThinkingStopBytes — the thinking block stays open so
            // the flash→pro fusion can continue it on the same index.
            return { outcome: 'switched', reason: det.reason, lastThinkingIndex }
          }
          if (decision === 'no-marker') {
            // Definitively no marker — flush the text block and switch to passthrough.
            flushTextBlock()
            mode = 'passthrough'
            flushRemainingLines(controller, lines, li + 1, rewriter)
            if (leftover !== null) controller.enqueue(leftover)
            break
          }
          // 'need-more' — keep buffering.
          if (textBlockAcc.length >= PEEK_MAX_CONTENT_CHARS) {
            flushTextBlock()
            mode = 'passthrough'
            flushRemainingLines(controller, lines, li + 1, rewriter)
            if (leftover !== null) controller.enqueue(leftover)
            break
          }
          // Optimization: if we've accumulated 2+ leading newlines (and
          // nothing else), this is almost certainly not a marker — the
          // contract tolerates a SINGLE leading \n. Flush early to avoid
          // buffering the entire text block until content_block_stop.
          if (textBlockAcc.length > 1 && textBlockAcc.trimStart().length === 0) {
            flushTextBlock()
            mode = 'passthrough'
            flushRemainingLines(controller, lines, li + 1, rewriter)
            if (leftover !== null) controller.enqueue(leftover)
            break
          }
          continue
        }

        // --- content_block_start: track whether we're in a text block ---
        if (event.type === 'content_block_start') {
          if (event.content_block.type === 'thinking') {
            // Thinking block.
            if (bufferingTextBlock) {
              flushTextBlock()
            }
            inThinkingBlock = true
            if (swallowThinkingStart) {
              // Fusion: the block is already open from the previous sub-stream —
              // drop both event: and data: (don't emit a new content_block_start).
              flushPendingEventTo('drop')
              lastThinkingIndex = forceThinkingIndex
            } else {
              // Allocate the client index ONCE. (Calling rewriteIndexInLine
              // here would allocate a second time and desync lastThinkingIndex.)
              flushPendingEventTo('client')
              const newIndex = rewriter.rewriteBlockIndex(event.index, true)
              lastThinkingIndex = newIndex
              const newPayload = JSON.stringify({ ...event, index: newIndex })
              controller.enqueue(Buffer.from(`data: ${newPayload}\n`, 'utf-8'))
            }
          } else {
            inThinkingBlock = false
            if (event.content_block.type === 'text') {
              // Text block — start buffering.
              if (bufferingTextBlock) {
                // Unexpected: two consecutive text blocks. Flush first.
                flushTextBlock()
              }
              flushPendingEventTo('text')
              bufferingTextBlock = true
              textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, rewriteIndexInLine(line, rewriter))
            } else {
              // tool_use or other — forward.
              if (event.content_block.type === 'tool_use') {
                hadToolUse = true
              }
              if (bufferingTextBlock) {
                flushPendingEventTo('text')
                textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, rewriteIndexInLine(line, rewriter))
              } else {
                flushPendingEventTo('client')
                controller.enqueue(rewriteIndexInLine(line, rewriter))
              }
            }
          }
          continue
        }

        // --- content_block_stop: end of a block ---
        if (event.type === 'content_block_stop') {
          if (bufferingTextBlock) {
            // End of the text block. Flush everything now (thinking stop +
            // complete text block) so subsequent blocks (e.g. tool_use) don't
            // overtake buffered content. Without this, if the text delta was
            // 'need-more' (never hit 'no-marker'), the buffered thinking stop
            // and text block would only flush at reader-done — AFTER any
            // tool_use blocks that arrived in between.
            flushPendingEventTo('text')
            textBlockBufferedBytes = concatBytes(textBlockBufferedBytes, rewriteIndexInLine(line, rewriter))
            flushTextBlock()
          } else if (inThinkingBlock) {
            // End of a thinking block.
            inThinkingBlock = false
            const thinkForceIdx = forceThinkingIndex !== undefined ? forceThinkingIndex : undefined
            if (swallowThinkingStop) {
              // Fusion: keep the block open — buffer event:+data: together;
              // flush only if this peek ends in 'done' (no escalation). On
              // 'switched' it is discarded so the fused block continues.
              flushPendingEventTo('thinkingStop')
              pendingThinkingStopBytes = concatBytes(pendingThinkingStopBytes, rewriteIndexInLine(line, rewriter, thinkForceIdx))
              swallowNextBlank = true
            } else {
              flushPendingEventTo('client')
              controller.enqueue(rewriteIndexInLine(line, rewriter, thinkForceIdx))
            }
          } else {
            // Other non-text block — forward immediately.
            flushPendingEventTo('client')
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // --- message_delta: forward unless swallowTermination (task-done mode
        //     captures stopReason and suppresses it; the caller appends a pro
        //     sub-stream and emits its own termination) ---
        if (event.type === 'message_delta') {
          if (bufferingTextBlock) {
            flushTextBlock()
          }
          if (swallowTermination) {
            const sr = (event as { delta?: { stop_reason?: string } }).delta?.stop_reason
            if (sr) stopReason = sr
          } else {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // --- message_stop: forward unless swallowTermination ---
        if (event.type === 'message_stop') {
          if (bufferingTextBlock) {
            flushTextBlock()
          }
          if (!swallowTermination) {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // --- message_start: forward (or swallow for intermediate sub-streams) ---
        if (event.type === 'message_start') {
          if (!swallowMessageStart) {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // --- ping / input_json_delta / signature_delta / other: forward ---
        // flushPendingEventTo is REQUIRED here: content_block_delta event:
        // lines (e.g. input_json_delta for tool_use args) are deferred above
        // and would be orphaned without this flush.
        if (swallowTermination && event.type === 'content_block_delta') {
          const delta = (event as { delta?: { type?: string; signature?: string } }).delta
          if (delta?.type === 'signature_delta' && delta.signature) {
            flashThinkingSig = (flashThinkingSig ?? '') + delta.signature
          }
        }
        flushPendingEventTo('client')
        controller.enqueue(rewriteIndexInLine(line, rewriter))
      }

      // If mode flipped to 'passthrough', continue reading in passthrough.
    }
  }

  // ----------------------------------------------------------------------
  // Advisor mode — non-streaming
  // ----------------------------------------------------------------------

  private async dispatchAdvisorNonStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<DispatchResult> {
    const initialMessages = extractMessages(rawBody) ?? []
    let workingMessages: AnthropicMessage[] = this.rewriteOrphanedAdvisorCalls(initialMessages)
    const path: Array<'flash' | 'pro'> = []
    let sawAdvisorCall = false

    // ---- Forced advisor: optional deterministic pre-consultation ----
    // When enabled, the proxy fakes an advisor tool_call with a preset question
    // and consults pro BEFORE the flash loop, so flash starts its first round
    // already seeing an advisor result in history. pro is guaranteed to be
    // consulted and the question is the deterministic preset. See
    // docs/plans/260630-force-advisor.md.
    const forcedEnabledRules = resolveForceAdvisorRules(this.config.forceAdvisor)
    if (forcedEnabledRules) {
      const trigger = detectForcedAdvisor(workingMessages)
      if (trigger && isTriggerEnabled(trigger, forcedEnabledRules)) {
        path.push('pro')
        this.logger.info?.(`[escalate] forced advisor (${trigger.type}) — consulting pro: ${trigger.question}`)
        const forcedCall: NormalizedToolCall = {
          id: `forced_${randomUUID()}`,
          name: ADVISOR_TOOL_NAME,
          input: { question: trigger.question },
        }
        const advisorUserMsg = buildForcedAdvisorPromptByType(trigger.type, trigger.question)
        const proMessages: AnthropicMessage[] = [...workingMessages, advisorUserMsg]
        const proBody = this.buildProAdvisorBody(rawBody, proMessages)
        const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)
        if (!proResp.ok) {
          const errBuf = Buffer.from(await proResp.arrayBuffer())
          return {
            finalModel: 'flash',
            reason: 'advisor',
            path,
            status: proResp.status,
            headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'flash', path })),
            body: errBuf,
            isStream: false,
          }
        }
        const proText = await proResp.text()
        const proParsed = parseNonStreamResponse(proText)
        const proThinking = proParsed ? extractThinkingFromBlocks(proParsed.content) : ''
        const proContentRaw = proParsed ? extractTextFromBlocks(proParsed.content) : ''
        // tool_result carries only pro's text conclusion, never its reasoning_content.
        // Pro's thinking chain would pollute flash's own reasoning and confuse its
        // role identity. (Stream path surfaces pro's thinking to the client think panel;
        // non-stream drops it.)
        this.logger.info?.(`[escalate] forced advisor pro response (content ${proContentRaw.length}, thinking ${proThinking.length} chars): ${proContentRaw.slice(0, 200)}${proContentRaw.length > 200 ? '...' : ''}`)

        const toolResult = buildToolResultMessage(forcedCall.id, proContentRaw)
        const assistantToolUse = buildAssistantToolUseMessage(forcedCall.id, forcedCall.name, JSON.stringify(forcedCall.input))
        // DeepSeek (and other reasoning models) reject an assistant message in
        // thinking mode that lacks a thinking block ("reasoning_content must be
        // passed back"). The forced tool_use is fabricated by the proxy — flash
        // hasn't produced a turn yet — so attach an EMPTY thinking block to
        // satisfy the constraint. Pro's analysis travels exclusively via the
        // tool_result below; echoing it into reasoning_content would place the
        // large model's (third-person, "guide flash") framing into flash's own
        // reasoning slot, confusing its role identity.
        const forcedThinking = ''
        const toolUseMsg: AnthropicMessage = {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: forcedThinking },
            ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
          ],
        }
        workingMessages = [...workingMessages, toolUseMsg, toolResult]
        sawAdvisorCall = true
      }
    }

    let taskDoneTriggered = false

    while (true) {
      path.push('flash')

      const flashBody = this.buildFlashAdvisorBody(rawBody, workingMessages)
      const flashResp = await this.callUpstream(flashBody, clientHeaders, clientSignal)
      if (!flashResp.ok) {
        const errBuf = Buffer.from(await flashResp.arrayBuffer())
        return {
          finalModel: 'flash',
          reason: 'error',
          path,
          status: flashResp.status,
          headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path })),
          body: errBuf,
          isStream: false,
        }
      }

      const flashText = await flashResp.text()
      const flashParsed = parseNonStreamResponse(flashText)
      const assistantMsg: AnthropicMessage | undefined = flashParsed
        ? { role: 'assistant', content: flashParsed.content }
        : undefined
      const stopReason = flashParsed?.stop_reason

      const advisorCall = assistantMsg ? extractAdvisorToolCall(assistantMsg) : null

      // ---- Forced advisor: task-done post-processing ----
      // When flash answers without any tool_use (task finished), consult pro
      // to verify completion. The forced tool_use + tool_result is spliced
      // into workingMessages and flash retries with pro's guidance.
      // `taskDoneTriggered` ensures this happens at most once per request.
      if (!advisorCall || stopReason !== 'tool_use') {
        const flashContent = assistantMsg?.content
        const hasToolUse = Array.isArray(flashContent) && flashContent.some((b: AnthropicContentBlock) => b.type === 'tool_use')
        if (
          !hasToolUse &&
          forcedEnabledRules &&
          isTriggerEnabled({ type: 'task-done', question: FORCE_ADVISOR_TASK_DONE_QUESTION }, forcedEnabledRules) &&
          !taskDoneTriggered
        ) {
          taskDoneTriggered = true
          this.logger.info?.(`[escalate] forced advisor (task-done) — flash answered without tools, consulting pro: ${FORCE_ADVISOR_TASK_DONE_QUESTION}`)
          const forcedCall: NormalizedToolCall = {
            id: `forced_${randomUUID()}`,
            name: ADVISOR_TOOL_NAME,
            input: { question: FORCE_ADVISOR_TASK_DONE_QUESTION },
          }
          const advisorUserMsg = buildForcedAdvisorPromptByType('task-done', FORCE_ADVISOR_TASK_DONE_QUESTION)
          const proMessages: AnthropicMessage[] = [...workingMessages, assistantMsg!, advisorUserMsg]
          const proBody = this.buildProAdvisorBody(rawBody, proMessages)
          const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)
          if (!proResp.ok) {
            const errBuf = Buffer.from(await proResp.arrayBuffer())
            return {
              finalModel: 'flash',
              reason: 'advisor',
              path,
              status: proResp.status,
              headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'flash', path })),
              body: errBuf,
              isStream: false,
            }
          }
          const proText = await proResp.text()
          const proParsed = parseNonStreamResponse(proText)
          const proThinking = proParsed ? extractThinkingFromBlocks(proParsed.content) : ''
          const proContentRaw = proParsed ? extractTextFromBlocks(proParsed.content) : ''
          // tool_result: pro text only, never pro's reasoning_content (see forced advisor above).
          this.logger.info?.(`[escalate] forced advisor task-done pro response (content ${proContentRaw.length}, thinking ${proThinking.length} chars): ${proContentRaw.slice(0, 200)}${proContentRaw.length > 200 ? '...' : ''}`)

          const toolResult = buildToolResultMessage(forcedCall.id, proContentRaw)
          const assistantToolUse = buildAssistantToolUseMessage(forcedCall.id, forcedCall.name, JSON.stringify(forcedCall.input))
          const forcedThinking = ''
          const toolUseMsg: AnthropicMessage = {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: forcedThinking },
              ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
            ],
          }
          workingMessages = [...workingMessages, assistantMsg!, toolUseMsg, toolResult]
          sawAdvisorCall = true
          path.push('pro')
          continue
        }

        return {
          finalModel: 'flash',
          reason: sawAdvisorCall ? 'advisor' : 'non-stream',
          path,
          status: flashResp.status,
          headers: buildResponseHeaders(flashResp.headers, annotationHeaders({ finalModel: 'flash', path })),
          body: Buffer.from(flashText, 'utf-8'),
          isStream: false,
        }
      }

      sawAdvisorCall = true
      path.push('pro')
      this.logger.info?.(`[escalate] advisor tool call detected (input: ${JSON.stringify(advisorCall.input).length} chars) — consulting pro`)

      const advisorQuestion = extractAdvisorQuestion(advisorCall)
      this.logger.info?.(`[escalate] advisor question: ${advisorQuestion ?? '(empty)'}`)

      const advisorUserMsg: AnthropicMessage | null = advisorQuestion
        ? buildAdvisorConsultPrompt(advisorQuestion)
        : null

      // Strip tool_use blocks from the assistant message before sending to pro.
      const textBlocks = Array.isArray(assistantMsg?.content)
        ? assistantMsg!.content.filter((b) => b.type !== 'tool_use')
        : []
      const hasContent = textBlocks.length > 0 &&
        textBlocks.some((b) => b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
      const assistantForPro: AnthropicMessage | null = hasContent
        ? { role: 'assistant', content: textBlocks }
        : null

      const proMessages: AnthropicMessage[] = [
        ...workingMessages,
        ...(assistantForPro ? [assistantForPro] : []),
        ...(advisorUserMsg ? [advisorUserMsg] : []),
      ]

      const proBody = this.buildProAdvisorBody(rawBody, proMessages)
      const proResp = await this.callUpstream(proBody, clientHeaders, clientSignal)
      if (!proResp.ok) {
        const errBuf = Buffer.from(await proResp.arrayBuffer())
        return {
          finalModel: 'flash',
          reason: 'advisor',
          path,
          status: proResp.status,
          headers: buildResponseHeaders(proResp.headers, annotationHeaders({ finalModel: 'flash', path })),
          body: errBuf,
          isStream: false,
        }
      }

      const proText = await proResp.text()
      const proParsed = parseNonStreamResponse(proText)
      const proThinking = proParsed ? extractThinkingFromBlocks(proParsed.content) : ''
      const proContentRaw = proParsed ? extractTextFromBlocks(proParsed.content) : ''
      // tool_result: pro text only, never pro's reasoning_content (see forced advisor above).
      this.logger.info?.(`[escalate] pro response (content ${proContentRaw.length}, thinking ${proThinking.length} chars): ${proContentRaw.slice(0, 200)}${proContentRaw.length > 200 ? '...' : ''}`)

      const toolResult: AnthropicMessage = buildToolResultMessage(advisorCall.id, proContentRaw)

      // Build assistant tool_use message for the advisor call.
      const assistantToolUse = buildAssistantToolUseMessage(
        advisorCall.id,
        advisorCall.name,
        JSON.stringify(advisorCall.input),
      )

      // Preserve non-advisor content blocks from the assistant message.
      const allBlocks = Array.isArray(assistantMsg?.content) ? assistantMsg!.content : []
      const nonAdvisorBlocks = allBlocks.filter(
        (b) => !(b.type === 'tool_use' && b.name === ADVISOR_TOOL_NAME)
      )
      const toolUseMsg: AnthropicMessage = {
        role: 'assistant',
        content: [
          ...nonAdvisorBlocks,
          ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
        ],
      }

      workingMessages = [...workingMessages, toolUseMsg, toolResult]
    }
  }

  // ----------------------------------------------------------------------
  // Advisor mode — streaming
  // ----------------------------------------------------------------------

  private async dispatchAdvisorStream(
    rawBody: unknown,
    clientHeaders: Record<string, string | string[] | undefined>,
    clientSignal?: AbortSignal
  ): Promise<DispatchResult> {
    const initialMessages = extractMessages(rawBody) ?? []
    let workingMessages: AnthropicMessage[] = this.rewriteOrphanedAdvisorCalls(initialMessages)
    const path: Array<'flash' | 'pro'> = []
    const initialStatus = { value: 200 as number }
    const initialHeaders = { value: {} as Record<string, string> }

    const dispatcher = this

    const localAbort = new AbortController()
    const localSignal = localAbort.signal
    const onLocalAbort = () => {
      if (!localSignal.aborted) localAbort.abort(clientSignal?.reason)
    }
    if (clientSignal) {
      if (clientSignal.aborted) {
        localAbort.abort(clientSignal.reason)
      } else {
        clientSignal.addEventListener('abort', onLocalAbort, { once: true })
      }
    }

    let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null

    const passthrough = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Use a shared index rewriter for the entire stream (all flash turns,
        // advisor separators, pro streams, etc.) — defined outside try so
        // the catch block can also use it.
        const rewriter = new ContentBlockIndexRewriter()
        rewriter.reset()
        try {
          let messageStartSent = false
          // ---- Forced advisor: pre-consultation (streaming) ----
          // Mirror of the non-stream path: fake an advisor tool_call, consult
          // pro, splice the result into history before the flash loop. The
          // streaming wrinkle: we must synthesize the client stream's
          // message_start ourselves (no flash first round has run yet), and
          // tell the first flash peek to swallow its own message_start.
          const forcedEnabledRules = resolveForceAdvisorRules(dispatcher.config.forceAdvisor)
          if (forcedEnabledRules) {
            const trigger = detectForcedAdvisor(workingMessages)
            if (trigger && isTriggerEnabled(trigger, forcedEnabledRules)) {
              path.push('pro')
              dispatcher.logger.info?.(`[escalate] forced advisor (${trigger.type}) — consulting pro: ${trigger.question}`)
              const forcedCall: NormalizedToolCall = {
                id: `forced_${randomUUID()}`,
                name: ADVISOR_TOOL_NAME,
                input: { question: trigger.question },
              }
              const advisorUserMsg = buildForcedAdvisorPromptByType(trigger.type, trigger.question)
              const proMessages: AnthropicMessage[] = [...workingMessages, advisorUserMsg]
              const proBody = dispatcher.buildProAdvisorBody(rawBody, proMessages)
              const proResp = await dispatcher.callUpstream(proBody, clientHeaders, localSignal)
              if (!proResp.ok || !proResp.body) {
                const errText = proResp.body ? await proResp.text().catch(() => '') : ''
                controller.enqueue(buildProtoMessageStart(dispatcher.config.flashModel))
                controller.enqueue(buildProtoProxyError(proResp.status, errText, dispatcher.config.proModel, rewriter))
                controller.close()
                return
              }
              controller.enqueue(buildProtoMessageStart(dispatcher.config.flashModel))
              messageStartSent = true
              controller.enqueue(buildProtoAdvisorBegin(trigger.question, dispatcher.config.proModel, rewriter))
              const proReader = proResp.body.getReader()
              currentReader = proReader
              const proResult = await dispatcher.streamProAsReasoning(proReader, controller, rewriter)
              currentReader = null
              // tool_result carries only pro's text, never its reasoning_content.
              // Pro's thinking was already streamed into the client think panel above;
              // forwarding it to flash too would pollute flash's own reasoning.
              const proContent = proResult.text
              dispatcher.logger.info?.(`[escalate] forced advisor pro response (content ${proResult.text.length}, thinking ${proResult.thinking.length} chars): ${proResult.text.slice(0, 200)}${proResult.text.length > 200 ? '...' : ''}`)
              controller.enqueue(buildProtoAdvisorEnd(dispatcher.config.proModel, rewriter))

              const toolResult = buildToolResultMessage(forcedCall.id, proContent)
              const assistantToolUse = buildAssistantToolUseMessage(forcedCall.id, forcedCall.name, JSON.stringify(forcedCall.input))
              // See non-stream path: an EMPTY thinking block satisfies the
              // DeepSeek reasoning_content constraint. Pro's analysis travels
              // only via the tool_result; putting it into flash's own reasoning
              // slot would leak the large model's framing and confuse identity.
              const forcedThinking = ''
              const toolUseMsg: AnthropicMessage = {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: forcedThinking },
                  ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
                ],
              }
              workingMessages = [...workingMessages, toolUseMsg, toolResult]
            }
          }
          // eslint-disable-next-line no-constant-condition
          let taskDoneTriggered = false
          while (true) {
            const isFirstFlashCall = path.length === 0
            path.push('flash')
            const flashBody = dispatcher.buildFlashAdvisorBody(rawBody, workingMessages)
            const flashResp = await dispatcher.callUpstream(flashBody, clientHeaders, localSignal)
            if (!flashResp.ok || !flashResp.body) {
              const errText = flashResp.body ? await flashResp.text().catch(() => '') : ''
              controller.enqueue(buildProtoProxyError(flashResp.status, errText, dispatcher.config.flashModel, rewriter))
              controller.close()
              return
            }
            initialStatus.value = flashResp.status
            initialHeaders.value = headersToRecord(flashResp.headers)

            const flashReader = flashResp.body.getReader()
            currentReader = flashReader
            // Determine whether task-done detection should be active in peek.
            // Only when forced is enabled AND task-done is allowed AND hasn't
            // already been triggered for this request.
            const enableTaskDoneDetect = !!(forcedEnabledRules &&
              isTriggerEnabled({ type: 'task-done', question: FORCE_ADVISOR_TASK_DONE_QUESTION }, forcedEnabledRules) &&
              !taskDoneTriggered)
            const peekResult = await dispatcher.peekAdvisorStream(controller, flashReader, rewriter, messageStartSent || !isFirstFlashCall, enableTaskDoneDetect)
            if (peekResult.outcome === 'passthrough') {
              currentReader = null
              controller.close()
              return
            }
            if (peekResult.outcome === 'error') {
              currentReader = null
              controller.close()
              return
            }

            // ---- task-done: flash answered without tools (streaming) ----
            // Rewrite flash's text into a thinking block, consult pro, and
            // retry flash. The text was NOT forwarded to the client yet
            // (peekAdvisorStream discarded its passthroughBytes).
            if (peekResult.outcome === 'task-done') {
              if (
                forcedEnabledRules &&
                isTriggerEnabled({ type: 'task-done', question: FORCE_ADVISOR_TASK_DONE_QUESTION }, forcedEnabledRules) &&
                !taskDoneTriggered
              ) {
                taskDoneTriggered = true
                const flashText = Array.isArray(peekResult.assistantMsg.content)
                  ? extractTextFromBlocks(peekResult.assistantMsg.content)
                  : (typeof peekResult.assistantMsg.content === 'string' ? peekResult.assistantMsg.content : '')
                if (flashText) {
                  controller.enqueue(buildThinkingBlockBytes(flashText, rewriter))
                }
                dispatcher.logger.info?.(`[escalate] forced advisor (task-done) — flash answered without tools (stream), consulting pro: ${FORCE_ADVISOR_TASK_DONE_QUESTION}`)
                const forcedCall: NormalizedToolCall = {
                  id: `forced_${randomUUID()}`,
                  name: ADVISOR_TOOL_NAME,
                  input: { question: FORCE_ADVISOR_TASK_DONE_QUESTION },
                }
                const advisorUserMsg = buildForcedAdvisorPromptByType('task-done', FORCE_ADVISOR_TASK_DONE_QUESTION)
                const flashAssistantMsg = peekResult.assistantMsg
                const proMessages: AnthropicMessage[] = [...workingMessages, flashAssistantMsg, advisorUserMsg]
                const proBody = dispatcher.buildProAdvisorBody(rawBody, proMessages)
                const proResp = await dispatcher.callUpstream(proBody, clientHeaders, localSignal)
                if (!proResp.ok || !proResp.body) {
                  const errText = proResp.body ? await proResp.text().catch(() => '') : ''
                  controller.enqueue(buildProtoProxyError(proResp.status, errText, dispatcher.config.proModel, rewriter))
                  controller.close()
                  return
                }
                controller.enqueue(buildProtoAdvisorBegin(FORCE_ADVISOR_TASK_DONE_QUESTION, dispatcher.config.proModel, rewriter))
                const proReader = proResp.body.getReader()
                currentReader = proReader
                const proResult = await dispatcher.streamProAsReasoning(proReader, controller, rewriter)
                currentReader = null
                // tool_result: pro text only, never pro's reasoning_content (see forced advisor above).
                const proContent = proResult.text
                dispatcher.logger.info?.(`[escalate] forced advisor task-done pro response (content ${proResult.text.length}, thinking ${proResult.thinking.length} chars): ${proResult.text.slice(0, 200)}${proResult.text.length > 200 ? '...' : ''}`)
                controller.enqueue(buildProtoAdvisorEnd(dispatcher.config.proModel, rewriter))

                const toolResult = buildToolResultMessage(forcedCall.id, proContent)
                const assistantToolUse = buildAssistantToolUseMessage(forcedCall.id, forcedCall.name, JSON.stringify(forcedCall.input))
                const forcedThinking = ''
                const toolUseMsg: AnthropicMessage = {
                  role: 'assistant',
                  content: [
                    { type: 'thinking', thinking: forcedThinking },
                    ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
                  ],
                }
                workingMessages = [...workingMessages, flashAssistantMsg, toolUseMsg, toolResult]
                path.push('pro')
                continue
              }
              currentReader = null
              controller.close()
              return
            }

            const assistantMsg = peekResult.assistantMsg
            const advisorCall = extractAdvisorToolCall(assistantMsg)
            if (!advisorCall) {
              currentReader = null
              controller.close()
              return
            }
            path.push('pro')
            dispatcher.logger.info?.(`[escalate] advisor tool call detected in stream (input: ${JSON.stringify(advisorCall.input).length} chars) — consulting pro`)

            const advisorQuestion = extractAdvisorQuestion(advisorCall)
            dispatcher.logger.info?.(`[escalate] advisor question: ${advisorQuestion ?? '(empty)'}`)

            const advisorUserMsg: AnthropicMessage | null = advisorQuestion
              ? buildAdvisorConsultPrompt(advisorQuestion)
              : null

            // Strip tool_use blocks before sending to pro.
            const textBlocks = Array.isArray(assistantMsg.content)
              ? assistantMsg.content.filter((b) => b.type !== 'tool_use')
              : []
            const hasContent2 = textBlocks.length > 0 &&
              textBlocks.some((b) => b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
            const assistantForPro2: AnthropicMessage | null = hasContent2
              ? { role: 'assistant', content: textBlocks }
              : null

            const proMessages: AnthropicMessage[] = [
              ...workingMessages,
              ...(assistantForPro2 ? [assistantForPro2] : []),
              ...(advisorUserMsg ? [advisorUserMsg] : []),
            ]

            const proBody = dispatcher.buildProAdvisorBody(rawBody, proMessages)
            const proResp = await dispatcher.callUpstream(proBody, clientHeaders, localSignal)
            if (!proResp.ok || !proResp.body) {
              const errText = proResp.body ? await proResp.text().catch(() => '') : ''
              controller.enqueue(buildProtoProxyError(proResp.status, errText, dispatcher.config.proModel, rewriter))
              controller.close()
              return
            }

            controller.enqueue(buildProtoAdvisorBegin(advisorQuestion ?? undefined, dispatcher.config.proModel, rewriter))
            const proReader = proResp.body.getReader()
            currentReader = proReader
            const proResult = await dispatcher.streamProAsReasoning(proReader, controller, rewriter)
            currentReader = null
            // tool_result: pro text only, never pro's reasoning_content (see forced advisor above).
            const proContent = proResult.text
            dispatcher.logger.info?.(`[escalate] pro response (content ${proResult.text.length}, thinking ${proResult.thinking.length} chars): ${proResult.text.slice(0, 200)}${proResult.text.length > 200 ? '...' : ''}`)
            controller.enqueue(buildProtoAdvisorEnd(dispatcher.config.proModel, rewriter))

            const toolResult: AnthropicMessage = buildToolResultMessage(advisorCall.id, proContent)

            // Build assistant tool_use message for advisor call.
            const assistantToolUse = buildAssistantToolUseMessage(
              advisorCall.id,
              advisorCall.name,
              JSON.stringify(advisorCall.input),
            )

            const allBlocks = Array.isArray(assistantMsg.content) ? assistantMsg.content : []
            const nonAdvisorTCs = allBlocks.filter(
              (b) => !(b.type === 'tool_use' && b.name === ADVISOR_TOOL_NAME),
            )
            const toolUseMsg: AnthropicMessage = {
              role: 'assistant',
              content: [
                ...nonAdvisorTCs,
                ...(Array.isArray(assistantToolUse.content) ? assistantToolUse.content : []),
              ],
            }

            workingMessages = [...workingMessages, toolUseMsg, toolResult]
          }
        } catch (err) {
          try {
            controller.enqueue(buildProtoProxyError(500, err instanceof Error ? err.message : String(err), dispatcher.config.flashModel, rewriter))
          } catch { /* noop */ }
          try { controller.close() } catch { /* noop */ }
        }
      },
      async cancel(reason) {
        if (!localSignal.aborted) localAbort.abort(reason)
        try { await currentReader?.cancel(reason) } catch { /* noop */ }
      },
    })

    return {
      finalModel: 'flash',
      reason: 'passthrough',
      path,
      status: initialStatus.value,
      headers: buildResponseHeaders(new Headers(initialHeaders.value), {}),
      body: passthrough,
      isStream: true,
    }
  }

  // ----------------------------------------------------------------------
  // Peek a flash SSE stream for an advisor tool call (Anthropic format)
  // ----------------------------------------------------------------------

  /**
   * Peek a flash SSE stream for an `advisor` tool call:
   *   - Forward `thinking_delta` immediately.
   *   - Accumulate `input_json_delta` across chunks for tool_use blocks.
   *   - Track `content_block_start` for tool_use blocks.
   *   - Track `message_delta` for `stop_reason === 'tool_use'`.
   *   - Detect advisor when both conditions met.
   *   - On advisor: cancel the reader and return the accumulated assistant message.
   *   - On natural stream end without advisor: return 'passthrough'.
   */
  private async peekAdvisorStream(
    controller: ReadableStreamDefaultController<Uint8Array>,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    rewriter: ContentBlockIndexRewriter,
    swallowMessageStart: boolean = false,
    enableTaskDoneDetection: boolean = false
  ): Promise<
    | { outcome: 'passthrough' }
    | { outcome: 'advisor'; assistantMsg: AnthropicMessage }
    | { outcome: 'task-done'; assistantMsg: AnthropicMessage }
    | { outcome: 'error' }
  > {
    rewriter.beginSubStream()
    const sseBuf = new SseLineBuffer()
    // Buffer bytes that haven't been forwarded yet (text_delta blocks,
    // content_block_start/stop for text/tool_use blocks, etc.)
    let passthroughBytes: Uint8Array | null = null
    let stopReason: string | null = null
    // Track tool_use blocks by index for input accumulation
    const toolUseInputs = new Map<number, { id: string; name: string; inputAcc: string }>()
    // Whether we're currently inside a text/tool_use block (buffering its events)
    let inTextBlock = false
    // Whether we're inside a message_delta / message_stop event sequence —
    // these must be fully buffered (event: + data: + blank lines) so they
    // can be discarded when advisor is detected, or forwarded atomically on
    // passthrough.
    let inTerminationEvent = false
    // Deferred event: line — we wait for the corresponding data: line to decide
    // whether to forward (thinking) or buffer (text/tool_use). This keeps
    // event: and data: paired in the output.
    let pendingEventLine: SseLine | null = null
    // Accumulated text from flash's pre-advisor text block. In the advisor
    // scenario (flash emits text THEN calls advisor), this text is a transition
    // phrase and must be rewritten into a thinking block instead of being
    // forwarded as final answer text.
    let pendingTextAcc: string[] = []
    let hasPendingTextBlock = false
    // Accumulated thinking from flash's thinking blocks (forwarded immediately
    // to the client, but also captured here so task-done can include it in the
    // assistant message sent to pro and flash retry. Without this, the retry
    // would lose flash's own reasoning context.)
    let pendingThinkingAcc: string[] = []

    const flushPendingEvent = (buffer: boolean) => {
      if (pendingEventLine !== null) {
        if (buffer) {
          passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(pendingEventLine, rewriter))
        } else {
          controller.enqueue(rewriteIndexInLine(pendingEventLine, rewriter))
        }
        pendingEventLine = null
      }
    }

    const flushPassthrough = () => {
      if (passthroughBytes !== null) {
        controller.enqueue(passthroughBytes)
        passthroughBytes = null
      }
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        // Check for advisor tool_use even when stop_reason is not 'tool_use'
        // (the model may have called advisor but also generated text).
        let hasAdvisorAtEnd = false
        for (const [, entry] of toolUseInputs) {
          if (entry.name === ADVISOR_TOOL_NAME) {
            hasAdvisorAtEnd = true
            break
          }
        }
        if (hasAdvisorAtEnd) {
          rewriter.restoreCheckpoint()
          // Build the assistant message from accumulated data
          const contentBlocks: AnthropicContentBlock[] = []
          const sorted = Array.from(toolUseInputs.entries()).sort(([a], [b]) => a - b)
          for (const [, entry] of sorted) {
            let parsedInput: unknown
            try { parsedInput = JSON.parse(entry.inputAcc) } catch { parsedInput = { raw: entry.inputAcc } }
            contentBlocks.push({ type: 'tool_use', id: entry.id, name: entry.name, input: parsedInput })
          }
          const assistantMsg: AnthropicMessage = { role: 'assistant', content: contentBlocks }
          try { await reader.cancel() } catch { /* noop */ }
          return { outcome: 'advisor', assistantMsg }
        }

        // ---- task-done: stream ended with no tool_use at all (just text ----
        // and/or thinking). The accumulated content has been buffered but NOT
        // forwarded to the client yet. We restore the checkpoint and return
        // the content so the dispatch loop can rewrite it into a thinking
        // block and consult pro before a flash retry.
        if (enableTaskDoneDetection && toolUseInputs.size === 0 && (hasPendingTextBlock || pendingThinkingAcc.length > 0)) {
          rewriter.restoreCheckpoint()
          passthroughBytes = null
          const contentBlocks: AnthropicContentBlock[] = []
          const thinkingText = pendingThinkingAcc.join('')
          if (thinkingText) {
            contentBlocks.push({ type: 'thinking', thinking: thinkingText })
          }
          const textText = pendingTextAcc.join('')
          if (textText) {
            contentBlocks.push({ type: 'text', text: textText })
          }
          const assistantMsg: AnthropicMessage = { role: 'assistant', content: contentBlocks }
          try { await reader.cancel() } catch { /* noop */ }
          return { outcome: 'task-done', assistantMsg }
        }
        // Discard any saved checkpoint — the buffered events are being
        // committed (forwarded), so the allocated indices are valid.
        rewriter.discardCheckpoint()
        flushPassthrough()
        return { outcome: 'passthrough' }
      }
      if (!value || value.length === 0) continue

      const { lines } = sseBuf.feed(value)
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li]

        if (!line.isData) {
          // content_block_* event: lines: only keep if immediately followed by
          // a data: line. Orphaned ones (no data: follows) are dropped entirely.
          if (line.isEvent && (
            line.eventType === 'content_block_start' ||
            line.eventType === 'content_block_delta' ||
            line.eventType === 'content_block_stop'
          )) {
            const nextLine = li + 1 < lines.length ? lines[li + 1] : null
            if (nextLine && nextLine.isData) {
              pendingEventLine = line
            } else {
              // Orphaned — silently drop
            }
            continue
          }

          // Swallow message_start event: line for intermediate sub-streams.
          if (swallowMessageStart && line.eventType === 'message_start') {
            continue
          }
          // Enter termination-event buffering for message_delta / message_stop.
          if (line.eventType === 'message_delta' || line.eventType === 'message_stop') {
            inTerminationEvent = true
          }
          if (inTextBlock || inTerminationEvent) {
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
            // A blank line (neither event nor data) ends the current event sequence
            if (!line.isEvent && !line.eventType) {
              inTerminationEvent = false
            }
          } else {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        if (!line.anthropicEvent) {
          flushPendingEvent(inTextBlock)
          if (inTextBlock) {
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          } else {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        const event = line.anthropicEvent

        // thinking_delta → forward immediately AND accumulate for task-done
        const thinkText = isThinkingDelta(line)
        if (thinkText !== undefined) {
          // If we were buffering a text block, flush it first.
          if (inTextBlock) {
            flushPassthrough()
            inTextBlock = false
          }
          flushPendingEvent(false)
          controller.enqueue(rewriteIndexInLine(line, rewriter))
          pendingThinkingAcc.push(thinkText)
          continue
        }

        // text_delta → buffer
        const txt = isTextDelta(line)
        if (txt !== undefined) {
          flushPendingEvent(true)
          inTextBlock = true
          hasPendingTextBlock = true
          pendingTextAcc.push(txt)
          passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          continue
        }

        // content_block_start
        if (event.type === 'content_block_start') {
          if (event.content_block.type === 'thinking') {
            // Thinking block — flush any buffered text and forward immediately.
            if (inTextBlock) {
              flushPassthrough()
              inTextBlock = false
            }
            // Flush pending event: line AFTER flushPassthrough so the event:
            // line stays in the right position relative to buffered content.
            flushPendingEvent(false)
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          } else if (event.content_block.type === 'tool_use') {
            // Tool_use block — start tracking input accumulation.
            // Treat like a text block for the purpose of event buffering
            // so event: lines don't leak when data: lines are buffered.
            if (inTextBlock) {
              if (hasPendingTextBlock) {
                // advisor 场景：flash 先输出 text 再调 advisor —— text 是过渡语，
                // 重写为 thinking block（出现在客户端思考面板，而非最终回答）。
                rewriter.restoreCheckpoint()
                passthroughBytes = null
                const thinkingText = pendingTextAcc.join('')
                if (thinkingText.length > 0) {
                  controller.enqueue(buildThinkingBlockBytes(thinkingText, rewriter))
                }
                pendingTextAcc = []
                hasPendingTextBlock = false
              } else {
                flushPassthrough()
              }
              inTextBlock = false
            }
            // Flush pending event: line AFTER any early flushPassthrough,
            // so it stays in the same buffer as the data: line below.
            flushPendingEvent(true)
            inTextBlock = true
            const idx = event.index
            const block = event.content_block
            // Save a checkpoint before the first tool_use block so we can
            // roll back its indices if advisor is detected and the buffered
            // events are discarded.
            if (toolUseInputs.size === 0) {
              rewriter.saveCheckpoint()
            }
            if (!toolUseInputs.has(idx)) {
              toolUseInputs.set(idx, { id: block.id ?? '', name: block.name ?? '', inputAcc: '' })
            }
            // Buffer this line — it will be flushed on passthrough.
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          } else {
            // text block start — flash 第一轮的 text。在 advisor 场景下这是
            // 过渡语（flash 先说话再调 advisor），需重写为 thinking；在
            // passthrough 场景下是最终答案，原样输出。保存 checkpoint 以便
            // advisor 场景回滚 index 后重写为单个 thinking block。
            rewriter.saveCheckpoint()
            flushPendingEvent(true)
            inTextBlock = true
            hasPendingTextBlock = true
            pendingTextAcc = []
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // content_block_delta for input_json_delta
        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'input_json_delta' && event.delta.partial_json) {
            flushPendingEvent(true)
            const existing = toolUseInputs.get(event.index) ?? { id: '', name: '', inputAcc: '' }
            existing.inputAcc += event.delta.partial_json
            toolUseInputs.set(event.index, existing)
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
            continue
          }
          // Other deltas (text_delta, thinking_delta handled above, signature_delta)
          flushPendingEvent(inTextBlock)
          if (inTextBlock) {
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          } else {
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // content_block_stop
        if (event.type === 'content_block_stop') {
          flushPendingEvent(inTextBlock)
          if (inTextBlock) {
            // Text block or tool_use block — buffer (keep inTextBlock true
            // so the trailing blank separator is also buffered, not forwarded).
            passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          } else {
            // Thinking block — forward immediately.
            controller.enqueue(rewriteIndexInLine(line, rewriter))
          }
          continue
        }

        // message_delta — capture stop_reason AND buffer bytes (forwarded on passthrough;
        // swallowed when advisor is detected because reader is cancelled). Also enter
        // termination-event mode so the preceding event: line and trailing blank line
        // are buffered too.
        if (event.type === 'message_delta') {
          flushPendingEvent(true)
          inTerminationEvent = true
          stopReason = event.delta.stop_reason
          passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          continue
        }

        // message_stop — buffer bytes; same termination-event handling as above.
        if (event.type === 'message_stop') {
          flushPendingEvent(true)
          inTerminationEvent = true
          passthroughBytes = concatBytes(passthroughBytes, rewriteIndexInLine(line, rewriter))
          continue
        }

        // message_start — forward (or swallow entirely for intermediate sub-streams
        // like the flash retry after advisor consultation)
        if (event.type === 'message_start') {
          if (swallowMessageStart) {
            continue // swallow — don't buffer, don't forward
          }
          controller.enqueue(rewriteIndexInLine(line, rewriter))
          continue
        }

        // ping etc.
        controller.enqueue(rewriteIndexInLine(line, rewriter))
      }

      // Check advisor detection condition
      if (stopReason === 'tool_use') {
        // Re-evaluate: check if ANY accumulated tool_use block is named 'advisor'
        let hasAdvisor = false
        for (const [, entry] of toolUseInputs) {
          if (entry.name === ADVISOR_TOOL_NAME) {
            hasAdvisor = true
            break
          }
        }
        if (hasAdvisor && stopReason === 'tool_use') {
          // Roll back the index counter — the tool_use block events were
          // buffered and will be discarded; their allocated indices should
          // not leave a gap in the client-visible sequence.
          rewriter.restoreCheckpoint()
          // Build the assistant message from accumulated data
          const contentBlocks: AnthropicContentBlock[] = []
          // Sort by index to maintain order
          const sorted = Array.from(toolUseInputs.entries()).sort(([a], [b]) => a - b)
          for (const [, entry] of sorted) {
            let parsedInput: unknown
            try {
              parsedInput = JSON.parse(entry.inputAcc)
            } catch {
              parsedInput = { raw: entry.inputAcc }
            }
            contentBlocks.push({
              type: 'tool_use',
              id: entry.id,
              name: entry.name,
              input: parsedInput,
            })
          }

          const assistantMsg: AnthropicMessage = {
            role: 'assistant',
            content: contentBlocks,
          }
          try { await reader.cancel() } catch { /* noop */ }
          return { outcome: 'advisor', assistantMsg }
        }
      }
    }
  }

  // ----------------------------------------------------------------------
  // Stream pro's response as reasoning (Anthropic format)
  // ----------------------------------------------------------------------

  /**
   * Stream pro's response into the controller's think panel. Pro is consulted
   * as a passive advisor — both thinking_delta AND text_delta are rewritten
   * into the thinking content block stream.
   *
   * Returns pro's thinking and text separately. Callers that need a single
   * concatenated string (for a tool_result) can recombine them; callers that
   * need the thinking verbatim (e.g. to attach a reasoning_content block to a
   * fabricated assistant message for DeepSeek-style reasoning models) can use
   * the `thinking` field directly.
   */
  private async streamProAsReasoning(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    controller: ReadableStreamDefaultController<Uint8Array>,
    rewriter: ContentBlockIndexRewriter
  ): Promise<{ text: string; thinking: string }> {
    rewriter.beginSubStream()
    const sseBuf = new SseLineBuffer()
    let thinkingAcc = ''
    let contentAcc = ''
    // When true we swallow all lines (event: + data: + blank) until the blank
    // line separator that terminates the current SSE event. This ensures
    // message_delta / message_stop / message_start from the pro sub-stream
    // are completely invisible to the client.
    let swallowing = false
    // Indices of pro content blocks of type `tool_use` (e.g. the dummy
    // `finish` tool_call). These must NOT leak into the client stream — we
    // swallow their content_block_start/delta/stop events entirely.
    const toolUseIndices = new Set<number>()

    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        return { text: contentAcc, thinking: thinkingAcc }
      }
      if (!value || value.length === 0) continue
      const { lines } = sseBuf.feed(value)
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li]
        // Drop orphaned content_block event: lines (no following data:).
        if (isOrphanedContentBlockEvent(lines, li)) continue
        // Drop event: lines whose data: belongs to a pro tool_use block (e.g.
        // the dummy `finish` tool_call). Without this the event: line is
        // forwarded bare (its data: is swallowed later) and the client sees an
        // event with no data.
        if (isToolUseContentBlockEvent(lines, li, toolUseIndices)) continue
        // Pro sub-stream's message_stop / message_delta / message_start must NOT
        // be forwarded to the client — they would terminate the client stream
        // prematurely or confuse it with duplicate message_start events.
        if (line.anthropicEvent) {
          const event = line.anthropicEvent

          if (event.type === 'message_stop' || event.type === 'message_delta' || event.type === 'message_start') {
            swallowing = true
            continue // swallow the data: line
          }

          if (event.type === 'content_block_delta') {
            if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
              thinkingAcc += event.delta.thinking
              controller.enqueue(rewriteIndexInLine(line, rewriter))
              continue
            }
            if (event.delta.type === 'text_delta' && event.delta.text) {
              contentAcc += event.delta.text
              // Rewrite text → thinking (appear in think panel).
              const rewrittenPayload = JSON.stringify({
                type: 'content_block_delta',
                index: rewriter.rewriteBlockIndex(event.index, false),
                delta: { type: 'thinking_delta', thinking: event.delta.text },
              })
              controller.enqueue(Buffer.from(`data: ${rewrittenPayload}\n`, 'utf-8'))
              continue
            }
          }

          // pro 的 text block → 重写为客户端 thinking block（type: text → thinking）
          if (event.type === 'content_block_start' && event.content_block.type === 'text') {
            const rewrittenPayload = JSON.stringify({
              type: 'content_block_start',
              index: rewriter.rewriteBlockIndex(event.index, true),
              content_block: { type: 'thinking', thinking: '' },
            })
            controller.enqueue(Buffer.from(`data: ${rewrittenPayload}\n`, 'utf-8'))
            continue
          }

          // pro's tool_use blocks (e.g. the dummy `finish` tool_call) must
          // NOT leak to the client stream. Swallow the whole block: its
          // content_block_start, content_block_delta (input_json_delta), and
          // content_block_stop.
          if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
            toolUseIndices.add(event.index)
            swallowing = true
            continue
          }
          if (
            (event.type === 'content_block_delta' || event.type === 'content_block_stop') &&
            toolUseIndices.has(event.index)
          ) {
            if (event.type === 'content_block_stop') toolUseIndices.delete(event.index)
            swallowing = true
            continue
          }
        }

        // Swallow event: lines and blank lines that belong to swallowed events.
        if (line.eventType === 'message_delta' || line.eventType === 'message_stop' || line.eventType === 'message_start') {
          swallowing = true
          continue
        }
        if (swallowing) {
          // Blank line (neither data nor event) terminates the swallowed event.
          if (!line.isData && !line.isEvent) {
            swallowing = false
          }
          continue
        }

        // Forward all other lines (event:, blank lines, content_block_start/stop, etc.)
        // but rewrite content_block indices.
        if (rewriter && line.anthropicEvent) {
          controller.enqueue(rewriteIndexInLine(line, rewriter))
        } else {
          controller.enqueue(line.bytes)
        }
      }
    }
  }

  /**
   * Stream pro's response in task-done mode: rewrite pro's thinking_delta AND
   * text_delta as text_delta appended to a single client text block (so the
   * text panel shows a continuous flash-answer + pro-reanswer narrative).
   * Pro's tool_use blocks pass through transparently as independent blocks
   * (the text block is closed before the first tool_use, then tool_use
   * start/delta/stop are forwarded with index rewriting).
   *
   * The caller opens the text block (content_block_start) and emits the forced
   * marker delta BEFORE calling. This method closes the text block (if still
   * open) and emits message_delta + message_stop on stream end.
   *
   * Implementation: ALL pro `event:` lines are skipped; each forwarded event
   * is re-synthesized as a complete SSE frame to avoid orphan event: lines.
   */
  private async streamProAsTextWithTools(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    controller: ReadableStreamDefaultController<Uint8Array>,
    textBlockIndex: number,
    rewriter: ContentBlockIndexRewriter,
  ): Promise<void> {
    rewriter.beginSubStream()
    const sseBuf = new SseLineBuffer()
    let textBlockOpen = true
    let proStopReason: string | undefined
    let currentBlockType: 'thinking' | 'text' | null = null
    const toolUseOrigIndices = new Set<number>()

    const emit = (eventType: string, data: unknown): void => {
      controller.enqueue(Buffer.from(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`, 'utf-8'))
    }
    const closeTextBlock = (): void => {
      if (textBlockOpen) {
        emit('content_block_stop', { type: 'content_block_stop', index: textBlockIndex })
        textBlockOpen = false
      }
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        closeTextBlock()
        const sr = proStopReason ?? 'end_turn'
        emit('message_delta', { type: 'message_delta', delta: { stop_reason: sr, stop_sequence: null }, usage: { output_tokens: 0 } })
        emit('message_stop', { type: 'message_stop' })
        return
      }
      if (!value || value.length === 0) continue
      const { lines } = sseBuf.feed(value)
      for (const line of lines) {
        // Skip ALL event: lines — we synthesize our own SSE framing.
        if (line.isEvent) continue
        if (!line.isData || !line.anthropicEvent) continue
        const event = line.anthropicEvent

        // Message lifecycle → swallow, capture stopReason
        if (event.type === 'message_start' || event.type === 'message_stop') continue
        if (event.type === 'message_delta') {
          const sr = (event as { delta?: { stop_reason?: string } }).delta?.stop_reason
          if (sr) proStopReason = sr
          continue
        }

        // content_block_delta
        if (event.type === 'content_block_delta') {
          const dt = event.delta.type
          if (dt === 'thinking_delta') {
            const t = (event.delta as { thinking?: string }).thinking
            if (t && textBlockOpen) emit('content_block_delta', { type: 'content_block_delta', index: textBlockIndex, delta: { type: 'text_delta', text: t } })
            continue
          }
          if (dt === 'text_delta') {
            const t = (event.delta as { text?: string }).text
            if (t && textBlockOpen) emit('content_block_delta', { type: 'content_block_delta', index: textBlockIndex, delta: { type: 'text_delta', text: t } })
            continue
          }
          if (dt === 'input_json_delta') {
            // tool_use input → forward to the tool_use block
            const newIdx = rewriter.rewriteBlockIndex(event.index, false)
            emit('content_block_delta', { type: 'content_block_delta', index: newIdx, delta: event.delta })
            continue
          }
          // signature_delta etc → skip
          continue
        }

        // content_block_start
        if (event.type === 'content_block_start') {
          const cb = (event as ContentBlockStartEvent).content_block
          if (cb && typeof cb === 'object' && 'type' in cb && cb.type === 'tool_use') {
            closeTextBlock()
            toolUseOrigIndices.add(event.index)
            const newIdx = rewriter.rewriteBlockIndex(event.index, true)
            emit('content_block_start', { type: 'content_block_start', index: newIdx, content_block: cb })
            continue
          }
          // thinking/text start → swallow, but insert a separator when
          // switching block types so content doesn't run together.
          const blockType = cb && typeof cb === 'object' && 'type' in cb ? (cb.type as string) : null
          if (textBlockOpen && blockType === 'text' && currentBlockType === 'thinking') {
            emit('content_block_delta', { type: 'content_block_delta', index: textBlockIndex, delta: { type: 'text_delta', text: '\n\n--- [proxy: pro answering] ---\n\n' } })
          }
          if (blockType === 'thinking' || blockType === 'text') {
            currentBlockType = blockType as 'thinking' | 'text'
          }
          continue
        }

        // content_block_stop
        if (event.type === 'content_block_stop') {
          if (toolUseOrigIndices.has(event.index)) {
            const newIdx = rewriter.rewriteBlockIndex(event.index, false)
            emit('content_block_stop', { type: 'content_block_stop', index: newIdx })
            toolUseOrigIndices.delete(event.index)
          }
          // thinking/text stop → swallow
          continue
        }
        // ping etc → skip
      }
    }
  }

}

/** Build the singleton undici Pool for a given config. */
export function buildEscalatePool(apiBase: string, opts?: { connections?: number; keepAliveTimeout?: number }): Pool {
  const base = normalizeBase(apiBase)
  let origin = base
  const schemeEnd = base.indexOf('://')
  if (schemeEnd !== -1) {
    const afterScheme = base.slice(schemeEnd + 3)
    const slashIdx = afterScheme.indexOf('/')
    if (slashIdx !== -1) {
      origin = base.slice(0, schemeEnd + 3 + slashIdx)
    }
  }
  return new Pool(origin, {
    connections: opts?.connections ?? 4,
    pipelining: 1,
    keepAliveTimeout: opts?.keepAliveTimeout ?? 30_000,
  })
}

// Re-export for convenience.
export { normalizeBase, headersToRecord }
