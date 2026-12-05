import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { runGate, type GateInput } from './index'

const scene = (id: string, t0: number, t1: number, body = '<Rise str="NSA" />') =>
  `import { Rise } from '../kit/draw'\nimport type { CraftScene } from '../kit/clock'\n` +
  `function Draw() { return (<>${body}</>) }\n` +
  `export const ${id}: CraftScene = { id: '${id}', t0: ${t0}, t1: ${t1}, tone: 'ink', cap: true, Draw }\n`

const plan = [
  { id: 'hook', t0: 0, t1: 3 },
  { id: 'body', t0: 3, t1: 9 },
  { id: 'close', t0: 9, t1: 12 },
]

const base = (over: Partial<GateInput> = {}): GateInput => ({
  scenes: [
    { id: 'hook', code: scene('hook', 0, 3) },
    { id: 'body', code: scene('body', 3, 9) },
    { id: 'close', code: scene('close', 9, 12) },
  ],
  plan,
  narration: 'The NSA says move to post-quantum cryptography.',
  facts: ['NSA advises PQC.'],
  config: { maxFallbackScenes: 2, requireHonestyLint: true },
  logger: pino({ level: 'silent' }),
  ...over,
})

describe('runGate', () => {
  it('passes when every scene is clean', () => {
    const r = runGate(base())
    expect(r.ok).toBe(true)
    expect(r.failing).toEqual([])
    expect(r.fallbackCount).toBe(0)
    expect(r.scenes.map((s) => s.ok)).toEqual([true, true, true])
  })

  it('lists flagged tokens for the fixer, per scene', () => {
    const input = base()
    input.scenes[1] = { id: 'body', code: scene('body', 3, 9, '<Rise str="POC" /><b>2031</b>') }
    const r = runGate(input)
    expect(r.ok).toBe(false)
    expect(r.failing).toHaveLength(1)
    const fix = r.failing[0]!
    expect(fix.id).toBe('body')
    expect(fix.honesty.map((f) => f.token).sort()).toEqual(['2031', 'POC'])
    expect(fix.safety).toEqual([])
    expect(r.reasons).toContain('body:honesty:2031')
    expect(r.reasons).toContain('body:honesty:POC')
  })

  it('reports safety and structure problems per scene', () => {
    const input = base()
    input.scenes[0] = { id: 'hook', code: scene('hook', 0, 3, `{fetch('/x')}`) }
    input.scenes[2] = { id: 'close', code: scene('close', 9, 13) }
    const r = runGate(input)
    const byId = Object.fromEntries(r.failing.map((f) => [f.id, f]))
    expect(byId.hook?.safety.map((i) => i.token)).toContain('fetch')
    expect(byId.close?.structure.map((i) => i.code)).toContain('time_t1')
    expect(r.reasons).toContain('hook:safety:fetch')
    expect(r.reasons).toContain('close:structure:time_t1')
  })

  it('skips the honesty check when the profile does not require it', () => {
    const input = base({ config: { maxFallbackScenes: 2, requireHonestyLint: false } })
    input.scenes[1] = { id: 'body', code: scene('body', 3, 9, '<Rise str="POC" />') }
    expect(runGate(input).ok).toBe(true)
  })

  it('still runs safety and structure when honesty is off', () => {
    const input = base({ config: { maxFallbackScenes: 2, requireHonestyLint: false } })
    input.scenes[1] = { id: 'body', code: scene('body', 3, 9, '{eval("1")}') }
    expect(runGate(input).ok).toBe(false)
  })

  it('treats a planned scene without code as failing', () => {
    const input = base()
    input.scenes = input.scenes.slice(0, 2)
    const r = runGate(input)
    expect(r.failing.map((f) => f.id)).toEqual(['close'])
    expect(r.reasons).toContain('close:structure:missing')
  })

  it('flags a scene that is not in the plan', () => {
    const input = base()
    input.scenes.push({ id: 'extra', code: scene('extra', 12, 14) })
    const r = runGate(input)
    expect(r.failing.map((f) => f.id)).toEqual(['extra'])
    expect(r.reasons).toContain('extra:structure:unplanned')
  })

  it('trusts fallback scenes and counts them', () => {
    const input = base()
    input.scenes[1] = {
      id: 'body',
      code: scene('body', 3, 9, '<Rise str="POC" />'),
      fallback: true,
    }
    const r = runGate(input)
    expect(r.ok).toBe(true)
    expect(r.fallbacks).toEqual(['body'])
    expect(r.fallbackCount).toBe(1)
    expect(r.fallbackBudgetExceeded).toBe(false)
    expect(r.scenes[1]).toMatchObject({ id: 'body', fallback: true, ok: true })
  })

  it('fails when fallbacks exceed gate.maxFallbackScenes', () => {
    const input = base({ config: { maxFallbackScenes: 1, requireHonestyLint: true } })
    input.scenes = input.scenes.map((s, i) => (i < 2 ? { ...s, fallback: true } : s))
    const r = runGate(input)
    expect(r.fallbackCount).toBe(2)
    expect(r.fallbackBudgetExceeded).toBe(true)
    expect(r.ok).toBe(false)
    expect(r.failing).toEqual([])
    expect(r.reasons).toContain('gate:fallbacks:2>1')
  })

  it('allows exactly the budget', () => {
    const input = base({ config: { maxFallbackScenes: 2, requireHonestyLint: true } })
    input.scenes = input.scenes.map((s, i) => (i < 2 ? { ...s, fallback: true } : s))
    expect(runGate(input).ok).toBe(true)
  })

  it('passes sample components and allowlist through to honesty', () => {
    const input = base({ allow: ['TLS'], sampleComponents: ['Plot'] })
    input.scenes[0] = {
      id: 'hook',
      code: scene('hook', 0, 3, '<Rise str="TLS" /><Plot rows={["9.9"]} />'),
    }
    expect(runGate(input).ok).toBe(true)
  })

  it('logs scene ids and tokens without scene code', () => {
    const lines: string[] = []
    const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(s) })
    const input = base({ logger, jobId: 'job-1' })
    const marker = 'SENTINELCODE'
    input.scenes[1] = {
      id: 'body',
      code: scene('body', 3, 9, `<Rise str="POC" />{/* ${marker} */}`),
    }
    runGate(input)
    const text = lines.join('')
    expect(text).toContain('job-1')
    expect(text).toContain('body')
    expect(text).toContain('POC')
    expect(text).not.toContain(marker)
  })
})
