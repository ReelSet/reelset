import { describe, expect, it, vi } from 'vitest'
import { DEEPSEEK_BASE_URL, deepseekCostUsd, deepseekFetch, deepseekPeak } from './deepseek'

describe('deepseekPeak', () => {
  it('is peak on weekday mornings UTC and off-peak otherwise', () => {
    expect(deepseekPeak(new Date('2026-12-04T02:00:00Z'))).toBe(true)
    expect(deepseekPeak(new Date('2026-12-04T07:30:00Z'))).toBe(true)
    expect(deepseekPeak(new Date('2026-12-04T05:00:00Z'))).toBe(false)
    expect(deepseekPeak(new Date('2026-12-04T22:00:00Z'))).toBe(false)
    expect(deepseekPeak(new Date('2026-12-05T02:00:00Z'))).toBe(false)
  })
})

describe('deepseekCostUsd', () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 0,
  }
  it('prices off-peak at half the peak card', () => {
    expect(deepseekCostUsd(usage, new Date('2026-12-04T22:00:00Z'))).toBeCloseTo(0.753, 6)
    expect(deepseekCostUsd(usage, new Date('2026-12-04T02:00:00Z'))).toBeCloseTo(1.506, 6)
  })
  it('bills cache writes as fresh input', () => {
    const cost = deepseekCostUsd(
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000 },
      new Date('2026-12-04T22:00:00Z'),
    )
    expect(cost).toBeCloseTo(0.15, 6)
  })
})

describe('deepseekFetch', () => {
  it('sends the request to DeepSeek and drops cache_control', async () => {
    const inner = vi.fn(async () => new Response('{}'))
    const body = JSON.stringify({
      model: 'deepseek-flash',
      system: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
    })
    await deepseekFetch(inner as unknown as typeof fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body,
    })
    const [url, init] = inner.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`${DEEPSEEK_BASE_URL}/v1/messages`)
    expect(String(init.body)).not.toContain('cache_control')
    expect(JSON.parse(String(init.body)).system[0].text).toBe('hi')
  })
})
