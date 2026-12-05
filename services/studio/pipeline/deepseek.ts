export type TokenUsage = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export const DEEPSEEK_MODEL = 'deepseek-flash'
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/anthropic'
export const DEEPSEEK_KEY = 'DEEPSEEK_API_KEY'

const MTOK = 1_000_000
const PEAK = { input: 0.3, output: 1.2, cacheRead: 0.006 }
const OFF_PEAK = { input: 0.15, output: 0.6, cacheRead: 0.003 }

/** Peak is 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday (api-docs.deepseek.com/quick_start/pricing). */
export function deepseekPeak(at: Date): boolean {
  const day = at.getUTCDay()
  const hour = at.getUTCHours()
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
}

/** Cache writes bill as ordinary input, so only cache reads get their own price. */
export function deepseekCostUsd(usage: TokenUsage, at: Date = new Date()): number {
  const card = deepseekPeak(at) ? PEAK : OFF_PEAK
  const fresh = (usage.inputTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return (
    (fresh * card.input + (usage.cacheReadTokens ?? 0) * card.cacheRead +
      (usage.outputTokens ?? 0) * card.output) /
    MTOK
  )
}

/**
 * The prod Claude client talks to api.anthropic.com. This fetch sends the same request to DeepSeek's
 * Anthropic-format endpoint instead and drops cache_control, which DeepSeek does not read (it caches
 * on its own). The Claude key never reaches this fetch: the stage passes the DeepSeek key.
 */
export function deepseekFetch(inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const target = `${DEEPSEEK_BASE_URL}${url.pathname}${url.search}`
    const body = typeof init?.body === 'string' ? init.body.replace(/,?"cache_control":\{[^}]*\}/g, '') : init?.body
    return inner(target, { ...init, body })
  }
}
