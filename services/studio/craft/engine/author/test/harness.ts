import pino from 'pino'
import type { CraftProfileConfig, PromptSlot } from '../../../../contract/job'
import type { LlmContent, LlmResult } from '../../llm'
import { Meter } from '../../meter'
import type {
  AuthorCtx,
  AuthorReel,
  AuthorRole,
  PlannedScene,
  PromptVars,
  Workspace,
} from '../types'

export const SENTINEL = 'PROMPT-BODY-SENTINEL'

export const PROFILE: AuthorCtx['profile'] = {
  roles: {
    planner: { model: 'm', maxTokens: 1000 },
    writer: { model: 'm', maxTokens: 1000 },
    fixer: { model: 'm', maxTokens: 1000 },
  },
  stages: {
    screenshot: false,
    broll: { enabled: true, maxClips: 4, grade: 'lime' },
    review: { rounds: 0 },
    fixRounds: 2,
    concurrency: 2,
  },
  gate: { maxFallbackScenes: 2, requireHonestyLint: true },
} satisfies Pick<CraftProfileConfig, 'roles' | 'stages' | 'gate'>

export const SLOTS: PromptSlot[] = [
  'system',
  'guide',
  'examples',
  'planTask',
  'sceneTask',
  'fixTask',
  'reviewTask',
  'imageCaptionTask',
  'reelContext',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
]

export function fakePrompt(slot: PromptSlot, vars: PromptVars = {}): string {
  return `[${slot}] ${SENTINEL} ${JSON.stringify(vars)}`
}

export type Part = { slot: string; vars: Record<string, string | number> }
export type Call = {
  role: AuthorRole
  slot: string
  vars: Record<string, string | number>
  /** Every prompt row in the message, in order (a retry adds the feedback row). */
  parts: Part[]
  hasImage: boolean
}

export function parseContent(content: LlmContent): { parts: Part[]; hasImage: boolean } {
  const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content
  const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
  const parts = text
    .split('\n\n')
    .filter((p) => p.trim())
    .map((p) => {
      const m = /^\[(\w+)\] \S+ (\{.*\})$/s.exec(p.trim())
      if (!m) throw new Error(`unexpected content: ${p.slice(0, 80)}`)
      return { slot: m[1]!, vars: JSON.parse(m[2]!) as Part['vars'] }
    })
  return { parts, hasImage: blocks.some((b) => b.type === 'image') }
}

export const REEL: AuthorReel = {
  title: 'How pigeons navigate',
  sourceLabel: 'news',
  endCardAt: 30,
  words: [
    ['Pigeons', 0.2, 0.6],
    ['find', 0.7, 0.9],
    ['home', 1, 1.3],
    ['by', 1.4, 1.5],
    ['smell.', 1.6, 2],
    ['They', 3, 3.2],
    ['read', 3.3, 3.5],
    ['magnetic', 3.6, 4],
    ['fields', 4.1, 4.4],
    ['too.', 4.5, 4.8],
  ],
  facts: 'Pigeons use smell and magnetic fields. NSA is not involved.',
  images: [{ key: 'og', kind: 'og', w: 1200, h: 630, focus: [0.5, 0.4], about: 'a pigeon' }],
  clips: [
    { key: 'c1', about: 'birds in flight', seconds: 6, grade: 'lime' },
    { key: 'c2', about: 'a city roof', seconds: 5, grade: 'lime' },
  ],
}

export type PlanSpec = { n?: number; endAt?: number; clips?: Record<number, string> }

/** A contiguous plan of n scenes of equal length. */
export function planOf({ n = 6, endAt = 30, clips = {} }: PlanSpec = {}): PlannedScene[] {
  const len = endAt / n
  return Array.from({ length: n }, (_, i) => ({
    id: i === 0 ? 'hook' : `s${i}`,
    t0: +(i * len).toFixed(3),
    t1: i === n - 1 ? endAt : +((i + 1) * len).toFixed(3),
    tone: (['ink', 'bone', 'lime'] as const)[i % 3]!,
    exit: i === n - 2 ? ('up' as const) : null,
    clip: clips[i] ?? null,
    beat: `beat ${i}`,
    treatment: `treatment ${i}`,
    focal: i === 0 ? 'pigeons find home' : `focal ${i}`,
    cause: `cause ${i}`,
  }))
}

export const planJson = (plan: PlannedScene[]) =>
  '```json\n' + JSON.stringify({ scenes: plan }) + '\n```'

/** A scene file that parses, passes the gate and (with `marker`) can be made to fail on demand. */
export function sceneCode(
  s: Pick<PlannedScene, 'id' | 't0' | 't1' | 'tone' | 'exit'>,
  extra = '',
): string {
  return [
    "import { type CraftScene } from '../kit/clock'",
    "import { Rise } from '../kit/draw'",
    `// ${extra}`,
    'function Draw() {',
    '  return <Rise str="water" x={96} base={500} size={90} fam="BrikX" color="#fff" t0={0.2} />',
    '}',
    `export const ${s.id}: CraftScene = { id: '${s.id}', t0: ${s.t0}, t1: ${s.t1}, tone: '${s.tone}', cap: true,${s.exit ? " exit: 'up'," : ''} Draw }`,
    '',
  ].join('\n')
}

export const tsx = (code: string) => '```tsx\n' + code + '\n```'

export type FakeWorkspace = Workspace & {
  files: Map<string, string>
  prepared: { plan: PlannedScene[]; clipOf: Record<string, string> } | null
  renders: string[]
  writes: string[]
  compileRuns: number
}

export const COMPILE_BAD = 'COMPILE_BAD'
export const RUNTIME_BAD = 'RUNTIME_BAD'

/** Compile and render fail for any file whose text carries the marker. */
export function fakeWorkspace(): FakeWorkspace {
  const ws: FakeWorkspace = {
    files: new Map(),
    prepared: null,
    renders: [],
    writes: [],
    compileRuns: 0,
    async prepare(plan, clipOf) {
      ws.prepared = { plan, clipOf }
    },
    async writeScene(id, code) {
      ws.writes.push(id)
      ws.files.set(id, code)
    },
    async compile() {
      ws.compileRuns += 1
      const out = new Map<string, string[]>()
      for (const [id, code] of ws.files)
        if (code.includes(COMPILE_BAD))
          out.set(id, [`${id}.tsx(3,1): error TS2304: Cannot find name 'x'.`])
      return out
    },
    async renderCheck(scene) {
      ws.renders.push(scene.id)
      return ws.files.get(scene.id)?.includes(RUNTIME_BAD) ? 'TypeError: boom' : null
    },
    async sheet() {
      return Buffer.from('jpeg')
    },
  }
  return ws
}

export type Handler = (call: Call, content: LlmContent) => string | Error | Promise<string | Error>

export type Over = Partial<Omit<AuthorCtx, 'profile'>> & { profile?: Partial<AuthorCtx['profile']> }

export function makeCtx(handler: Handler, over: Over = {}) {
  const calls: Call[] = []
  const lines: Record<string, unknown>[] = []
  const meter = over.meter ?? new Meter(5)
  const workspace = (over.workspace as FakeWorkspace | undefined) ?? fakeWorkspace()
  let inflight = 0
  const peak = { value: 0 }
  const logger = pino(
    { level: 'debug' },
    { write: (chunk: string) => lines.push(JSON.parse(chunk) as Record<string, unknown>) },
  )
  const ctx: AuthorCtx = {
    jobId: 'job-1',
    itemId: 'item-1',
    prompt: fakePrompt,
    hasPrompt: () => true,
    promptRefs: [{ slot: 'system', name: 'craft.system', version: 1, sha256: 'a'.repeat(64) }],
    meter,
    workspace,
    logger,
    ...over,
    profile: { ...PROFILE, ...over.profile },
    callRole: async (role, content) => {
      const { parts, hasImage } = parseContent(content)
      const call: Call = { role, slot: parts[0]!.slot, vars: parts[0]!.vars, parts, hasImage }
      calls.push(call)
      inflight += 1
      peak.value = Math.max(peak.value, inflight)
      try {
        await new Promise((r) => setTimeout(r, 2))
        meter.check(role)
        const out = await handler(call, content)
        if (out instanceof Error) throw out
        const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }
        meter.add({ role, model: 'm', ...usage, usd: 0.01 })
        return { text: out, usd: 0.01, usage, stop: 'end_turn', attempts: 1 } satisfies LlmResult
      } finally {
        inflight -= 1
      }
    },
  }
  return { ctx, calls, lines, workspace, peak, meter }
}
