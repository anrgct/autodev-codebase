/**
 * Unit tests for the dispatcher — uses a mocked fetch to assert behavior
 * without touching the network.
 *
 * All tests use the Anthropic Messages API format.
 *
 * Test scenarios:
 *   1. Non-stream: no escalation → return flash body + X-Escalated-To: flash
 *   2. Non-stream: with bare <<<NEEDS_PRO>>> → retry on pro, return pro body
 *   3. Non-stream: with reason marker → retry on pro + X-Escalation-Reason
 *   4. Non-stream: upstream error → pass through error + flash header
 *   5. Stream: no marker → passthrough (thinking + text)
 *   6. Stream: marker in flash → cancel flash, start pro stream
 *   7. Stream: marker reason → separator carries reason
 *   8. Stream: downgrade pro→flash → two separators
 *   9. Headers: forward x-api-key when no apiKey set
 *  10. Headers: override x-api-key when apiKey set
 *  11. Headers: strip hop-by-hop
 *  12. Body: inject flash contract (top-level `system` field)
 *  13. Body: inject pro contract
 *  14. Advisor non-stream: flash direct answer
 *  15. Advisor non-stream: intercept advisor tool_use, query pro
 *  16. Advisor non-stream: flash retry has tool_result
 *  17. Advisor non-stream: multiple advisor calls
 *  18. Advisor non-stream: orphaned tool_use rewrite
 *  19. Advisor stream: pass through no tool_use
 *  20. Advisor stream: intercept tool_use, inject pro
 *  21. Pro body has only the dummy finish tool
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EscalateDispatcher, detectForcedAdvisor, resolveForceAdvisorRules, isTriggerEnabled, isToolResultError } from '../dispatcher'
import type { ForcedAdvisorTrigger, ForcedAdvisorRuleName } from '../dispatcher'
import { stripAdvisorMarkersFromThinking, stripProxySwitchMarkersFromThinking, stripProxySwitchMarkersFromText, ADVISOR_CONSULT_TAG } from '../anthropic-protocol'
import type { AnthropicMessage, AnthropicContentBlock } from '../anthropic-protocol'
import type { EscalateConfig } from '../types'

const FLASH = 'deepseek-v4-flash'
const PRO = 'deepseek-v4-pro'

function makeConfig(overrides: Partial<EscalateConfig> = {}): EscalateConfig {
  return {
    mode: 'self-report',
    apiBase: 'https://api.example.com',
    apiKey: undefined,
    flashModel: FLASH,
    proModel: PRO,
    port: 8080,
    host: 'localhost',
    stickyProTtlMs: 0,
    thinkingBudget: 8000,
    maxTokens: 4096,
    forceAdvisor: false,
    ...overrides,
  }
}

/** Build a `Response`-shaped object for the mock fetch. */
function mkResponse(body: string | ReadableStream<Uint8Array>, opts: {
  status?: number
  headers?: Record<string, string>
} = {}): Response {
  const status = opts.status ?? 200
  const headers = new Headers(opts.headers ?? { 'content-type': 'application/json' })
  return new Response(typeof body === 'string' ? body : (body as ReadableStream), { status, headers })
}

interface CapturedCall {
  url: string
  init: { method?: string; headers?: Record<string, string>; body?: string }
}

/** Anthropic response helper for non-stream self-report tests. */
function anThrowResponse(text: string): string {
  return JSON.stringify({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    model: FLASH,
    usage: { input_tokens: 10, output_tokens: 5 },
  })
}

/** Anthropic response helper for non-stream advisor tool_use. */
function anThrowToolUse(name: string, input: Record<string, unknown>, id = 'call_abc', stopReason: string = 'tool_use'): string {
  return JSON.stringify({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'tool_use', id, name, input }],
    stop_reason: stopReason,
    stop_sequence: null,
    model: FLASH,
    usage: { input_tokens: 10, output_tokens: 5 },
  })
}

describe('EscalateDispatcher', () => {
  let captured: CapturedCall[]
  let fetchMock: ReturnType<typeof vi.fn>
  /** Queue of Response-like objects, each call to the mock pops one off. */
  let responseQueue: Response[]

  beforeEach(() => {
    captured = []
    responseQueue = []
    fetchMock = vi.fn(async (...args: unknown[]) => {
      const url = args[0] as string | URL | Request
      const init = args[1] as { method?: string; headers?: Headers | Record<string, string>; body?: string } | undefined
      const urlStr = typeof url === 'string' ? url : (url instanceof URL ? url.toString() : (url as Request).url)
      const headersObj: Record<string, string> = {}
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => { headersObj[k] = v })
        } else {
          Object.assign(headersObj, init.headers)
        }
      }
      captured.push({ url: urlStr, init: { ...(init ?? {}), headers: headersObj } })
      const next = responseQueue.shift()
      if (!next) throw new Error(`Mock fetch called with no queued response (call #${captured.length})`)
      return next
    })
  })

  /** Convenience: enqueue a response for the next mock call. */
  function queueResponse(body: string | ReadableStream<Uint8Array>, opts?: { status?: number; headers?: Record<string, string> }): void {
    responseQueue.push(mkResponse(body, opts))
  }

  // --------------------------------------------------------------------
  // Non-streaming path
  // --------------------------------------------------------------------
  describe('non-streaming', () => {
    it('returns the flash body unchanged when no marker is present', async () => {
      queueResponse('Hello there!')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'hi' }] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('non-stream')
      expect(out.status).toBe(200)
      expect(out.isStream).toBe(false)
      expect((out.body as Buffer).toString('utf-8')).toBe('Hello there!')
      expect(out.headers['x-escalated-to']).toBe('flash')
      expect(captured).toHaveLength(1)
      expect(captured[0].url).toBe('https://api.example.com/v1/messages')
    })

    it('retries on pro when the bare marker is present in the flash body', async () => {
      const flashBody = anThrowResponse('<<<NEEDS_PRO>>>\nThis task requires deeper reasoning.')
      const proBody = 'OK, here is the deeper answer.'
      queueResponse(flashBody)
      queueResponse(proBody)

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.finalModel).toBe('pro')
      expect(out.reason).toBe('self-report')
      expect((out.body as Buffer).toString('utf-8')).toBe(proBody)
      expect(out.headers['x-escalated-to']).toBe('pro')
      expect(out.headers['x-escalated-from']).toBe('flash')
      expect(out.headers['x-escalation-reason']).toBe('self-report')
      expect(captured).toHaveLength(2)
      // Pro retry must NOT re-inject the contract (pro model needs no ladder).
      const proBodySent = JSON.parse(captured[1].init.body!)
      expect(proBodySent.model).toBe(PRO)
      // Flash body must have the contract injected and model forced to FLASH.
      const flashBodySent = JSON.parse(captured[0].init.body!)
      expect(flashBodySent.model).toBe(FLASH)
      // System is top-level Anthropic field, not messages[].role:'system'
      expect(flashBodySent.system).toContain('Tier switching instruction')
    })

    it('passes the marker reason through to the pro retry header', async () => {
      const reason = 'cross-file refactor across 6 modules'
      const flashBody = anThrowResponse(`<<<NEEDS_PRO: ${reason}>>>\nrest`)
      queueResponse(flashBody)
      queueResponse('pro answer')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.finalModel).toBe('pro')
      expect(out.headers['x-escalation-reason']).toBe(reason)
    })

    it('passes through upstream errors with X-Escalated-To: flash', async () => {
      queueResponse('upstream 500', { status: 500 })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.status).toBe(500)
      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('error')
      expect(out.headers['x-escalated-to']).toBe('flash')
    })
  })

  // --------------------------------------------------------------------
  // Streaming path
  // --------------------------------------------------------------------
  describe('streaming', () => {
    function mkSseStream(chunks: string[]): ReadableStream<Uint8Array> {
      const enc = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(enc.encode(c))
          controller.close()
        },
      })
    }

    /** Fully drain a ReadableStream to a string. */
    async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
      const reader = stream.getReader()
      const dec = new TextDecoder()
      let acc = ''
      for (let i = 0; i < 200; i++) {
        const { value, done } = await reader.read()
        if (done) break
        acc += dec.decode(value, { stream: true })
      }
      return acc
    }

    /** Parse Anthropic SSE text into {content, thinking} strings. */
    function parseSse(sseText: string): { content: string; thinking: string } {
      let content = ''
      let thinking = ''
      for (const line of sseText.split('\n')) {
        if (line.startsWith('event: ')) {
          // skip, we use data: lines only
        } else if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6))
            if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
              content += parsed.delta.text || ''
            } else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta') {
              thinking += parsed.delta.thinking || ''
            }
          } catch { /* ignore */ }
        }
      }
      return { content, thinking }
    }

    it('forwards thinking immediately and passes content through when no marker', async () => {
      const stream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"thinking..."}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" world"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(stream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      expect(out.isStream).toBe(true)
      // Streaming responses no longer carry X-Escalated-* headers.
      expect(out.headers['x-escalated-to']).toBeUndefined()

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)
      expect(thinking).toBe('thinking...')
      expect(content).toBe('Hello world')
      // No escalation → only one upstream call.
      expect(captured).toHaveLength(1)
    })

    it('escalates to pro and injects a separator into the reasoning stream', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<<<NEEDS_PRO>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"PRO ANSWER"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      expect(out.isStream).toBe(true)
      expect(out.headers['x-escalated-to']).toBeUndefined()

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)
      // Flash thinking forwarded to the client.
      expect(thinking).toContain('flash thinking')
      // Separator injected between the two tiers.
      expect(thinking).toContain('now on pro')
      expect(thinking).toContain('was flash')
      // Pro thinking forwarded.
      expect(thinking).toContain('pro thinking')
      // Pro answer (the marker is dropped, not forwarded as content).
      expect(content).toBe('PRO ANSWER')
      expect(content).not.toContain('<<<NEEDS_PRO>>>')
      // Two upstream calls: flash then pro.
      expect(captured).toHaveLength(2)
    })

    it('fuses flash + pro thinking into a SINGLE thinking content block (no split)', async () => {
      // Regression: previously flash thinking, the tier-switch marker, and pro
      // thinking opened THREE separate thinking blocks. Now they fuse into ONE.
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<<<NEEDS_PRO>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"PRO ANSWER"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})
      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)

      // Exactly ONE thinking content_block_start reaches the client.
      const thinkingStarts = (acc.match(/"type":"content_block_start","index":\d+,"content_block":\{"type":"thinking"/g) || []).length
      expect(thinkingStarts).toBe(1)

      // Every thinking_delta shares that same (single) index.
      const thinkingIdxs = [...acc.matchAll(/"type":"content_block_delta","index":(\d+),"delta":\{"type":"thinking_delta"/g)].map((m) => m[1])
      expect(thinkingIdxs.length).toBeGreaterThan(0)
      expect(new Set(thinkingIdxs).size).toBe(1)

      // All three reasoning fragments live inside the fused block.
      const { thinking, content } = parseSse(acc)
      expect(thinking).toContain('flash thinking')
      expect(thinking).toContain('now on pro')
      expect(thinking).toContain('pro thinking')
      expect(content).toBe('PRO ANSWER')
    })

    it('emits exactly one message_start and no orphan event: lines (real upstream shape)', async () => {
      // Real upstream streams include message_start/message_delta/message_stop
      // and pair every event: with a data: line. Regression (test4.log): pro's
      // message_start used to leak, and thinking-stop/text/thinking-start
      // event: lines used to appear orphaned (no data:) when their data: was
      // buffered or swallowed for fusion.
      const flashStream = mkSseStream([
        'event: message_start\ndata: {"type":"message_start","message":{"type":"message","model":"flash","usage":{"input_tokens":1,"output_tokens":0},"role":"assistant","id":"f1","content":[]}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<<<NEEDS_PRO>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: message_start\ndata: {"type":"message_start","message":{"type":"message","model":"pro","usage":{"input_tokens":1,"output_tokens":0},"role":"assistant","id":"p1","content":[]}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"PRO ANSWER"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})
      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)

      // Exactly ONE message_start (flash's); pro's message_start is swallowed.
      const messageStarts = (acc.match(/"type":"message_start"/g) || []).length
      expect(messageStarts).toBe(1)

      // No orphan event: lines — every content_block_* event: is immediately
      // followed by a data: line.
      const sseLines = acc.split('\n')
      let orphanCount = 0
      for (let i = 0; i < sseLines.length; i++) {
        if (/^event: content_block_(start|delta|stop)$/.test(sseLines[i])) {
          if (i + 1 >= sseLines.length || !sseLines[i + 1].startsWith('data: ')) {
            orphanCount++
          }
        }
      }
      expect(orphanCount).toBe(0)

      // Still a single fused thinking block with all three fragments.
      const thinkingStarts = (acc.match(/"type":"content_block_start","index":\d+,"content_block":\{"type":"thinking"/g) || []).length
      expect(thinkingStarts).toBe(1)
      const { thinking } = parseSse(acc)
      expect(thinking).toContain('flash thinking')
      expect(thinking).toContain('now on pro')
      expect(thinking).toContain('pro thinking')
    })

    it('carries the marker reason into the separator text', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"<<<NEEDS_PRO: needs deep analysis>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pro answer"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { thinking } = parseSse(acc)
      // The separator carries the upgrade reason.
      expect(thinking).toContain('needs deep analysis')
    })

    it('downgrades pro → flash with a second separator and no marker leak', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"<<<NEEDS_PRO>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<<<NEEDS_FLASH>>>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"FLASH REUSED"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      expect(out.isStream).toBe(true)

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)
      // Both separators present.
      expect(thinking).toContain('now on pro')
      expect(thinking).toContain('now on flash')
      // Pro thinking forwarded in between.
      expect(thinking).toContain('pro thinking')
      // Final content from flash retry.
      expect(content).toBe('FLASH REUSED')
      // No markers leak into content.
      expect(content).not.toContain('<<<NEEDS_PRO>>>')
      expect(content).not.toContain('<<<NEEDS_FLASH>>>')
      // Three calls: flash → pro → flash retry.
      expect(captured).toHaveLength(3)
    })

    it('does not hang on non-marker content starting with < (e.g. <html>)', async () => {
      // detectMarkerPrefix must rule this out on the very first chunk.
      const stream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"<html>hello</html>"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(stream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content } = parseSse(acc)
      expect(content).toBe('<html>hello</html>')
      expect(captured).toHaveLength(1)
    })

    it('passes through upstream errors as non-stream bodies with the flash header', async () => {
      queueResponse('upstream 500', { status: 500 })

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      expect(out.status).toBe(500)
      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('error')
      expect(out.isStream).toBe(false)
      expect(out.headers['x-escalated-to']).toBe('flash')
    })
  })

  // --------------------------------------------------------------------
  // Header & body construction
  // --------------------------------------------------------------------
  describe('header & body construction', () => {
    it('forwards the client x-api-key header when no apiKey is set', async () => {
      queueResponse('hi')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: [] }, false, { 'x-api-key': 'client-key' })

      const headers = captured[0].init.headers!
      expect(headers['x-api-key']).toBe('client-key')
    })

    it('overrides the client x-api-key when apiKey is set', async () => {
      queueResponse('hi')

      const d = new EscalateDispatcher({
        config: makeConfig({ apiKey: 'server-key' }),
        fetchImpl: fetchMock as never,
      })
      await d.dispatch({ messages: [] }, false, { 'x-api-key': 'client-key' })

      const headers = captured[0].init.headers!
      expect(headers['x-api-key']).toBe('server-key')
    })

    it('strips hop-by-hop headers from the client', async () => {
      queueResponse('hi')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: [] }, false, {
        'connection': 'keep-alive',
        'host': 'evil.example.com',
        'transfer-encoding': 'chunked',
        'x-custom': 'keep-me',
      } as Record<string, string>)

      const headers = captured[0].init.headers!
      expect(headers['connection']).toBeUndefined()
      expect(headers['host']).toBeUndefined()
      expect(headers['transfer-encoding']).toBeUndefined()
      expect(headers['x-custom']).toBe('keep-me')
    })

    it('forces the model field to the flash ID and injects the contract into system', async () => {
      queueResponse('hi')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const body = {
        model: 'something-else',
        system: 'You are helpful.',
        messages: [{ role: 'user', content: 'q' }],
      }
      await d.dispatch(body, false, {})

      const sentBody = JSON.parse(captured[0].init.body!)
      expect(sentBody.model).toBe(FLASH)
      // System is top-level Anthropic field
      expect(sentBody.system).toContain('You are helpful.')
      expect(sentBody.system).toContain('Tier switching instruction')
    })

    it('self-report mode: strips tier-switch markers from replayed assistant history', async () => {
      // Regression: when a client replays a prior assistant turn, the thinking
      // block may carry the proxy's `--- [proxy: ...] ---` annotation. It must
      // vanish before the body reaches the upstream, otherwise the model sees
      // it echoed and mimics the marker in its own output.
      queueResponse('answer')
      const history: AnthropicMessage[] = [
        {
          role: 'assistant',
          content: [{
            type: 'thinking',
            thinking: `--- [proxy: now on pro (was flash; ambiguous)] ---\nreal reasoning`,
          }],
        },
        { role: 'user', content: 'follow up' },
      ]

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: history }, false, {})

      const sent = JSON.parse(captured[0].init.body!)
      const thinking = sent.messages[0].content.find((b: AnthropicContentBlock) => b.type === 'thinking').thinking
      expect(thinking).not.toContain('[proxy')
      expect(thinking).toContain('real reasoning')
    })

    it('history stripping is mode-specific: each mode strips only its own markers', async () => {
      // The two modes inject disjoint markers, so each strips only its own.
      // self-report must NOT strip <proxy-advisor-consult>; advisor must NOT
      // strip `--- [proxy: ...] ---`.
      const TAG = ADVISOR_CONSULT_TAG
      const history: AnthropicMessage[] = [
        {
          role: 'assistant',
          content: [{
            type: 'thinking',
            thinking:
              `--- [proxy: now on pro (was flash)] ---\n` +
              `<${TAG} question="q">pro leak</${TAG}> real reasoning`,
          }],
        },
        { role: 'user', content: 'follow up' },
      ]

      // self-report: tier-switch line stripped, advisor tag LEFT INTACT.
      queueResponse('answer')
      const dSelf = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      await dSelf.dispatch({ messages: history }, false, {})
      const thinkingSelf = JSON.parse(captured[0].init.body!).messages[0].content
        .find((b: AnthropicContentBlock) => b.type === 'thinking').thinking
      expect(thinkingSelf).not.toContain('[proxy')
      expect(thinkingSelf).toContain(TAG)

      // advisor: advisor tag stripped, tier-switch line LEFT INTACT.
      queueResponse('answer')
      const dAdvisor = new EscalateDispatcher({ config: makeConfig({ mode: 'advisor' }), fetchImpl: fetchMock as never })
      await dAdvisor.dispatch({ messages: history }, false, {})
      const thinkingAdvisor = JSON.parse(captured[captured.length - 1].init.body!).messages[0].content
        .find((b: AnthropicContentBlock) => b.type === 'thinking').thinking
      expect(thinkingAdvisor).not.toContain(TAG)
      expect(thinkingAdvisor).toContain('[proxy:')
    })

    it('injects the pro-side contract on the pro retry (teaches downgrade)', async () => {
      queueResponse(anThrowResponse('<<<NEEDS_PRO>>>\nrest'))
      queueResponse('pro')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const body = {
        model: 'auto',
        system: 'Hi',
        messages: [{ role: 'user', content: 'q' }],
      }
      await d.dispatch(body, false, {})

      expect(captured).toHaveLength(2)
      const proBody = JSON.parse(captured[1].init.body!)
      expect(proBody.model).toBe(PRO)
      // The pro retry now injects the pro-side contract (which mentions
      // `<<<NEEDS_FLASH>>>` so the pro model knows it can downgrade).
      expect(proBody.system).toContain('Tier switching instruction')
      expect(proBody.system).toContain('strong tier')
      expect(proBody.system).toContain('`<<<NEEDS_FLASH>>>`')
    })

    it('downgrades to flash when the pro response emits <<<NEEDS_FLASH>>> (non-stream)', async () => {
      const flashBody = anThrowResponse('<<<NEEDS_PRO>>>\nflash aborted')
      const proBody = anThrowResponse('<<<NEEDS_FLASH: trivial lookup>>>\npro aborted')
      const flashRetryBody = 'FLASH REUSED RESPONSE'
      queueResponse(flashBody)
      queueResponse(proBody)
      queueResponse(flashRetryBody)

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('downgrade')
      expect(out.path).toEqual(['flash', 'pro', 'flash'])
      expect((out.body as Buffer).toString('utf-8')).toBe(flashRetryBody)
      expect(out.headers['x-escalated-to']).toBe('flash')
      expect(out.headers['x-escalated-from']).toBe('pro')
      expect(out.headers['x-escalation-path']).toBe('flash->pro->flash')
      expect(out.headers['x-escalation-reason']).toBe('trivial lookup')
      // Three upstream calls: flash → pro → flash
      expect(captured).toHaveLength(3)
    })

    it('passes the downgrade reason through to the response header', async () => {
      const reason = 'simple typo fix; pro would over-engineer this'
      queueResponse(anThrowResponse('<<<NEEDS_PRO>>>\nrest'))
      queueResponse(anThrowResponse(`<<<NEEDS_FLASH: ${reason}>>>\nrest`))
      queueResponse('flash done')

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.headers['x-escalation-reason']).toBe(reason)
    })

    it('does not downgrade when the pro response is normal (no marker)', async () => {
      queueResponse(anThrowResponse('<<<NEEDS_PRO>>>\nrest'))
      queueResponse(anThrowResponse('PRO ANSWER — no marker, no downgrade'))

      const d = new EscalateDispatcher({ config: makeConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.finalModel).toBe('pro')
      expect(out.reason).toBe('self-report')
      expect(out.path).toEqual(['flash', 'pro'])
      expect(out.headers['x-escalation-path']).toBe('flash->pro')
      // Two calls: flash → pro (no third flash retry)
      expect(captured).toHaveLength(2)
    })
  })

  // --------------------------------------------------------------------
  // Advisor mode — non-streaming
  // --------------------------------------------------------------------
  describe('advisor mode (non-stream)', () => {
    function makeAdvisorConfig(overrides: Partial<EscalateConfig> = {}): EscalateConfig {
      return makeConfig({ mode: 'advisor', ...overrides })
    }

    it('passes through flash response when flash does not call advisor', async () => {
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'flash direct answer' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('non-stream')
      expect(out.path).toEqual(['flash'])
      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toBe('flash direct answer')
      expect(captured).toHaveLength(1)
    })

    it('injects the advisor tool definition on the flash call without modifying system', async () => {
      // The client's system message is the user's actual agent prompt
      // (e.g. "You are the Zed coding agent..."). We must NOT pollute it
      // with proxy internals like the advisor fragment or the self-report
      // tier contract. Advisor guidance lives entirely in the tool's
      // description.
      const clientSystemPrompt = 'You are a coding assistant. Be helpful.'
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'flash direct' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({
        messages: [
          { role: 'user', content: 'q' },
        ],
        system: clientSystemPrompt,
      }, false, {})

      const flashBody = JSON.parse(captured[0].init.body!)
      expect(flashBody.model).toBe(FLASH)
      const tools = flashBody.tools
      expect(Array.isArray(tools)).toBe(true)
      expect(tools.some((t: { name?: string }) => t.name === 'advisor')).toBe(true)
      // System prompt is the client's verbatim — no advisor fragment, no
      // self-report contract appended.
      expect(flashBody.system).toBe(clientSystemPrompt)
      expect(flashBody.system).not.toContain('[autodev-escalate-advisor]')
      expect(flashBody.system).not.toContain('Tier switching instruction')
      expect(flashBody.system).not.toContain('<<<NEEDS_PRO>>>')
      expect(flashBody.system).not.toContain('<<<NEEDS_FLASH>>>')
    })

    it('routes advisor tool call to pro and returns pro content as tool result', async () => {
      queueResponse(anThrowToolUse('advisor', { question: 'how to refactor X?' }))
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'PRO ANALYSIS: use strategy Y' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'synthesized final answer' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('advisor')
      expect(out.path).toEqual(['flash', 'pro', 'flash'])
      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toBe('synthesized final answer')
      expect(captured).toHaveLength(3)

      const proBody = JSON.parse(captured[1].init.body!)
      expect(proBody.model).toBe(PRO)
      // Pro is a passive advisor — only the dummy `finish` tool, no advisor
      // or client tools.
      expect(proBody.tools).toHaveLength(1)
      expect(proBody.tools[0].name).toBe('finish')
      expect(proBody.tool_choice).toBeUndefined()
      const proMessages = proBody.messages
      // The advisor question is surfaced as a user message appended after
      // the original conversation. Pro sees: original user msg + advisor
      // question as a standalone user message.
      expect(proMessages.length).toBe(2)
      expect(proMessages[0].role).toBe('user')
      expect(proMessages[0].content).toBe('q')
      expect(proMessages[1].role).toBe('user')
      expect(proMessages[1].content).toBe('[Advisor consultation — analyze and answer, do not repeat this prefix] how to refactor X?')

      // Advisor mode does NOT inject any system-prompt contract into pro's
      // request — advisor mode is fully decoupled from the self-report
      // `<<<NEEDS_PRO>>>` / `<<<NEEDS_FLASH>>>` markers, so pro should not
      // see explanations of markers it will never use. If the client supplied
      // a `system` message it carries through untouched.
      expect(proBody.system).toBeUndefined()
    })

    it('flash retry receives the tool result message and pro sees advisor question as user msg', async () => {
      queueResponse(anThrowToolUse('advisor', { question: 'q1' }, 'call_1'))
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'PRO ANSWER' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'final' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      const flashRetryBody = JSON.parse(captured[2].init.body!)
      const messages = flashRetryBody.messages
      const toolMsg = messages[messages.length - 1]
      expect(toolMsg.role).toBe('user')
      expect(Array.isArray(toolMsg.content)).toBe(true)
      expect(toolMsg.content[0].type).toBe('tool_result')
      expect(toolMsg.content[0].tool_use_id).toBe('call_1')
      expect(toolMsg.content[0].content).toBe('PRO ANSWER')

      // Verify pro received the advisor question as a user message
      const proBody = JSON.parse(captured[1].init.body!)
      const proMessages = proBody.messages
      const advisorUserMsg = proMessages.find((m: { role: string; content: string }) =>
        m.role === 'user' && typeof m.content === 'string' && m.content === '[Advisor consultation — analyze and answer, do not repeat this prefix] q1')
      expect(advisorUserMsg).toBeDefined()
    })

    it('handles multiple advisor calls sequentially via recursion', async () => {
      // Flash returns TWO advisor tool_use blocks in one response.
      // The dispatcher only processes the FIRST call per response; the
      // second is handled when flash retries and calls advisor again.
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_a', name: 'advisor', input: { question: 'question A' } },
          { type: 'tool_use', id: 'call_b', name: 'advisor', input: { question: 'question B' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      // Pro responds to call_a
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'PRO ANSWER A' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      // Flash retry — sees tool result for call_a, calls advisor for call_b
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_b', name: 'advisor', input: { question: 'question B' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      // Pro responds to call_b
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'PRO ANSWER B' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      // Flash final answer
      queueResponse(JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'synthesised from A and B' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      // flash → pro (call_a) → flash → pro (call_b) → flash
      expect(out.path).toEqual(['flash', 'pro', 'flash', 'pro', 'flash'])
      expect(captured).toHaveLength(5)

      // Verify sequential messages: each flash retry only has ONE tool result
      const retry1 = JSON.parse(captured[2].init.body!)
      const toolMsgs1 = retry1.messages.filter((m: { role: string, content?: any }) => m.role === 'user' && Array.isArray(m.content) && m.content[0]?.type === 'tool_result')
      expect(toolMsgs1).toHaveLength(1)
      expect(toolMsgs1[0].content[0].tool_use_id).toBe('call_a')

      const retry2 = JSON.parse(captured[4].init.body!)
      const toolMsgs2 = retry2.messages.filter((m: { role: string, content?: any }) => m.role === 'user' && Array.isArray(m.content) && m.content[0]?.type === 'tool_result')
      expect(toolMsgs2).toHaveLength(2)
      expect(toolMsgs2[0].content[0].tool_use_id).toBe('call_a')
      expect(toolMsgs2[1].content[0].tool_use_id).toBe('call_b')

      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toBe('synthesised from A and B')
    })

    it('handles recursion — flash calls advisor twice', async () => {
      // flash → advisor → pro → flash → advisor → pro → flash
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'advisor', input: { question: 'q1' } }],
        stop_reason: 'tool_use', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO 1' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO, usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_2', name: 'advisor', input: { question: 'q2' } }],
        stop_reason: 'tool_use', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO 2' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO, usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'DONE' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      expect(out.path).toEqual(['flash', 'pro', 'flash', 'pro', 'flash'])
      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toBe('DONE')
      expect(captured).toHaveLength(5)
    })

    it('returns error when flash upstream fails', async () => {
      queueResponse('upstream 500', { status: 500 })
      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})
      expect(out.status).toBe(500)
      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('error')
      expect(captured).toHaveLength(1)
    })

    it('returns error when pro upstream fails on advisor call', async () => {
      queueResponse(anThrowToolUse('advisor', { question: 'q' }, 'call_x'))
      queueResponse('pro 502', { status: 502 })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.status).toBe(502)
      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('advisor')
      expect(captured).toHaveLength(2)
    })

    it('passes through when flash emits tool calls but no advisor call', async () => {
      // Some other tool name — the proxy should NOT intercept.
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_other', name: 'some_other_tool', input: {} }],
        stop_reason: 'tool_use', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('non-stream')
      expect(captured).toHaveLength(1)
    })

    it('rewrites orphaned advisor tool_calls in history as user prompts (non-stream)', async () => {
      // Client re-sends a prior turn where flash already called advisor but
      // the tool result message is missing. The proxy must NOT forward the
      // orphaned tool_call to deepseek (which would 400), instead it should
      // rewrite the orphan into a user prompt that surfaces the question.
      //
      // Inbound messages (note: assistant tool_use WITHOUT a following tool
      // result — the bug scenario the user reported).
      const inboundMessages = [
        { role: 'user', content: 'this is a test of advisor' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'orphan_call_1',
            name: 'advisor',
            input: { question: 'please confirm advisor works' },
          }],
        },
      ]

      // Only one upstream call expected: flash. No pro fill — we don't invent
      // a fake pro response for an unanswered tool call.
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'flash direct answer' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: inboundMessages }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('non-stream')
      expect(captured).toHaveLength(1)

      // The flash request should NOT contain the orphaned assistant tool_use
      // — it should have been rewritten to a user message containing the
      // advisor question. This is what keeps deepseek from 400-ing.
      const flashBody = JSON.parse(captured[0].init.body!)
      const flashMessages = flashBody.messages
      const stillHasOrphanToolCall = flashMessages.some((m: { role: string; content?: Array<{ id?: string }> }) =>
        m.role === 'assistant' && Array.isArray(m.content) && m.content.some((c) => c.id === 'orphan_call_1'),
      )
      expect(stillHasOrphanToolCall).toBe(false)

      // The user prompt that surfaces the question must be present.
      const userPromptMsg = flashMessages.find((m: { role: string; content: string }) =>
        m.role === 'user' && typeof m.content === 'string' && m.content.includes('please confirm advisor works'),
      )
      expect(userPromptMsg).toBeDefined()
      expect(userPromptMsg!.content).toMatch(/Earlier you attempted to call the advisor tool/)
    })

    it('skips orphaned advisor calls that already have tool results', async () => {
      // Client sends a turn where flash already called advisor AND supplied
      // the tool result — proxy should NOT re-call pro for this one.
      const inboundMessages = [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use', id: 'already_done', name: 'advisor', input: {},
          }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'already_done', content: 'existing tool result' }],
        },
      ]

      // Expected: only one upstream call (flash), no orphan-fill.
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'flash final' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: inboundMessages }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('non-stream') // no advisor call made this turn
      expect(captured).toHaveLength(1) // just flash, no orphan-fill
    })

    // ══════════════════════════════════════════════════════════════════
    // VERIFY FIX: pro has no advisor/client tools (only dummy finish) → returns content → tool result has content
    //
    // buildProAdvisorBody() strips client tools and gives pro only the no-op
    // `finish` tool. Pro cannot call advisor. Pro sees user's question and
    // returns analysis as content, which the dispatcher puts into the tool
    // result for flash to synthesize.
    // ══════════════════════════════════════════════════════════════════
    it('pro returns content normally (no advisor tool → no tool_calls loop)', async () => {
      // Step 1: flash calls advisor
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_flash_1', name: 'advisor', input: { question: '测试advisor是否正常' } }],
        stop_reason: 'tool_use', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      // Step 2: pro returns content normally (no tools to call)
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO: advisor 工具正常工作，可以放心使用。' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      // Step 3: flash retry synthesises
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: '结合顾问分析：advisor 工具正常，可以开始你的任务。' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: '测试下advisor' }] }, false, {})

      // Flash retry body — tool_result must contain pro's analysis
      const flashRetryBody = JSON.parse(captured[2].init.body!)
      const toolResultMsg = flashRetryBody.messages[flashRetryBody.messages.length - 1]
      expect(toolResultMsg.role).toBe('user')
      expect(Array.isArray(toolResultMsg.content)).toBe(true)
      expect(toolResultMsg.content[0].type).toBe('tool_result')
      expect(toolResultMsg.content[0].content).toBe('PRO: advisor 工具正常工作，可以放心使用。')

      // Flash synthesises pro's analysis
      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toContain('顾问分析')

      // Pro body has only the dummy `finish` tool (no advisor/client tools)
      const proBody = JSON.parse(captured[1].init.body!)
      expect(proBody.model).toBe(PRO)
      expect(proBody.tools).toHaveLength(1)
      expect(proBody.tools[0].name).toBe('finish')
      expect(proBody.tool_choice).toBeUndefined()
    })

    it('pro returns text + finish tool_call → proxy ignores the tool_call, uses text as advice', async () => {
      // Step 1: flash calls advisor
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_flash_1', name: 'advisor', input: { question: '怎么重构' } }],
        stop_reason: 'tool_use', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      // Step 2: pro returns text AND a `finish` tool_call (agentic impulse).
      // The proxy must IGNORE the finish tool_call and take the text as advice.
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [
          { type: 'text', text: 'PRO: 重构建议是提取公共模块。' },
          { type: 'tool_use', id: 'toolu_finish', name: 'finish', input: { done: true } }
        ],
        stop_reason: 'tool_use', stop_sequence: null, model: PRO, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      // Step 3: flash retry synthesises
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: '综合：重构建议是提取公共模块。' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH, usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: [{ role: 'user', content: '怎么重构这个模块' }] }, false, {})

      // tool_result contains pro's TEXT only (finish tool_call ignored)
      const flashRetryBody = JSON.parse(captured[2].init.body!)
      const msgs = flashRetryBody.messages
      const toolResultMsg = msgs[msgs.length - 1]
      expect(toolResultMsg.content[0].type).toBe('tool_result')
      expect(toolResultMsg.content[0].content).toBe('PRO: 重构建议是提取公共模块。')
      // The `finish` tool_call must NOT leak into flash's message history
      const hasFinish = msgs.some((m: { content?: unknown[] }) =>
        Array.isArray(m.content) && m.content.some((b) => {
          const block = b as { type?: string; name?: string }
          return block.type === 'tool_use' && block.name === 'finish'
        }))
      expect(hasFinish).toBe(false)
    })
  })

  // --------------------------------------------------------------------
  // Advisor mode — streaming
  // --------------------------------------------------------------------
  describe('advisor mode (stream)', () => {
    function makeAdvisorConfig(overrides: Partial<EscalateConfig> = {}): EscalateConfig {
      return makeConfig({ mode: 'advisor', ...overrides })
    }

    function mkSseStream(chunks: string[]): ReadableStream<Uint8Array> {
      const enc = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(enc.encode(c))
          controller.close()
        },
      })
    }

    async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
      const reader = stream.getReader()
      const dec = new TextDecoder()
      let acc = ''
      for (let i = 0; i < 500; i++) {
        const { value, done } = await reader.read()
        if (done) break
        acc += dec.decode(value, { stream: true })
      }
      return acc
    }

    function parseSse(sseText: string): { content: string; thinking: string } {
      let content = ''
      let thinking = ''
      for (const line of sseText.split('\n')) {
        if (line.startsWith('event: ')) {
          // skip, we use data: lines only
        } else if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6))
            if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
              content += parsed.delta.text || ''
            } else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta') {
              thinking += parsed.delta.thinking || ''
            }
          } catch { /* ignore */ }
        }
      }
      return { content, thinking }
    }

    /**
     * Count `event:` lines that are NOT immediately followed by a `data:`
     * line. A correctly forwarded SSE stream pairs every `event:` with a
     * `data:`. This catches the regression where pro's tool_use `event:`
     * lines leaked to the client while their `data:` lines were swallowed,
     * leaving bare `event:` lines (seen by the user as events with no data).
     */
    function bareEventLineCount(acc: string): number {
      const lines = acc.split('\n').map(l => l.trim())
      let count = 0
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('event:')) {
          const next = lines[i + 1]
          if (!next || !next.startsWith('data:')) count++
        }
      }
      return count
    }

    it('passes through when flash stream has no advisor tool call', async () => {
      const stream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(stream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [], stream: true }, true, {})

      expect(out.isStream).toBe(true)
      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)
      expect(thinking).toBe('flash thinking')
      expect(content).toBe('Hello')
      expect(captured).toHaveLength(1)
    })

    it('intercepts advisor tool call, streams pro analysis into think panel, then pumps flash retry', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_x","name":"advisor","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"question\\":\\"q?\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro thinking"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"PRO ANSWER"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"FINAL"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})

      expect(out.isStream).toBe(true)
      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)

      // Flash thinking forwarded.
      expect(thinking).toContain('flash thinking')
      // Pro thinking + content are injected into the think panel.
      expect(thinking).toContain('pro thinking')
      expect(thinking).toContain('PRO ANSWER')
      // Advisor begin/end separators visible (XML sentinel tags).
      expect(thinking).toContain('<proxy-advisor-consult')
      expect(thinking).toContain('</proxy-advisor-consult>')
      // Final flash answer is the only content (pro's content was rewritten as thinking).
      expect(content).toBe('FINAL')
      expect(content).not.toContain('PRO ANSWER')

      // Flash retry's tool_result must contain only pro's text conclusion — never
      // pro's reasoning_content (which was streamed to the think panel above, not
      // forwarded to flash where it would pollute flash's own reasoning).
      const retryBody = JSON.parse(captured[2].init.body!)
      const retryToolResult = retryBody.messages
        .flatMap((m: { content?: unknown[] }) => (Array.isArray(m.content) ? m.content : []))
        .find((b: { type?: string }) => b.type === 'tool_result') as { content: string }
      expect(retryToolResult.content).toBe('PRO ANSWER')
      expect(retryToolResult.content).not.toContain('pro thinking')

      // pro 子流的 message_stop 绝不能转发给客户端 —— 否则客户端会
      // 误以为整个 SSE 流结束，丢失后续的 advisor end + flash retry 内容。
      // 只有 flash retry 的最终 message_stop 应出现，且必须在最后。
      const dataLines = acc.split('\n').map(l => l.trim()).filter(l => l.startsWith('data:'))
      const stopLines = dataLines.filter(l => {
        try { return JSON.parse(l.slice(5)).type === 'message_stop' } catch { return false }
      })
      expect(stopLines).toHaveLength(1)
      // Manual reverse search instead of findLastIndex (needs ES2023 lib).
      let lastStopIdx = -1
      for (let i = 0; i < dataLines.length; i++) {
        try {
          if (JSON.parse(dataLines[i].slice(5)).type === 'message_stop') lastStopIdx = i
        } catch { /* not a valid JSON data line */ }
      }
      expect(lastStopIdx).toBe(dataLines.length - 1)

      expect(captured).toHaveLength(3)
    })

    it('stream: pro finish tool_use block is swallowed, not leaked to client', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c1","name":"advisor","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      // pro returns text AND a `finish` tool_use block — the tool_use block
      // must be swallowed by streamProAsReasoning, never reaching the client.
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PRO ANALYSIS"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_f","name":"finish","input":{"done":true}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":""}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"FINAL"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)

      // pro's text analysis still reaches the think panel
      expect(thinking).toContain('PRO ANALYSIS')
      expect(content).toBe('FINAL')
      // The dummy `finish` tool_use block must NOT leak into the client stream
      expect(acc).not.toContain('finish')
      expect(acc).not.toContain('tool_use')
      // No bare `event:` lines — every forwarded event must carry its data.
      // (Regression guard: previously the tool_use event: lines were forwarded
      // while their data: lines were swallowed, leaving bare event: lines.)
      expect(bareEventLineCount(acc)).toBe(0)
    })

    it('stream: pro finish tool_use with multiple deltas never emits bare event: lines', async () => {
      // Focused regression test for the bare-event-line bug. pro emits a text
      // block followed by a `finish` tool_use block whose input JSON arrives
      // across multiple input_json_delta events. All tool_use event:/data:
      // lines (start + N deltas + stop) must be swallowed together — no
      // bare `event:` line may reach the client.
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c1","name":"advisor","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PRO"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_f","name":"finish","input":{"done":true}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"done\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"true}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ANS"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})

      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)

      expect(thinking).toContain('PRO')
      expect(content).toBe('ANS')
      expect(acc).not.toContain('finish')
      expect(acc).not.toContain('tool_use')
      // The core regression assertion: zero bare event: lines.
      expect(bareEventLineCount(acc)).toBe(0)
    })

    it('pro call has no tools and no tool_choice', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c1","name":"advisor","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"y"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})
      // The advisor stream dispatcher fires fetchMock calls from inside the stream's
      // start(); drain the stream so the side effects run.
      if (out.isStream) {
        const reader = (out.body as ReadableStream<Uint8Array>).getReader()
        while (true) {
          const { done } = await reader.read()
          if (done) break
        }
      }

      const proBody = JSON.parse(captured[1].init.body!)
      expect(proBody.model).toBe(PRO)
      // Pro is a passive advisor — only the dummy `finish` tool.
      expect(proBody.tools).toHaveLength(1)
      expect(proBody.tools[0].name).toBe('finish')
      expect(proBody.tool_choice).toBeUndefined()
      // Advisor question is surfaced as a user message
      const proMsgs = proBody.messages
      const advisorUserMsgs = proMsgs.filter((m: { role: string }) => m.role === 'user')
      expect(advisorUserMsgs.length).toBeGreaterThanOrEqual(1)
    })

    it('flash retry receives the tool result message in messages', async () => {
      const flashStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c1","name":"advisor","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const proStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PRO CONTENT"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashRetryStream = mkSseStream([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"final"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashRetryStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeAdvisorConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})
      if (out.isStream) {
        const reader = (out.body as ReadableStream<Uint8Array>).getReader()
        while (true) {
          const { done } = await reader.read()
          if (done) break
        }
      }

      const flashRetryBody = JSON.parse(captured[2].init.body!)
      const messages = flashRetryBody.messages
      const toolMsg = messages[messages.length - 1]
      expect(toolMsg.role).toBe('user')
      expect(Array.isArray(toolMsg.content)).toBe(true)
      expect(toolMsg.content[0].type).toBe('tool_result')
      expect(toolMsg.content[0].tool_use_id).toBe('c1')
      expect(toolMsg.content[0].content).toBe('PRO CONTENT')
    })
  })

  // --------------------------------------------------------------------
  // isToolResultError — heuristic error detection for tool_result blocks
  // --------------------------------------------------------------------
  describe('isToolResultError (pure)', () => {
    // helper: build a tool_result block with string content
    const tr = (content: unknown, is_error?: boolean): AnthropicContentBlock =>
      ({ type: 'tool_result', tool_use_id: 't1', content, is_error }) as never

    it('is_error === true', () => {
      expect(isToolResultError(tr('boom', true))).toBe(true)
    })

    it('plain text starting with "Error:"', () => {
      expect(isToolResultError(tr('Error: file not found'))).toBe(true)
    })

    it('plain text starting with "err:" (case-insensitive)', () => {
      expect(isToolResultError(tr('err: something failed'))).toBe(true)
    })

    it('plain text containing <error> tag', () => {
      expect(isToolResultError(tr('result: <error>nope</error>'))).toBe(true)
    })

    it('JSON-wrapped search tool error with non-empty error field (real newapi payload)', () => {
      // Real payload from a search_files tool whose error is wrapped in JSON,
      // converted OpenAI→Anthropic by newapi (no is_error flag survives).
      const payload = '{"total_count": 0, "error": "Search failed: rg: regex parse error:\\n    (?:*.py)\\n       ^\\nerror: repetition operator missing expression"}'
      expect(isToolResultError(tr(payload))).toBe(true)
    })

    it('JSON {error: "..."} with leading whitespace', () => {
      expect(isToolResultError(tr('   {"error":"no results"}'))).toBe(true)
    })

    it('JSON {isError: true}', () => {
      expect(isToolResultError(tr('{"isError":true}'))).toBe(true)
    })

    // --- false-positive guards ---
    it('JSON {error_count: 0} (no `error` field) → not an error', () => {
      expect(isToolResultError(tr('{"error_count":0,"results":[]}'))).toBe(false)
    })

    it('JSON {error: null} → not an error', () => {
      expect(isToolResultError(tr('{"error":null}'))).toBe(false)
    })

    it('JSON {error: ""} (empty string) → not an error', () => {
      expect(isToolResultError(tr('{"error":""}'))).toBe(false)
    })

    it('JSON normal result without error field → not an error', () => {
      expect(isToolResultError(tr('{"results":[{"path":"a.ts"}],"count":1}'))).toBe(false)
    })

    it('plain text normal result → not an error', () => {
      expect(isToolResultError(tr('found 3 matches'))).toBe(false)
    })

    it('starts with { but invalid JSON → not an error (no throw)', () => {
      expect(isToolResultError(tr('{not valid json'))).toBe(false)
    })

    it('array content (non-string) without is_error → not an error', () => {
      expect(isToolResultError(tr([{ type: 'text', text: 'ok' }]))).toBe(false)
    })
  })

  // --------------------------------------------------------------------
  // Forced advisor (forceAdvisor: true) — deterministic pre-consultation
  // --------------------------------------------------------------------
  describe('forced advisor trigger detection (pure)', () => {
    it('user-turn: trailing user message with string content', () => {
      const trigger = detectForcedAdvisor([{ role: 'user', content: 'hello' }] as never)
      expect(trigger).toEqual({ type: 'user-turn', question: '用户指令的核心需求？是否有歧义？' })
    })

    it('user-turn: trailing user with text content block (no tool_result)', () => {
      const trigger = detectForcedAdvisor([
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ] as never)
      expect(trigger?.type).toBe('user-turn')
    })

    it('user-turn: mixed tool_result + text → user-turn even when N%5==0', () => {
      // 5 real tool rounds; a pure tool_result trailing message would trigger
      // tool-count (N=5). But mixing in a text block makes it a user-turn:
      // the user appended a new instruction alongside the tool results.
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 4; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'r4', name: 'read_file', input: {} }] })
      msgs.push({
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'r4', content: 'some code', is_error: false },
          { type: 'text', text: '立刻给我答案' },
        ],
      })
      const trigger = detectForcedAdvisor(msgs as never)
      expect(trigger).toEqual({ type: 'user-turn', question: '用户指令的核心需求？是否有歧义？' })
    })

    it('tool-error: trailing tool_result with is_error=true', () => {
      const trigger = detectForcedAdvisor([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true }] },
      ] as never)
      expect(trigger).toEqual({ type: 'tool-error', question: '工具报错的原因？修复建议？' })
    })

    it('tool-error: trailing tool_result content starts with "Error:"', () => {
      const trigger = detectForcedAdvisor([
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Error: file not found' }] },
      ] as never)
      expect(trigger?.type).toBe('tool-error')
    })

    it('tool-error: JSON-wrapped tool_result with error field (newapi-converted search failure)', () => {
      // OpenAI `role:"tool"` → Anthropic `role:"user"` + tool_result; the
      // OpenAI tool protocol has no is_error flag, so the error only survives
      // as a JSON `{error:"..."}` field inside content.
      const payload = '{"total_count": 0, "error": "Search failed: rg: regex parse error"}'
      const trigger = detectForcedAdvisor([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'search_files', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: payload }] },
      ] as never)
      expect(trigger).toEqual({ type: 'tool-error', question: '工具报错的原因？修复建议？' })
    })

    it('tool-count: exactly 5 tool_use rounds → trigger', () => {
      // 5 assistant turns, each with 1 tool_use → 5 rounds → divisible by 5
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 5; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      const trigger = detectForcedAdvisor(msgs as never)
      expect(trigger).toEqual({ type: 'tool-count', question: '当前方向是否正确？是否有错漏？下一步建议？' })
    })

    it('tool-count: advisor tool_use is excluded from the count', () => {
      // 4 real rounds + 1 advisor round → real count = 4, not divisible by 5
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 4; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'adv', name: 'advisor', input: {} }] })
      msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'adv', content: 'pro said' }] })
      expect(detectForcedAdvisor(msgs as never)).toBeNull()
    })

    it('tool-count: 3 tool_use rounds → no trigger', () => {
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 3; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'grep', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      expect(detectForcedAdvisor(msgs as never)).toBeNull()
    })

    it('tool-count: batched tool_use (5 in one assistant turn) counts as 1 round → no trigger', () => {
      // A single assistant message with 5 parallel tool_use blocks is ONE round,
      // not 5 — batched calls must not accelerate the cadence.
      const msgs: unknown[] = [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'r0', name: 'read_file', input: {} },
            { type: 'tool_use', id: 'r1', name: 'read_file', input: {} },
            { type: 'tool_use', id: 'r2', name: 'read_file', input: {} },
            { type: 'tool_use', id: 'r3', name: 'read_file', input: {} },
            { type: 'tool_use', id: 'r4', name: 'read_file', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'r0', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'r1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'r2', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'r3', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'r4', content: 'ok' },
          ],
        },
      ]
      expect(detectForcedAdvisor(msgs as never)).toBeNull()
    })

    it('tool-count: batch round + 4 single rounds = 5 rounds → trigger', () => {
      // 1 batched turn (3 tool_use) counts as 1 round; plus 4 single-turn
      // rounds → 5 rounds total → trigger. Proves batch doesn't break the
      // cadence, it just counts per-turn.
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      // round 1: batch of 3 tool_use in one assistant message
      msgs.push({
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'b0', name: 'read_file', input: {} },
          { type: 'tool_use', id: 'b1', name: 'grep', input: {} },
          { type: 'tool_use', id: 'b2', name: 'read_file', input: {} },
        ],
      })
      msgs.push({
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'b0', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'b1', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'b2', content: 'ok' },
        ],
      })
      // rounds 2-5: single tool_use each
      for (let i = 0; i < 4; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      const trigger = detectForcedAdvisor(msgs as never)
      expect(trigger).toEqual({ type: 'tool-count', question: '当前方向是否正确？是否有错漏？下一步建议？' })
    })

    it('priority: tool-error beats tool-count (5 tools + last is error)', () => {
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 4; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'r4', name: 'read_file', input: {} }] })
      msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r4', content: 'Error: x', is_error: true }] })
      expect(detectForcedAdvisor(msgs as never)?.type).toBe('tool-error')
    })

    it('no trigger: trailing assistant message (string content)', () => {
      // String-only assistant messages no longer trigger (detectForcedAdvisor
      // only fires on trailing-{user} for pre-request detection).
      // Task-done is handled post-response in the flash loop.
      expect(detectForcedAdvisor([{ role: 'assistant', content: 'x' }] as never)).toBeNull()
    })

    it('no trigger: trailing assistant with text content block', () => {
      expect(detectForcedAdvisor([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ] as never)).toBeNull()
    })

    it('no trigger: trailing assistant with tool_use (model still working)', () => {
      const trigger = detectForcedAdvisor([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
      ] as never)
      expect(trigger).toBeNull()
    })

    it('no trigger: empty messages', () => {
      expect(detectForcedAdvisor([] as never)).toBeNull()
    })
  })

  describe('resolveForceAdvisorRules / isTriggerEnabled (pure)', () => {
    it('true → all', () => {
      expect(resolveForceAdvisorRules(true)).toBe('all')
    })

    it('false → false', () => {
      expect(resolveForceAdvisorRules(false)).toBe(false)
    })

    it('string "true" → all', () => {
      expect(resolveForceAdvisorRules('true')).toBe('all')
    })

    it('string "false" → false', () => {
      expect(resolveForceAdvisorRules('false')).toBe(false)
    })

    it('comma-separated names → Set', () => {
      const r = resolveForceAdvisorRules('user-turn,task-done')
      expect(r).not.toBe(false)
      expect(r).not.toBe('all')
      const s = r as Set<string>
      expect(s.has('user-turn')).toBe(true)
      expect(s.has('task-done')).toBe(true)
      expect(s.has('tool-error')).toBe(false)
      expect(s.size).toBe(2)
    })

    it('invalid names are silently ignored', () => {
      const r = resolveForceAdvisorRules('user-turn,blah,tool-error')
      expect(r).not.toBe(false)
      const s = r as Set<string>
      expect(s.has('user-turn')).toBe(true)
      expect(s.has('tool-error')).toBe(true)
      expect(s.has('blah')).toBe(false)
      expect(s.size).toBe(2)
    })

    it('only invalid names → false', () => {
      expect(resolveForceAdvisorRules('invalid1,invalid2')).toBe(false)
    })

    it('empty string → false', () => {
      expect(resolveForceAdvisorRules('')).toBe(false)
    })

    it('isTriggerEnabled: all', () => {
      const t: ForcedAdvisorTrigger = { type: 'user-turn', question: '?' }
      expect(isTriggerEnabled(t, 'all')).toBe(true)
    })

    it('isTriggerEnabled: matching rule in set', () => {
      const t: ForcedAdvisorTrigger = { type: 'user-turn', question: '?' }
      expect(isTriggerEnabled(t, new Set<ForcedAdvisorRuleName>(['user-turn', 'tool-error']))).toBe(true)
    })

    it('isTriggerEnabled: non-matching rule in set', () => {
      const t: ForcedAdvisorTrigger = { type: 'tool-count', question: '?' }
      expect(isTriggerEnabled(t, new Set<ForcedAdvisorRuleName>(['user-turn', 'task-done']))).toBe(false)
    })
  })

  describe('forced advisor (forceAdvisor: true)', () => {
    function makeForcedConfig(overrides: Partial<EscalateConfig> = {}): EscalateConfig {
      // Default: enable pre-request rules only. Task-done post-processing is
      // excluded by default so existing tests don't need extra queue items.
      // Task-done tests override with forceAdvisor: true.
      return makeConfig({ mode: 'advisor', forceAdvisor: 'user-turn,tool-error,tool-count', ...overrides })
    }

    it('non-stream: user-turn triggers a pro pre-consultation before the flash loop', async () => {
      // pro pre-consultation response
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO ANALYSIS' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      // flash final answer
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'final answer' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))

      const d = new EscalateDispatcher({ config: makeForcedConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      expect(out.finalModel).toBe('flash')
      expect(out.reason).toBe('advisor')
      expect(out.path).toEqual(['pro', 'flash'])
      const body = JSON.parse((out.body as Buffer).toString('utf-8'))
      expect(body.content[0].text).toBe('final answer')

      // captured[0] = pro pre-consultation, captured[1] = flash
      expect(captured).toHaveLength(2)
      const proBody = JSON.parse(captured[0].init.body!)
      expect(proBody.model).toBe(PRO)
      const proMessages = proBody.messages
      expect(proMessages[0].content).toBe('q')
      expect(proMessages[1].content).toContain('用户指令的核心需求？是否有歧义？')

      // Flash sees the forced tool_use + tool_result spliced into history.
      const flashBody = JSON.parse(captured[1].init.body!)
      expect(flashBody.model).toBe(FLASH)
      const fm = flashBody.messages
      expect(fm[0].content).toBe('q')
      expect(fm[1].role).toBe('assistant')
      const forcedToolUse = fm[1].content.find((b: { type?: string; name?: string; input?: { question?: string } }) => b.type === 'tool_use' && b.name === 'advisor')
      expect(forcedToolUse).toBeDefined()
      expect(forcedToolUse.input.question).toBe('用户指令的核心需求？是否有歧义？')
      expect(fm[2].role).toBe('user')
      expect(fm[2].content[0].type).toBe('tool_result')
      expect(fm[2].content[0].content).toBe('PRO ANALYSIS')
    })

    it('non-stream: forced tool_use carries an EMPTY thinking block — pro reasoning must not leak into flash own-reasoning slot', async () => {
      // pro pre-consultation returns BOTH thinking and text. The thinking must
      // NOT be echoed into the fabricated assistant thinking block (that would
      // leak the large model's framing into flash's reasoning slot). It travels
      // only via the tool_result.
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'thinking', thinking: 'PRO PRIVATE REASONING' }, { type: 'text', text: 'PRO GUIDANCE' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(anThrowResponse('final answer'))

      const d = new EscalateDispatcher({ config: makeForcedConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})

      // captured[1] = flash call
      const flashBody = JSON.parse(captured[1].init.body!)
      const forcedAssistant = flashBody.messages[1]
      expect(forcedAssistant.role).toBe('assistant')
      const thinkingBlock = forcedAssistant.content.find((b: { type: string }) => b.type === 'thinking')
      expect(thinkingBlock).toBeDefined()
      // EMPTY — satisfies the DeepSeek reasoning_content constraint without leaking pro
      expect(thinkingBlock.thinking).toBe('')
      // pro's reasoning is nowhere in flash's own (fabricated) assistant message
      expect(JSON.stringify(forcedAssistant)).not.toContain('PRO PRIVATE REASONING')
      // Pro's TEXT guidance reaches flash via the tool_result; pro's
      // reasoning_content must NOT — it would pollute flash's own reasoning
      // with pro's large-model thought chain.
      const toolResult = flashBody.messages[2].content[0]
      expect(toolResult.type).toBe('tool_result')
      expect(toolResult.content).toBe('PRO GUIDANCE')
      expect(toolResult.content).not.toContain('PRO PRIVATE REASONING')
    })

    it('non-stream: forceAdvisor=false does not trigger pre-consultation', async () => {
      queueResponse(anThrowResponse('direct answer'))
      const d = new EscalateDispatcher({ config: makeConfig({ mode: 'advisor', forceAdvisor: false }), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }] }, false, {})
      expect(captured).toHaveLength(1)
      expect(out.path).toEqual(['flash'])
    })

    it('non-stream: task-done trigger (trailing assistant with text)', async () => {
      // Flow: flash(no tool_use) → task-done → pro consult → flash retry
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'initial answer' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO VERIFY' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'yes done' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      const d = new EscalateDispatcher({ config: makeForcedConfig({ forceAdvisor: true }), fetchImpl: fetchMock as never })
      const out = await d.dispatch({
        messages: [
          { role: 'user', content: 'do it' },
          { role: 'assistant', content: [{ type: 'text', text: 'finished' }] },
        ],
      }, false, {})
      expect(out.path).toEqual(['flash', 'pro', 'flash'])
      // captured[0] = first flash, captured[1] = pro (task-done), captured[2] = flash retry
      const proBody = JSON.parse(captured[1].init.body!)
      expect(proBody.messages[proBody.messages.length - 1].content).toContain('任务完成了吗？')

      // Regression: pro request MUST include flash's original text-less answer
      // so pro has context of what flash actually said before verifying completion.
      const proMsgs = proBody.messages
      const flashTextForPro = proMsgs.find((m: { role?: string; content?: unknown }) =>
        m.role === 'assistant' &&
        Array.isArray(m.content) &&
        m.content.some((b: { type?: string; text?: string }) => b.type === 'text' && b.text === 'initial answer')
      )
      expect(flashTextForPro).toBeDefined()

      // Regression: flash retry must see flash's original answer + forced tool_use + tool_result
      // in history so it can incorporate pro's completion verification.
      const flashRetryBody = JSON.parse(captured[2].init.body!)
      const retryMsgs = flashRetryBody.messages
      const hasAssistantAnswer = retryMsgs.some((m: { role?: string; content?: unknown }) =>
        m.role === 'assistant' &&
        Array.isArray(m.content) &&
        m.content.some((b: { type?: string; text?: string }) => b.type === 'text' && b.text === 'initial answer')
      )
      expect(hasAssistantAnswer).toBe(true)
      const hasForcedToolUse = retryMsgs.some((m: { role?: string; content?: unknown }) =>
        m.role === 'assistant' &&
        Array.isArray(m.content) &&
        m.content.some((b: { type?: string; name?: string }) => b.type === 'tool_use' && b.name === 'advisor')
      )
      expect(hasForcedToolUse).toBe(true)
    })

    it('non-stream: forceAdvisor string filters rules — tool-count skipped when not in the list', async () => {
      // Only tool-error and user-turn enabled; tool-count should NOT trigger
      // even though there are 5 real tool_use in history.
      queueResponse(anThrowResponse('final answer'))
      const msgs: unknown[] = [{ role: 'user', content: 'q' }]
      for (let i = 0; i < 5; i++) {
        msgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_file', input: {} }] })
        msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }] })
      }
      // With forceAdvisor='tool-error,user-turn', tool-count and task-done are disabled
      const d = new EscalateDispatcher({
        config: makeConfig({ mode: 'advisor', forceAdvisor: 'tool-error,user-turn' }),
        fetchImpl: fetchMock as never,
      })
      const out = await d.dispatch({ messages: msgs }, false, {})
      // Should NOT trigger forced advisor (tool-count is blocked) — goes straight to flash
      expect(out.path).toEqual(['flash'])
      // captured[0] = flash (no pro pre-consultation)
      expect(captured).toHaveLength(1)
    })

    it('non-stream: tool-error trigger uses the error preset question', async () => {
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'PRO DEBUG' }],
        stop_reason: 'end_turn', stop_sequence: null, model: PRO,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      queueResponse(JSON.stringify({
        type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'recovered' }],
        stop_reason: 'end_turn', stop_sequence: null, model: FLASH,
        usage: { input_tokens: 10, output_tokens: 5 },
      }))
      const d = new EscalateDispatcher({ config: makeForcedConfig(), fetchImpl: fetchMock as never })
      await d.dispatch({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Error: boom', is_error: true }] },
        ],
      }, false, {})
      const proBody = JSON.parse(captured[0].init.body!)
      expect(proBody.messages[proBody.messages.length - 1].content).toContain('工具报错的原因？修复建议？')
    })

    // ---- streaming helpers (local copies) ----
    function mkSseStream(chunks: string[]): ReadableStream<Uint8Array> {
      const enc = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(enc.encode(c))
          controller.close()
        },
      })
    }
    async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
      const reader = stream.getReader()
      const dec = new TextDecoder()
      let acc = ''
      for (let i = 0; i < 500; i++) {
        const { value, done } = await reader.read()
        if (done) break
        acc += dec.decode(value, { stream: true })
      }
      return acc
    }
    function parseSse(sseText: string): { content: string; thinking: string } {
      let content = ''
      let thinking = ''
      for (const line of sseText.split('\n')) {
        if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6))
            if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') content += parsed.delta.text || ''
            else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta') thinking += parsed.delta.thinking || ''
          } catch { /* ignore */ }
        }
      }
      return { content, thinking }
    }

    it('stream: user-turn synthesizes message_start, injects pro analysis into think, pumps flash retry', async () => {
      const proStream = mkSseStream([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_p","type":"message","role":"assistant","content":[],"model":"pro","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PRO ANALYSIS"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      const flashStream = mkSseStream([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_f","type":"message","role":"assistant","content":[],"model":"flash","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"FINAL"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
      queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })
      queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })

      const d = new EscalateDispatcher({ config: makeForcedConfig(), fetchImpl: fetchMock as never })
      const out = await d.dispatch({ messages: [{ role: 'user', content: 'q' }], stream: true }, true, {})

      expect(out.isStream).toBe(true)
      const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
      const { content, thinking } = parseSse(acc)

      // Forced pro analysis is rewritten into the think panel.
      expect(thinking).toContain('PRO ANALYSIS')
      expect(thinking).toContain('<proxy-advisor-consult')
      // Flash final answer is the only content.
      expect(content).toBe('FINAL')
      expect(content).not.toContain('PRO ANALYSIS')

      // Exactly one message_start (synthesized) and one message_stop (flash's,
      // at the very end). pro's message_start/message_stop must NOT leak.
      const dataLines = acc.split('\n').map(l => l.trim()).filter(l => l.startsWith('data:'))
      const startCount = dataLines.filter(l => { try { return JSON.parse(l.slice(6)).type === 'message_start' } catch { return false } }).length
      const stopCount = dataLines.filter(l => { try { return JSON.parse(l.slice(6)).type === 'message_stop' } catch { return false } }).length
      expect(startCount).toBe(1)
      expect(stopCount).toBe(1)

      // captured[0] = pro, captured[1] = flash
      expect(captured).toHaveLength(2)
      const proBody = JSON.parse(captured[0].init.body!)
      expect(proBody.model).toBe(PRO)
      expect(proBody.messages[1].content).toContain('用户指令的核心需求？是否有歧义？')
    })
  })

  // --------------------------------------------------------------------
  // Advisor marker stripping (path A) — sentinels replayed by the client
  // in assistant thinking history must be removed before any upstream call.
  // --------------------------------------------------------------------
  it('strips advisor sentinel markers replayed in client history before the upstream call', async () => {
    queueResponse(anThrowResponse('ok'))
    const d = new EscalateDispatcher({ config: makeConfig({ mode: 'advisor' }), fetchImpl: fetchMock as never })
    await d.dispatch({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: `my real thought <${ADVISOR_CONSULT_TAG} question="why">leaked pro analysis</${ADVISOR_CONSULT_TAG}> my tail` }],
        },
        { role: 'user', content: 'continue' },
      ],
    }, false, {})
    const sent = JSON.parse(captured[0].init.body!)
    const t = sent.messages[0].content[0].thinking
    expect(t).not.toContain(ADVISOR_CONSULT_TAG)
    expect(t).not.toContain('leaked pro analysis')
    // flash's own reasoning around the block is preserved
    expect(t).toContain('my real thought')
    expect(t).toContain('my tail')
  })
})

// ----------------------------------------------------------------------
// stripAdvisorMarkersFromThinking — pure function
// ----------------------------------------------------------------------
describe('stripAdvisorMarkersFromThinking', () => {
  const TAG = ADVISOR_CONSULT_TAG

  it('removes a single advisor block, keeps surrounding reasoning', () => {
    const msgs: AnthropicMessage[] = [{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: `before <${TAG} question="q">pro leak</${TAG}> after` }],
    }]
    const out = stripAdvisorMarkersFromThinking(msgs)
    const t = (out[0].content as AnthropicContentBlock[])[0].thinking!
    expect(t).not.toContain(TAG)
    expect(t).not.toContain('pro leak')
    expect(t).toContain('before')
    expect(t).toContain('after')
  })

  it('removes multiple non-overlapping blocks', () => {
    const msgs: AnthropicMessage[] = [{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: `a<${TAG}>x</${TAG}>b<${TAG} question="y">z</${TAG}>c` }],
    }]
    expect((stripAdvisorMarkersFromThinking(msgs)[0].content as AnthropicContentBlock[])[0].thinking).toBe('abc')
  })

  it('leaves clean thinking and non-assistant messages untouched (same refs)', () => {
    const userMsg: AnthropicMessage = { role: 'user', content: 'hi' }
    const cleanAssistant: AnthropicMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 'clean' }] }
    const out = stripAdvisorMarkersFromThinking([userMsg, cleanAssistant])
    expect(out[0]).toBe(userMsg)
    expect(out[1]).toBe(cleanAssistant)
  })

  it('does not mutate the input messages', () => {
    const original = `x<${TAG}>y</${TAG}>z`
    const msgs: AnthropicMessage[] = [{ role: 'assistant', content: [{ type: 'thinking', thinking: original }] }]
    stripAdvisorMarkersFromThinking(msgs)
    expect((msgs[0].content as AnthropicContentBlock[])[0].thinking).toBe(original)
  })

  it('is a no-op on a thinking block without any marker', () => {
    const msgs: AnthropicMessage[] = [{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'just normal reasoning' }],
    }]
    expect(stripAdvisorMarkersFromThinking(msgs)[0]).toBe(msgs[0])
  })
})

// ----------------------------------------------------------------------
// stripProxySwitchMarkersFromThinking / stripProxySwitchMarkersFromText
//   — strips self-report tier-switch (`--- [proxy: ...] ---`) and proxy-error
//   (`[proxy error: ...]`) markers replayed back in assistant history so the
//   model never sees and mimics them. Mirrors the advisor stripping above.
// ----------------------------------------------------------------------
describe('stripProxySwitchMarkersFromText', () => {
  it('removes an injected tier-switch marker, keeps surrounding reasoning', () => {
    const text = `Wait, let me think.\n\n--- [proxy: now on pro (was flash; ambiguous request)] ---\n\nThe answer is...`
    const out = stripProxySwitchMarkersFromText(text)
    expect(out).not.toContain('[proxy:')
    expect(out).toContain('Wait, let me think.')
    expect(out).toContain('The answer is...')
  })

  it('removes a MIMICKED marker the model emitted (real-traffic shape)', () => {
    // Exactly the line observed in production: the model copied the marker
    // format after seeing it in replayed history.
    const text = `Let me escalate.\n\n--- [proxy: now on pro (was flash; user explicitly requested pro model to answer the question)] ---\n\nCounting letters...`
    const out = stripProxySwitchMarkersFromText(text)
    expect(out).not.toContain('[proxy:')
    expect(out).toContain('Let me escalate.')
    expect(out).toContain('Counting letters...')
  })

  it('removes a bare tier-switch marker (no reason)', () => {
    expect(stripProxySwitchMarkersFromText('a\n\n--- [proxy: now on flash (was pro)] ---\n\nb')).toBe('a\n\n\n\nb')
  })

  it('removes proxy-error markers', () => {
    const text = `Result: [proxy error: upstream returned 502: bad gateway] done`
    expect(stripProxySwitchMarkersFromText(text)).toBe('Result:  done')
  })

  it('removes multiple markers in one pass', () => {
    const text = `--- [proxy: now on pro (was flash)] --- mid [proxy error: upstream returned 500] end`
    const out = stripProxySwitchMarkersFromText(text)
    expect(out).not.toContain('[proxy')
    expect(out).toContain('mid')
    expect(out).toContain('end')
  })

  it('leaves normal text (no marker) unchanged', () => {
    expect(stripProxySwitchMarkersFromText('just normal reasoning')).toBe('just normal reasoning')
  })
})

describe('stripProxySwitchMarkersFromThinking', () => {
  it('strips a tier-switch marker from an assistant thinking block', () => {
    const msgs: AnthropicMessage[] = [{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'before\n\n--- [proxy: now on pro (was flash; reason)] ---\n\nafter' }],
    }]
    const out = stripProxySwitchMarkersFromThinking(msgs)
    const t = (out[0].content as AnthropicContentBlock[])[0].thinking!
    expect(t).not.toContain('[proxy')
    expect(t).toContain('before')
    expect(t).toContain('after')
  })

  it('strips a proxy-error marker from an assistant TEXT block', () => {
    const msgs: AnthropicMessage[] = [{
      role: 'assistant',
      content: [{ type: 'text', text: '[proxy error: upstream returned 503] fallback answer' }],
    }]
    const out = stripProxySwitchMarkersFromThinking(msgs)
    const t = (out[0].content as AnthropicContentBlock[])[0].text!
    expect(t).not.toContain('[proxy')
    expect(t).toContain('fallback answer')
  })

  it('leaves clean blocks and non-assistant messages untouched (same refs)', () => {
    const userMsg: AnthropicMessage = { role: 'user', content: 'hi' }
    const cleanAssistant: AnthropicMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 'clean' }] }
    const out = stripProxySwitchMarkersFromThinking([userMsg, cleanAssistant])
    expect(out[0]).toBe(userMsg)
    expect(out[1]).toBe(cleanAssistant)
  })

  it('does not mutate the input messages', () => {
    const original = 'x\n\n--- [proxy: now on pro (was flash)] ---\n\ny'
    const msgs: AnthropicMessage[] = [{ role: 'assistant', content: [{ type: 'thinking', thinking: original }] }]
    stripProxySwitchMarkersFromThinking(msgs)
    expect((msgs[0].content as AnthropicContentBlock[])[0].thinking).toBe(original)
  })
})

describe('forced self-report mode', () => {
  let captured: CapturedCall[]
  let fetchMock: ReturnType<typeof vi.fn>
  let responseQueue: Response[]

  beforeEach(() => {
    captured = []
    responseQueue = []
    fetchMock = vi.fn(async (...args: unknown[]) => {
      const url = args[0] as string | URL | Request
      const init = args[1] as { method?: string; headers?: Headers | Record<string, string>; body?: string } | undefined
      const urlStr = typeof url === 'string' ? url : (url instanceof URL ? url.toString() : (url as Request).url)
      const headersObj: Record<string, string> = {}
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => { headersObj[k] = v })
        } else {
          Object.assign(headersObj, init.headers)
        }
      }
      captured.push({ url: urlStr, init: { ...(init ?? {}), headers: headersObj } })
      const next = responseQueue.shift()
      if (!next) throw new Error(`Mock fetch called with no queued response (call #${captured.length})`)
      return next
    })
  })

  function queueResponse(body: string | ReadableStream<Uint8Array>, opts?: { status?: number; headers?: Record<string, string> }): void {
    responseQueue.push(mkResponse(body, opts))
  }

  function mkSseStream(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder()
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c))
        controller.close()
      },
    })
  }

  async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader()
    const dec = new TextDecoder()
    let acc = ''
    for (let i = 0; i < 200; i++) {
      const { value, done } = await reader.read()
      if (done) break
      acc += dec.decode(value, { stream: true })
    }
    return acc
  }

  function parseSse(sseText: string): { content: string; thinking: string } {
    let content = ''
    let thinking = ''
    for (const line of sseText.split('\n')) {
      if (line.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(line.slice(6))
          if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') content += parsed.delta.text || ''
          else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta') thinking += parsed.delta.thinking || ''
        } catch { /* ignore */ }
      }
    }
    return { content, thinking }
  }

  const MSG_START = '{"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","content":[],"model":"x","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}'
  const MSG_DELTA = '{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}'

  // ---- pre-request rules (user-turn / tool-error / tool-count) ----

  it('user-turn: skips flash, direct pro with announce thinking block (non-stream)', async () => {
    queueResponse(anThrowResponse('pro answer'))
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: true }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }] }, false, {})

    expect(out.finalModel).toBe('pro')
    expect(out.reason).toBe('forced')
    expect(captured).toHaveLength(1) // only pro, no flash call
    expect(captured[0].init.body!).toContain(PRO)

    const body = JSON.parse((out.body as Buffer).toString('utf-8'))
    expect(body.content[0].type).toBe('thinking')
    expect(body.content[0].thinking).toContain('forced escalate by rule "user-turn"')
    expect(body.content[1].type).toBe('text')
    expect(body.content[1].text).toBe('pro answer')
  })

  it('tool-error: direct pro when trailing tool_result is an error (non-stream)', async () => {
    queueResponse(anThrowResponse('pro answer'))
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'tool-error' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({
      messages: [
        { role: 'user', content: 'do it' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'grep', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Error: file not found' }] },
      ],
    }, false, {})

    expect(out.finalModel).toBe('pro')
    expect(out.reason).toBe('forced')
    const body = JSON.parse((out.body as Buffer).toString('utf-8'))
    expect(body.content[0].thinking).toContain('tool-error')
  })

  it('does NOT force when rules do not match (non-stream) — falls through to flash', async () => {
    queueResponse(anThrowResponse('flash answer'))
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'tool-error' }), fetchImpl: fetchMock as never })
    // user-turn shape, but only tool-error enabled → no match
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }] }, false, {})

    expect(out.finalModel).toBe('flash')
    expect(out.reason).toBe('non-stream')
  })

  it('user-turn (stream): direct pro, announce in think panel, single message_start', async () => {
    const proStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pro answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: true }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    expect(out.finalModel).toBe('pro')
    expect(out.reason).toBe('forced')
    expect(captured).toHaveLength(1) // only pro

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    const starts = (acc.match(/"type":"message_start"/g) || []).length
    expect(starts).toBe(1)
    const { thinking, content } = parseSse(acc)
    expect(thinking).toContain('forced escalate by rule "user-turn"')
    expect(content).toContain('pro answer')
  })

  // ---- sticky pro disabled when forced active ----

  it('sticky pro is disabled when forced is active (even with stickyProTtlMs > 0)', async () => {
    // forced enabled but messages don't match any rule → falls through to flash.
    // flash emits NEEDS_PRO → pro. After upgrade, sticky should NOT store,
    // so a second request with the same prefix re-walks flash.
    const cfg = makeConfig({ forceAdvisor: 'tool-error', stickyProTtlMs: 300_000 })
    const msgs = [{ role: 'user', content: 'hello' }] // user-turn, but only tool-error enabled

    // First request: flash escalates
    queueResponse(anThrowResponse('<<<NEEDS_PRO>>>'))
    queueResponse(anThrowResponse('pro answer 1'))
    const d = new EscalateDispatcher({ config: cfg, fetchImpl: fetchMock as never })
    await d.dispatch({ messages: msgs }, false, {})
    expect(captured).toHaveLength(2) // flash + pro

    // Second request same prefix: if sticky were active it would skip flash (1 call).
    // With sticky disabled, it re-walks flash.
    captured = []
    queueResponse(anThrowResponse('<<<NEEDS_PRO>>>'))
    queueResponse(anThrowResponse('pro answer 2'))
    await d.dispatch({ messages: msgs }, false, {})
    expect(captured).toHaveLength(2) // flash + pro again — sticky did NOT hit
  })

  // ---- task-done rule ----

  it('task-done (non-stream): flash answers without tool_use → pro reanswers', async () => {
    queueResponse(anThrowResponse('flash answer')) // flash, no tool_use
    queueResponse(anThrowResponse('pro answer'))   // pro reanswer
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }] }, false, {})

    expect(out.finalModel).toBe('pro')
    expect(out.reason).toBe('forced')
    expect(captured).toHaveLength(2) // flash + pro
    const body = JSON.parse((out.body as Buffer).toString('utf-8'))
    expect(body.content[0].type).toBe('thinking')
    expect(body.content[0].thinking).toContain('task-done')
    expect(body.content[1].text).toBe('pro answer')
  })

  it('task-done (non-stream): NOT triggered when flash has tool_use', async () => {
    queueResponse(anThrowToolUse('grep', { pattern: 'foo' })) // flash calls a tool
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }] }, false, {})

    expect(out.finalModel).toBe('flash')
    expect(out.reason).toBe('non-stream')
    expect(captured).toHaveLength(1) // only flash, no pro
  })

  it('task-done (stream): flash passthrough + pro appended as text_delta', async () => {
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash think"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"flash answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    const proStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pro think"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"pro answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
    queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    // flash content passed through
    expect(acc).toContain('flash think')
    expect(acc).toContain('flash answer')
    // pro appended (thinking + text both rewritten as text_delta)
    expect(acc).toContain('pro think')
    expect(acc).toContain('pro answer')
    // task-done marker present
    expect(acc).toContain('task-done')
    // only ONE message_start (flash's; pro's swallowed)
    const starts = (acc.match(/"type":"message_start"/g) || []).length
    expect(starts).toBe(1)
    // pro thinking is rewritten as text_delta → in content, NOT in thinking
    const { content, thinking } = parseSse(acc)
    expect(content).toContain('pro think')
    expect(thinking).not.toContain('pro think')
  })

  it('task-done (stream): NOT triggered when flash has tool_use', async () => {
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"grep","input":{}}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    // No pro appended
    expect(acc).not.toContain('task-done')
    expect(captured).toHaveLength(1) // only flash
  })

  it('task-done (stream): pro tool_use passes through to client unchanged', async () => {
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"flash answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    const proStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"grep","input":{}}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
    queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    // pro's tool_use block reached the client unchanged
    expect(acc).toContain('"type":"tool_use"')
    expect(acc).toContain('"name":"grep"')
    // stop_reason is tool_use (pro's tool call is the final outcome)
    expect(acc).toContain('"stop_reason":"tool_use"')
    // only ONE message_start
    const starts = (acc.match(/"type":"message_start"/g) || []).length
    expect(starts).toBe(1)
  })

  it('task-done (stream): no orphan event: lines, thinking stop precedes marker', async () => {
    // Reproduces the real upstream shape: flash emits thinking + text, then
    // terminates. The proxy must swallow flash's termination events ENTIRELY
    // (event: + data:), and the buffered thinking stop must flush BEFORE the
    // forced marker text block — not after message_stop.
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash think"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"flash answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    const proStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pro answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
    queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    const lines = acc.split('\n')

    // 1. No orphan event: lines — every event: must be immediately followed by data:
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('event: ')) {
        expect(lines[i + 1].startsWith('data: ')).toBe(true)
      }
    }

    // 2. flash's thinking stop (content_block_stop index:0) must appear BEFORE
    //    the forced marker text block (contains 'forced escalate').
    const thinkingStopIdx = lines.findIndex(l => l.includes('"content_block_stop"') && l.includes('"index":0'))
    const forcedMarkerIdx = lines.findIndex(l => l.includes('forced escalate'))
    expect(thinkingStopIdx).toBeGreaterThan(-1)
    expect(forcedMarkerIdx).toBeGreaterThan(-1)
    expect(thinkingStopIdx).toBeLessThan(forcedMarkerIdx)

    // 3. message_stop appears exactly once (at the very end, from pro)
    const msgStops = lines.filter(l => l.includes('"type":"message_stop"'))
    expect(msgStops).toHaveLength(1)

    // 4. SSE events are properly separated by blank lines — no `}\nevent:`
    //    (data JSON close immediately followed by event: line = missing separator).
    expect(acc).not.toMatch(/\}\nevent:/)
  })

  it('flash tool_use (stream): input_json_delta event: lines are not orphaned', async () => {
    // Regression: peekTierStream's fallback for unmatched content_block_delta
    // (e.g. input_json_delta) did not flush the deferred event: line, causing
    // orphan data: lines with no preceding event: line.
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"foo\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    const lines = acc.split('\n')
    // No orphan event: lines — every event: must be immediately followed by data:
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('event: ')) {
        expect(lines[i + 1].startsWith('data: ')).toBe(true)
      }
    }
    // input_json_delta deltas present
    const jsonDeltas = lines.filter(l => l.includes('input_json_delta'))
    expect(jsonDeltas.length).toBeGreaterThanOrEqual(2)
  })

  it('flash thinking + text(\\n only) + tool_use: correct block order', async () => {
    // Reproduces: text_delta "\n" → detectMarkerPrefix returns 'need-more' →
    // flushTextBlock not called at delta time. Without the fix, thinking stop
    // and text block only flush at reader-done, AFTER tool_use forwarded.
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"think"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"\\n"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], stream: true }, true, {})

    const acc = await drainStream(out.body as ReadableStream<Uint8Array>)
    const lines = acc.split('\n')

    // Verify block order: thinking(0) stop → text(1) start → tool_use(2) start
    const thinkingStopIdx = lines.findIndex(l => l.includes('"content_block_stop"') && l.includes('"index":0'))
    const textStartIdx = lines.findIndex(l => l.includes('"content_block_start"') && l.includes('"index":1'))
    const toolUseStartIdx = lines.findIndex(l => l.includes('"tool_use"'))

    expect(thinkingStopIdx).toBeGreaterThan(-1)
    expect(textStartIdx).toBeGreaterThan(-1)
    expect(toolUseStartIdx).toBeGreaterThan(-1)
    // thinking stop BEFORE text start BEFORE tool_use
    expect(thinkingStopIdx).toBeLessThan(textStartIdx)
    expect(textStartIdx).toBeLessThan(toolUseStartIdx)
  })

  // ---- forced pro takeover: framing messages verified ----

  it('pre-request (non-stream): pro body ends with forced-takeover framing message', async () => {
    queueResponse(anThrowResponse('pro answer'))
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: true }), fetchImpl: fetchMock as never })
    await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], tools: [{ name: 'read_file', description: 'r', input_schema: { type: 'object', properties: {} } }] }, false, {})

    const proBody = JSON.parse(captured[0].init.body!)
    const lastMsg = proBody.messages[proBody.messages.length - 1]
    expect(lastMsg.role).toBe('user')
    expect(lastMsg.content).toContain('Forced takeover')
    expect(lastMsg.content).toContain('用户指令的核心需求')
    // Client tools preserved (not stripped like advisor mode)
    expect(proBody.tools?.some((t: { name: string }) => t.name === 'read_file')).toBe(true)
  })

  it('task-done (non-stream): pro body includes flash assistant msg + task-done framing', async () => {
    queueResponse(anThrowResponse('flash answer')) // flash, no tool_use
    queueResponse(anThrowResponse('pro answer'))   // pro reanswer
    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], tools: [{ name: 'read_file', description: 'r', input_schema: { type: 'object', properties: {} } }] }, false, {})

    // captured[0] = flash, captured[1] = pro
    const proBody = JSON.parse(captured[1].init.body!)
    const msgs = proBody.messages
    // Last message: task-done framing
    const framing = msgs[msgs.length - 1]
    expect(framing.content).toContain('Forced takeover')
    expect(framing.content).toContain('任务完成了吗')
    // Second-to-last: flash assistant message with the answer text
    const flashMsg = msgs[msgs.length - 2]
    expect(flashMsg.role).toBe('assistant')
    const flashText = typeof flashMsg.content === 'string' ? flashMsg.content : JSON.stringify(flashMsg.content)
    expect(flashText).toContain('flash answer')
    // Client tools preserved
    expect(proBody.tools?.some((t: { name: string }) => t.name === 'read_file')).toBe(true)
  })

  it('task-done (stream): pro body includes flash think+text + task-done framing', async () => {
    const flashStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"flash think"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"flash text"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    const proStream = mkSseStream([
      `event: message_start\ndata: ${MSG_START}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pro answer"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      `event: message_delta\ndata: ${MSG_DELTA}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ])
    queueResponse(flashStream, { headers: { 'content-type': 'text/event-stream' } })
    queueResponse(proStream, { headers: { 'content-type': 'text/event-stream' } })

    const d = new EscalateDispatcher({ config: makeConfig({ forceAdvisor: 'task-done' }), fetchImpl: fetchMock as never })
    const out = await d.dispatch({ messages: [{ role: 'user', content: 'hello' }], tools: [{ name: 'read_file', description: 'r', input_schema: { type: 'object', properties: {} } }], stream: true }, true, {})
    await drainStream(out.body as ReadableStream<Uint8Array>)

    // captured[0] = flash, captured[1] = pro
    const proBody = JSON.parse(captured[1].init.body!)
    const msgs = proBody.messages
    // Last message: task-done framing
    const framing = msgs[msgs.length - 1]
    expect(framing.content).toContain('任务完成了吗')
    // Second-to-last: flash assistant message with accumulated think + text
    const flashMsg = msgs[msgs.length - 2]
    expect(flashMsg.role).toBe('assistant')
    const flashText = typeof flashMsg.content === 'string' ? flashMsg.content : JSON.stringify(flashMsg.content)
    expect(flashText).toContain('flash think')
    expect(flashText).toContain('flash text')
    // Client tools preserved
    expect(proBody.tools?.some((t: { name: string }) => t.name === 'read_file')).toBe(true)
  })
})
