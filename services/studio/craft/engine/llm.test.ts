import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import type { CraftProfileConfig, ModelCard } from '../../contract/job'
import {
  EmptyReplyError,
  LlmCallError,
  MaxTokensError,
  MissingKeyError,
  RefusalError,
  VisionUnsupportedError,
  createLlm,
  type LlmClient,
} from './llm'
import { BudgetExceededError, Meter } from './meter'

const CLAUDE_KEY = 'sk-sentinel-claude-0123456789'
const DEEP_KEY = 'sk-sentinel-deep-9876543210'

const claudeCard: ModelCard = {
  id: 'claude-x',
  provider: 'anthropic',
  apiModel: 'claude-x-1',
  baseUrl: null,
  keyEnv: 'TEST_CLAUDE_KEY',
  price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  vision: true,
  maxOutput: 64_000,
}
const deepCard: ModelCard = {
  id: 'deep-x',
  provider: 'anthropic',
  apiModel: 'deep-x-1',
  baseUrl: 'https://deep.example.test/anthropic',
  keyEnv: 'TEST_DEEP_KEY',
  price: {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0.15,
    peak: { days: [1, 2, 3, 4, 5], utcHours: [1, 2, 3, 6, 7, 8, 9], factor: 2 },
  },
  vision: false,
  maxOutput: 10_000,
}

const role = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  maxTokens: 1000,
  ...extra,
})
const roles = {
  planner: role('claude-x', { effort: 'high', thinking: 'adaptive' }),
  writer: role('deep-x', { effort: 'low', thinking: 'off' }),
  fixer: role('claude-x', { thinking: 'off' }),
  reviewer: role('claude-x'),
} as unknown as CraftProfileConfig['roles']

const silent = pino({ level: 'silent' })

type Params = Record<string, any>
type Reply = {
  text?: string
  stop?: string
  usage?: Partial<Record<string, number>>
  blocks?: unknown[]
}

function fakeMessage(r: Reply) {
  return {
    stop_reason: r.stop ?? 'end_turn',
    model: 'm',
    content: r.blocks ?? (r.text === undefined ? [] : [{ type: 'text', text: r.text }]),
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      ...r.usage,
    },
  }
}

function harness(replies: (Reply | Error)[], opts: { now?: Date; budget?: number } = {}) {
  const calls: { cfg: { apiKey: string; baseURL?: string }; params: Params }[] = []
  const queue = [...replies]
  const clientFactory = vi.fn((cfg: { apiKey: string; baseURL?: string }): LlmClient => ({
    messages: {
      stream: (params: Params) => ({
        finalMessage: async () => {
          calls.push({ cfg, params })
          const next = queue.shift()
          if (next instanceof Error) throw next
          return fakeMessage(next ?? { text: 'ok' }) as never
        },
      }),
    },
  }))
  const meter = new Meter(opts.budget ?? 5)
  const llm = createLlm({
    jobId: 'job1',
    roles,
    models: { 'claude-x': claudeCard, 'deep-x': deepCard },
    system: 'SHARED PREFIX',
    meter,
    logger: silent,
    env: { TEST_CLAUDE_KEY: CLAUDE_KEY, TEST_DEEP_KEY: DEEP_KEY },
    now: () => opts.now ?? new Date('2026-12-06T12:00:00Z'),
    clientFactory,
  })
  return { llm, meter, calls, clientFactory }
}

describe('callRole request shape', () => {
  it('sends Claude the cached system prefix, the role thinking and effort, and no base url', async () => {
    const { llm, calls } = harness([{ text: 'hello' }])
    const res = await llm.callRole('planner', 'do it')
    expect(res.text).toBe('hello')
    const { cfg, params } = calls[0]!
    expect(cfg.baseURL).toBeUndefined()
    expect(cfg.apiKey).toBe(CLAUDE_KEY)
    expect(params.model).toBe('claude-x-1')
    expect(params.max_tokens).toBe(1000)
    expect(params.system).toEqual([
      { type: 'text', text: 'SHARED PREFIX', cache_control: { type: 'ephemeral' } },
    ])
    expect(params.thinking).toEqual({ type: 'adaptive' })
    expect(params.output_config).toEqual({ effort: 'high' })
    expect(params.messages).toEqual([{ role: 'user', content: 'do it' }])
  })

  it('sends DeepSeek its base url and key, with no cache_control anywhere', async () => {
    const { llm, calls } = harness([{ text: 'hi' }])
    await llm.callRole('writer', [{ type: 'text', text: 'scene 1' }])
    const { cfg, params } = calls[0]!
    expect(cfg.baseURL).toBe('https://deep.example.test/anthropic')
    expect(cfg.apiKey).toBe(DEEP_KEY)
    expect(params.model).toBe('deep-x-1')
    expect(JSON.stringify(params)).not.toContain('cache_control')
    expect(params.system).toEqual([{ type: 'text', text: 'SHARED PREFIX' }])
    expect(params.thinking).toEqual({ type: 'disabled' })
    expect(params.output_config).toEqual({ effort: 'low' })
  })

  it('omits thinking and effort when the role does not set them', async () => {
    const { llm, calls } = harness([{ text: 'a' }])
    await llm.callRole('reviewer', 'x')
    expect(calls[0]!.params.thinking).toBeUndefined()
    expect(calls[0]!.params.output_config).toBeUndefined()
  })

  it('maps thinking off on Claude to disabled', async () => {
    const { llm, calls } = harness([{ text: 'a' }])
    await llm.callRole('fixer', 'x')
    expect(calls[0]!.params.thinking).toEqual({ type: 'disabled' })
  })

  it('works for every role that has a model row', async () => {
    const { llm } = harness([{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }])
    for (const r of ['planner', 'writer', 'fixer', 'reviewer'] as const) {
      expect((await llm.callRole(r, 'x')).text).toBeTruthy()
    }
  })

  it('joins several text blocks and ignores thinking blocks', async () => {
    const { llm } = harness([
      {
        blocks: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'one ' },
          { type: 'text', text: 'two' },
        ],
      },
    ])
    expect((await llm.callRole('planner', 'x')).text).toBe('one two')
  })

  it('rejects images for a model without vision', async () => {
    const { llm, calls } = harness([])
    await expect(
      llm.callRole('writer', [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
      ]),
    ).rejects.toBeInstanceOf(VisionUnsupportedError)
    expect(calls).toHaveLength(0)
  })

  it('rejects a role that is not configured or whose model is missing', async () => {
    const { llm } = harness([])
    await expect(llm.callRole('imageCaption', 'x')).rejects.toThrow(/imageCaption/)
  })
})

describe('cost', () => {
  it('prices the call from the model row and records it on the meter', async () => {
    const { llm, meter } = harness([
      {
        text: 'a',
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_read_input_tokens: 500_000,
          cache_creation_input_tokens: 200_000,
        },
      },
    ])
    const res = await llm.callRole('planner', 'x')
    const expected = 4 + 2 + 0.1 + 1
    expect(res.usd).toBeCloseTo(expected, 9)
    expect(meter.report().totalUsd).toBeCloseTo(expected, 9)
    expect(meter.report().roles.planner).toMatchObject({
      calls: 1,
      input: 1_000_000,
      output: 100_000,
      cacheRead: 500_000,
      cacheWrite: 200_000,
    })
  })

  it('doubles a peak-hour call and not an off-peak one', async () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0 }
    const peak = harness([{ text: 'a', usage }], { now: new Date('2026-12-07T02:00:00Z') })
    const off = harness([{ text: 'a', usage }], { now: new Date('2026-12-07T05:00:00Z') })
    expect((await peak.llm.callRole('writer', 'x')).usd).toBeCloseTo(0.3, 9)
    expect((await off.llm.callRole('writer', 'x')).usd).toBeCloseTo(0.15, 9)
  })
})

describe('budget', () => {
  it('refuses the call once the budget is spent, without calling the model', async () => {
    const { llm, calls } = harness(
      [{ text: 'a', usage: { input_tokens: 1_000_000, output_tokens: 0 } }],
      { budget: 4 },
    )
    await llm.callRole('planner', 'x')
    await expect(llm.callRole('planner', 'x')).rejects.toBeInstanceOf(BudgetExceededError)
    expect(calls).toHaveLength(1)
  })
})

describe('max_tokens', () => {
  it('retries once at 1.6x and meters both calls', async () => {
    const { llm, calls, meter } = harness([
      { text: 'cut', stop: 'max_tokens' },
      { text: 'full', stop: 'end_turn' },
    ])
    const res = await llm.callRole('planner', 'x')
    expect(res.text).toBe('full')
    expect(calls.map((c) => c.params.max_tokens)).toEqual([1000, 1600])
    expect(meter.report().roles.planner!.calls).toBe(2)
  })

  it('caps the retry at the model max output', async () => {
    const { llm, calls } = harness([{ text: 'cut', stop: 'max_tokens' }, { text: 'full' }])
    roles.writer!.maxTokens = 8000
    await llm.callRole('writer', 'x')
    expect(calls.map((c) => c.params.max_tokens)).toEqual([8000, 10_000])
    roles.writer!.maxTokens = 1000
  })

  it('does not retry when already at the cap, and throws typed after one retry', async () => {
    const capped = harness([{ text: 'cut', stop: 'max_tokens' }])
    roles.writer!.maxTokens = 10_000
    await expect(capped.llm.callRole('writer', 'x')).rejects.toBeInstanceOf(MaxTokensError)
    expect(capped.calls).toHaveLength(1)
    roles.writer!.maxTokens = 1000

    const twice = harness([
      { text: 'cut', stop: 'max_tokens' },
      { text: 'cut', stop: 'max_tokens' },
      { text: 'never' },
    ])
    await expect(twice.llm.callRole('planner', 'x')).rejects.toBeInstanceOf(MaxTokensError)
    expect(twice.calls).toHaveLength(2)
  })

  it('does not retry past the budget', async () => {
    const { llm, calls } = harness(
      [{ text: 'cut', stop: 'max_tokens', usage: { input_tokens: 1_000_000 } }],
      { budget: 4 },
    )
    await expect(llm.callRole('planner', 'x')).rejects.toBeInstanceOf(BudgetExceededError)
    expect(calls).toHaveLength(1)
  })
})

describe('typed reply errors', () => {
  it('throws RefusalError on a refusal and still meters the call', async () => {
    const { llm, meter } = harness([{ text: '', stop: 'refusal' }])
    await expect(llm.callRole('planner', 'x')).rejects.toBeInstanceOf(RefusalError)
    expect(meter.report().roles.planner!.calls).toBe(1)
  })

  it('throws EmptyReplyError on an empty or whitespace reply', async () => {
    const { llm } = harness([{ blocks: [] }, { text: '   \n' }])
    await expect(llm.callRole('planner', 'x')).rejects.toBeInstanceOf(EmptyReplyError)
    await expect(llm.callRole('planner', 'x')).rejects.toBeInstanceOf(EmptyReplyError)
  })
})

describe('keys', () => {
  it('throws MissingKeyError naming the variable, not a value', async () => {
    const llm = createLlm({
      jobId: 'j',
      roles,
      models: { 'claude-x': claudeCard, 'deep-x': deepCard },
      system: 's',
      meter: new Meter(1),
      env: {},
      logger: silent,
      clientFactory: vi.fn(),
    })
    const err = await llm.callRole('planner', 'x').catch((e) => e)
    expect(err).toBeInstanceOf(MissingKeyError)
    expect(err.message).toContain('TEST_CLAUDE_KEY')
  })

  it('never lets a key reach an error, even when the client echoes it', async () => {
    const boom = new Error(`401 invalid x-api-key ${CLAUDE_KEY} and ${DEEP_KEY}`)
    ;(boom as any).headers = { 'x-api-key': CLAUDE_KEY }
    const { llm } = harness([boom, boom])
    for (const r of ['planner', 'writer'] as const) {
      const err = await llm.callRole(r, 'x').catch((e) => e)
      expect(err).toBeInstanceOf(LlmCallError)
      const dump = [err.message, err.stack, JSON.stringify(err), String(err.cause ?? '')].join('|')
      expect(dump).not.toContain(CLAUDE_KEY)
      expect(dump).not.toContain(DEEP_KEY)
      expect(dump).not.toContain('sentinel')
    }
  })

  it('does not log keys', async () => {
    const lines: string[] = []
    const stream = { write: (s: string) => void lines.push(s) }
    const logger = pino({ level: 'debug' }, stream)
    const llm = createLlm({
      jobId: 'j',
      roles,
      models: { 'claude-x': claudeCard, 'deep-x': deepCard },
      system: 's',
      meter: new Meter(1),
      env: { TEST_CLAUDE_KEY: CLAUDE_KEY, TEST_DEEP_KEY: DEEP_KEY },
      logger,
      clientFactory: () => ({
        messages: {
          stream: () => ({ finalMessage: async () => fakeMessage({ text: 'a' }) as never }),
        },
      }),
    })
    await llm.callRole('planner', 'x')
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('')).not.toContain('sentinel')
    expect(lines.join('')).toContain('"jobId":"j"')
  })
})

describe('default client over mocked http', () => {
  function sse(events: [string, unknown][]): Response {
    const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  it('streams to the card base url with the key header and parses the final message', async () => {
    const seen: { url: string; key: string | null; body: string }[] = []
    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const headers = new Headers(init?.headers)
      seen.push({
        url: String(input instanceof Request ? input.url : input),
        key: headers.get('authorization'),
        body: String(init?.body ?? ''),
      })
      return sse([
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'deep-x-1',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 12, output_tokens: 1 },
            },
          },
        ],
        [
          'content_block_start',
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'streamed' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 7 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ])
    })
    const llm = createLlm({
      jobId: 'j',
      roles,
      models: { 'claude-x': claudeCard, 'deep-x': deepCard },
      system: 's',
      meter: new Meter(1),
      env: { TEST_CLAUDE_KEY: CLAUDE_KEY, TEST_DEEP_KEY: DEEP_KEY },
      logger: silent,
      fetch: fetchMock as unknown as typeof fetch,
    })
    const res = await llm.callRole('writer', 'x')
    expect(res.text).toBe('streamed')
    expect(res.usage.output).toBe(7)
    expect(seen[0]!.url.startsWith('https://deep.example.test/anthropic/')).toBe(true)
    expect(seen[0]!.key).toBe(`Bearer ${DEEP_KEY}`)
    expect(JSON.parse(seen[0]!.body).stream).toBe(true)
    expect(seen[0]!.body).not.toContain('cache_control')
  })
})
