/**
 * Unit tests for the ESCALATION_CONTRACT generator + system-prompt injector,
 * plus the ADVISOR_TOOL definition and `injectAdvisorTool()` injector.
 *
 * Updated for Anthropic Messages API format.
 */
import { describe, it, expect } from 'vitest'
import type { AnthropicTool } from '../anthropic-protocol'
import {
  ADVISOR_TOOL_NAME,
  advisorToolDefinition,
  escalationContract,
  injectAdvisorTool,
  injectContract,
} from '../contract'

const FLASH = 'deepseek-v4-flash'
const PRO = 'deepseek-v4-pro'

describe('escalationContract()', () => {
  it('returns the tier switching contract for the flash model', () => {
    const out = escalationContract(FLASH, PRO)
    expect(out).toContain('Tier switching instruction')
    expect(out).toContain('fast/cheap tier')
    expect(out).toContain('`deepseek-v4-flash`')
    expect(out).toContain('`deepseek-v4-pro`')
    expect(out).toContain('`<<<NEEDS_PRO>>>`')
    expect(out).toContain('`<<<NEEDS_PRO: <one-sentence reason>>>>`')
    expect(out).toMatch(/`<<<NEEDS_FLASH>>>`.*NOT ACTIVE/i)
    expect(out).toMatch(/ENTIRE response/i)
  })

  it('returns the downgrade contract for the pro model', () => {
    const out = escalationContract(PRO, PRO)
    expect(out).toContain('Tier switching instruction')
    expect(out).toContain('strong tier')
    expect(out).toContain('`deepseek-v4-pro`')
    expect(out).toContain('`<<<NEEDS_FLASH>>>`')
    expect(out).toContain('`<<<NEEDS_FLASH: <one-sentence reason>>>>`')
    expect(out).toMatch(/ENTIRE response/i)
    expect(out).toMatch(/`<<<NEEDS_PRO>>>`.*NO-OP/i)
    expect(out).not.toContain('Two accepted forms: `<<<NEEDS_PRO: <one-sentence reason>>>>`')
  })

  it('embeds the model ID verbatim', () => {
    const customFlash = 'my-custom-flash-7b'
    const out = escalationContract(customFlash, PRO)
    expect(out).toContain('`my-custom-flash-7b`')
  })

  it('does NOT include proactive escalation scenarios (removed in favor of forced rules)', () => {
    const out = escalationContract(FLASH, PRO)
    expect(out).not.toMatch(/AMBIGUOUS.*UNCLEAR/i)
    expect(out).not.toMatch(/STUCK.*spinning/i)
    expect(out).not.toMatch(/TOOL CALL FAILURE/i)
    expect(out).not.toMatch(/Escalate EARLY/i)
  })
})

describe('injectContract()', () => {
  it('appends the contract to the system field', () => {
    const out = injectContract(
      { model: 'auto', system: 'You are a coding assistant.', messages: [] } as Record<string, unknown>,
      FLASH, PRO
    )
    expect(typeof out['system']).toBe('string')
    expect(out['system'] as string).toContain('You are a coding assistant.')
    expect(out['system'] as string).toContain('Tier switching instruction')
    expect(out['model'] as string).toBe(FLASH)
  })

  it('sets system when none exists', () => {
    const out = injectContract(
      { model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as Record<string, unknown>,
      FLASH, PRO
    )
    expect(typeof out['system']).toBe('string')
    expect(out['system'] as string).toContain('Tier switching instruction')
  })

  it('forces the model to the flash ID', () => {
    const out = injectContract(
      { model: 'something-else', messages: [] } as Record<string, unknown>,
      FLASH, PRO
    )
    expect(out['model'] as string).toBe(FLASH)
  })

  it('is idempotent (does not double-inject)', () => {
    const once = injectContract(
      { system: 'Hi', messages: [] },
      FLASH, PRO
    )
    const twice = injectContract(once, FLASH, PRO)
    const count = (twice.system as string).match(/Tier switching instruction/g)?.length ?? 0
    expect(count).toBe(1)
  })

  it('preserves all other top-level fields on the body', () => {
    const out = injectContract(
      {
        model: 'auto',
        messages: [],
        temperature: 0.7,
        tools: [{ name: 'foo', description: '', input_schema: { type: 'object' } }],
        top_p: 0.9,
      } as Record<string, unknown>,
      FLASH, PRO
    )
    expect(out['temperature'] as number).toBe(0.7)
    expect(out['top_p'] as number).toBe(0.9)
    expect(Array.isArray(out['tools'])).toBe(true)
    expect((out['tools'] as Array<Record<string, unknown>>)[0]['name']).toBe('foo')
  })

  it('does not mutate the input', () => {
    const original: Record<string, unknown> = {
      model: 'auto',
      system: 'Hi',
      messages: [],
    }
    const snapshot = JSON.stringify(original)
    injectContract(original, FLASH, PRO)
    expect(JSON.stringify(original)).toBe(snapshot)
  })

  it('appends the contract as a NEW text block when system is an array of content blocks', () => {
    // Clients like Zed / Cline send `system` as an array of content blocks so
    // they can attach `cache_control` for prompt caching. The injector must
    // preserve that structure (and the cache_control), not collapse it to a
    // string and clobber the client's system prompt.
    const out = injectContract(
      {
        model: 'auto',
        system: [
          { type: 'text', text: 'You are the Zed coding agent.', cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
        messages: [],
      } as Record<string, unknown>,
      FLASH, PRO,
    )

    expect(Array.isArray(out['system'])).toBe(true)
    const blocks = out['system'] as Array<Record<string, unknown>>
    // Original block preserved verbatim (incl. cache_control).
    expect(blocks[0]['type']).toBe('text')
    expect(blocks[0]['text']).toBe('You are the Zed coding agent.')
    expect(blocks[0]['cache_control']).toEqual({ type: 'ephemeral', ttl: '1h' })
    // Contract appended as a new text block.
    expect(blocks[1]['type']).toBe('text')
    expect(blocks[1]['text'] as string).toContain('Tier switching instruction')
    // The client's prompt text was NOT folded into the contract block.
    expect(blocks[1]['text'] as string).not.toContain('You are the Zed coding agent.')
  })

  it('is idempotent for array-form system (does not double-inject)', () => {
    const once = injectContract(
      {
        system: [{ type: 'text', text: 'Hi' }],
        messages: [],
      } as Record<string, unknown>,
      FLASH, PRO,
    )
    const twice = injectContract(once, FLASH, PRO)
    const blocks = twice['system'] as Array<Record<string, unknown>>
    // Still only one original + one contract block.
    expect(blocks.length).toBe(2)
    const contractCount = blocks.filter(
      (b) => typeof b['text'] === 'string' && (b['text'] as string).includes('Tier switching instruction'),
    ).length
    expect(contractCount).toBe(1)
  })

  it('does not mutate the input for array-form system', () => {
    const original: Record<string, unknown> = {
      model: 'auto',
      system: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }],
      messages: [],
    }
    const snapshot = JSON.stringify(original)
    injectContract(original, FLASH, PRO)
    expect(JSON.stringify(original)).toBe(snapshot)
  })
})

describe('advisorToolDefinition', () => {
  it('declares the advisor tool with a question parameter', () => {
    expect(advisorToolDefinition.name).toBe(ADVISOR_TOOL_NAME)
    expect(advisorToolDefinition.name).toBe('advisor')
    expect(advisorToolDefinition.input_schema['required']).toContain('question')
    const props = advisorToolDefinition.input_schema['properties'] as Record<string, { type: string }>
    expect(props['question'].type).toBe('string')
  })

  it('carries the full usage guidance in its description (no separate system fragment needed)', () => {
    const desc = advisorToolDefinition.description
    expect(desc).toMatch(/ambiguous/i)
    expect(desc).toMatch(/non-trivial trade-offs/i)
    expect(desc).toMatch(/tool.*returned.*unexpected/i)
    expect(desc).toMatch(/2\+ failed attempts/i)
    expect(desc).toMatch(/cross-file/i)
    expect(desc).toMatch(/question/)
    expect(desc).toMatch(/synthesize pro/i)
    expect(desc).toMatch(/user sees only/i)
    expect(desc).toMatch(/when NOT/i)
    expect(desc).toMatch(/trivial/i)
  })
})

describe('injectAdvisorTool()', () => {
  it('appends the advisor tool definition to the tools array', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'foo', description: '', input_schema: { type: 'object' } }],
    } as Record<string, unknown>)
    expect(Array.isArray(out['tools'])).toBe(true)
    expect(out['tools']).toHaveLength(2)
    const advisorAdded = (out['tools'] as Array<Record<string, unknown>>).some(
      (t) => t['name'] === ADVISOR_TOOL_NAME
    )
    expect(advisorAdded).toBe(true)
    expect((out['tools'] as Array<Record<string, unknown>>)[0]['name']).toBe('foo')
  })

  it('creates a tools array when none exists', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      messages: [{ role: 'user', content: 'hi' }],
    } as Record<string, unknown>)
    expect(out['tools']).toHaveLength(1)
    expect((out['tools'] as Array<Record<string, unknown>>)[0]['name']).toBe(ADVISOR_TOOL_NAME)
  })

  it('does NOT modify the system field', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      system: 'You are a coding assistant.',
      messages: [{ role: 'user', content: 'q' }],
    } as Record<string, unknown>)
    expect(out['system'] as string).toBe('You are a coding assistant.')
  })

  it('does NOT add a system field when none exists', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      messages: [{ role: 'user', content: 'hi' }],
    } as Record<string, unknown>)
    expect(out['messages']).toHaveLength(1)
    expect((out['messages'] as Array<Record<string, unknown>>)[0]).toEqual({ role: 'user', content: 'hi' })
  })

  it('is idempotent — does not double-inject the tool', () => {
    const once = injectAdvisorTool({
      model: FLASH,
      messages: [{ role: 'system', content: 'Hi' }],
    } as Record<string, unknown>)
    const twice = injectAdvisorTool(once)
    const advisorCount = (twice['tools'] as Array<Record<string, unknown>>).filter(
      (t) => t['name'] === ADVISOR_TOOL_NAME
    ).length
    expect(advisorCount).toBe(1)
    const sys = (twice['messages'] as Array<Record<string, unknown>>).find((m: Record<string, unknown>) => m['role'] === 'system')
    expect(sys?.['content']).toBe('Hi')
  })

  it('detects an existing advisor tool by name (idempotent)', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [advisorToolDefinition],
    } as Record<string, unknown>)
    expect(out['tools']).toHaveLength(1)
    expect(out['messages']).toHaveLength(1)
    expect((out['messages'] as Array<Record<string, unknown>>)[0]).toEqual({ role: 'user', content: 'hi' })
  })

  it('preserves all other top-level fields on the body', () => {
    const out = injectAdvisorTool({
      model: FLASH,
      messages: [],
      temperature: 0.7,
      top_p: 0.9,
      tool_choice: { type: 'auto' },
    } as Record<string, unknown>)
    expect(out['temperature'] as number).toBe(0.7)
    expect(out['top_p'] as number).toBe(0.9)
    expect(out['tool_choice']).toEqual({ type: 'auto' })
  })

  it('does not mutate the input', () => {
    const original: Record<string, unknown> = {
      model: FLASH,
      messages: [{ role: 'system' as const, content: 'Hi' }],
      tools: [{ name: 'foo', description: '', input_schema: { type: 'object' } }],
    }
    const snapshot = JSON.stringify(original)
    injectAdvisorTool(original)
    expect(JSON.stringify(original)).toBe(snapshot)
  })

  it('composes cleanly with injectContract()', () => {
    const out = injectContract(
      injectAdvisorTool({
        model: FLASH,
        messages: [{ role: 'user', content: 'hi' }],
      } as Record<string, unknown>),
      FLASH,
      PRO,
    )
    expect(out['system'] as string).toContain('[autodev-escalate-contract]')
    expect(Array.isArray(out['tools'])).toBe(true)
    const hasAdvisor = (out['tools'] as Array<Record<string, unknown>>).some(
      (t) => t['name'] === ADVISOR_TOOL_NAME
    )
    expect(hasAdvisor).toBe(true)
  })
})
