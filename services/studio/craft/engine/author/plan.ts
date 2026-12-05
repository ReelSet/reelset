import { authorLog, call } from './call'
import { NotJsonError, jsonOf } from './parse'
import type { AuthorCtx, AuthorReel, PlannedScene, Tone } from './types'

export const MIN_SCENES = 6
export const MAX_SCENES = 18
export const MIN_SCENE_SECONDS = 1.2
export const PLAN_RETRIES = 2
/** Drift under this is snapped to the neighbouring cut without bothering the model. */
const SNAP = 0.05
const ID_RE = /^[a-z][a-zA-Z0-9]{1,23}$/
const TONES: readonly string[] = ['ink', 'bone', 'lime']

export class PlanError extends Error {
  constructor(readonly errors: string[]) {
    super(`no usable scene plan: ${errors.slice(0, 4).join('; ')}`)
    this.name = 'PlanError'
  }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000
const q = (id: string) => JSON.stringify(id.slice(0, 30))
const text = (v: unknown) => (typeof v === 'string' ? v : '')

export const planLine = (s: PlannedScene): string =>
  `${s.id} ${s.t0.toFixed(2)}-${s.t1.toFixed(2)} ${s.tone}${s.exit ? ' exit:up' : ''}${s.clip ? ` clip:${s.clip}` : ''}: ${s.beat} -> ${s.treatment} -> focal: ${s.focal} -> ${s.cause}`

function normalize(raw: unknown, index: number, errors: string[]): PlannedScene | null {
  if (!raw || typeof raw !== 'object') {
    errors.push(`scene ${index}: not an object`)
    return null
  }
  const r = raw as Record<string, unknown>
  if (typeof r.t0 !== 'number' || typeof r.t1 !== 'number' || !isFinite(r.t0 + r.t1)) {
    errors.push(`scene ${index}: t0 and t1 must be numbers`)
    return null
  }
  return {
    id: text(r.id),
    t0: round3(r.t0),
    t1: round3(r.t1),
    tone: text(r.tone) as Tone,
    exit: r.exit === 'up' ? 'up' : null,
    clip: typeof r.clip === 'string' && r.clip ? r.clip : null,
    beat: text(r.beat),
    treatment: text(r.treatment),
    focal: text(r.focal),
    cause: text(r.cause),
  }
}

export function validatePlan(
  raw: unknown,
  endAt: number,
  clipKeys: string[],
): { scenes: PlannedScene[]; errors: string[] } {
  const errors: string[] = []
  const list = (raw as { scenes?: unknown } | null)?.scenes
  if (!Array.isArray(list)) return { scenes: [], errors: ['scenes must be an array'] }
  const scenes = list
    .map((r, i) => normalize(r, i, errors))
    .filter((s): s is PlannedScene => s !== null)
    .sort((a, b) => a.t0 - b.t0)

  if (scenes.length < MIN_SCENES || scenes.length > MAX_SCENES)
    errors.push(`need ${MIN_SCENES} to ${MAX_SCENES} scenes, got ${scenes.length}`)

  const ids = new Set<string>()
  const used = new Set<string>()
  scenes.forEach((s, i) => {
    if (s.id === 'end') errors.push(`scene ${i}: reserved id "end"`)
    else if (!ID_RE.test(s.id)) errors.push(`scene ${i}: malformed id ${q(s.id)}`)
    else if (ids.has(s.id)) errors.push(`scene ${i}: duplicate id ${q(s.id)}`)
    ids.add(s.id)
    if (!TONES.includes(s.tone)) errors.push(`${s.id}: tone must be ink, bone or lime`)
    if (s.clip !== null) {
      if (!clipKeys.includes(s.clip)) errors.push(`${s.id}: unknown clip ${s.clip}`)
      else if (used.has(s.clip)) errors.push(`${s.id}: clip ${s.clip} is used twice`)
      used.add(s.clip)
    }
  })

  const first = scenes[0]
  const last = scenes[scenes.length - 1]
  if (first) {
    if (Math.abs(first.t0) <= SNAP) first.t0 = 0
    else errors.push(`the first scene must start at 0, not ${first.t0}`)
  }
  if (last) {
    if (Math.abs(last.t1 - endAt) <= SNAP) last.t1 = endAt
    else errors.push(`the last scene must end at ${endAt}, not ${last.t1}`)
  }
  for (let i = 1; i < scenes.length; i++) {
    const prev = scenes[i - 1]!
    const cur = scenes[i]!
    const gap = cur.t0 - prev.t1
    if (Math.abs(gap) <= SNAP) prev.t1 = cur.t0
    else
      errors.push(
        `${gap > 0 ? 'gap' : 'overlap'} of ${Math.abs(gap).toFixed(2)} s before ${cur.id}`,
      )
  }
  for (const s of scenes)
    if (s.t1 - s.t0 < MIN_SCENE_SECONDS - 1e-6) errors.push(`${s.id}: shorter than 1.2 s`)
  return { scenes, errors }
}

const slug = (id: string, index: number) => {
  const cleaned = id.replace(/[^a-zA-Z0-9]/g, '')
  const lower = cleaned.charAt(0).toLowerCase() + cleaned.slice(1)
  return ID_RE.test(lower) ? lower : `scene${index + 1}`
}

/** Fixes what needs no model: ids, tones, clips and the cuts between scenes. */
export function repairPlan(
  scenes: PlannedScene[],
  endAt: number,
  clipKeys: string[],
): PlannedScene[] {
  const sorted = [...scenes].sort((a, b) => a.t0 - b.t0).map((s) => ({ ...s }))
  const ids = new Set<string>()
  const used = new Set<string>()
  sorted.forEach((s, i) => {
    let id = slug(s.id, i)
    if (id === 'end') id = `scene${i + 1}`
    for (let n = 2; ids.has(id); n++) id = `${slug(s.id, i).slice(0, 21)}${n}`
    ids.add(id)
    s.id = id
    if (!TONES.includes(s.tone)) s.tone = 'ink'
    if (s.clip !== null && (!clipKeys.includes(s.clip) || used.has(s.clip))) s.clip = null
    if (s.clip !== null) used.add(s.clip)
  })
  if (sorted.length) {
    sorted[0]!.t0 = 0
    sorted[sorted.length - 1]!.t1 = endAt
    for (let i = 0; i < sorted.length - 1; i++) sorted[i]!.t1 = sorted[i + 1]!.t0
  }
  return sorted
}

export async function planScenes(
  ctx: AuthorCtx,
  reel: AuthorReel,
): Promise<{ scenes: PlannedScene[]; attempts: number }> {
  const log = authorLog(ctx)
  const clipKeys = reel.clips.map((c) => c.key)
  const task = ctx.prompt('planTask', { endAt: reel.endCardAt })
  let feedback = ''
  let last: PlannedScene[] = []
  let errors: string[] = []

  for (let attempt = 1; attempt <= PLAN_RETRIES + 1; attempt++) {
    const reply = await call(ctx, 'plan', 'planner', feedback ? `${task}\n\n${feedback}` : task)
    try {
      const v = validatePlan(jsonOf(reply.text), reel.endCardAt, clipKeys)
      if (v.errors.length === 0) {
        log.info({ attempt, scenes: v.scenes.length }, 'plan accepted')
        return { scenes: v.scenes, attempts: attempt }
      }
      last = v.scenes
      errors = v.errors
      log.warn({ attempt, errors: v.errors.slice(0, 6) }, 'plan invalid')
      feedback = ctx.prompt('planFeedbackInvalid', {
        errors: v.errors.join('\n'),
        previousPlan: JSON.stringify({ scenes: v.scenes }),
      })
    } catch (err) {
      if (!(err instanceof NotJsonError)) throw err
      errors = [err.detail]
      log.warn({ attempt, problem: err.detail }, 'plan reply was not JSON')
      feedback = ctx.prompt('planFeedbackNotJson', { parseError: err.detail })
    }
  }

  if (last.length) {
    const repaired = repairPlan(last, reel.endCardAt, clipKeys)
    const v = validatePlan({ scenes: repaired }, reel.endCardAt, clipKeys)
    if (v.errors.length === 0) {
      log.warn({ scenes: v.scenes.length }, 'plan repaired without the model')
      return { scenes: v.scenes, attempts: PLAN_RETRIES + 1 }
    }
    errors = v.errors
  }
  throw new PlanError(errors)
}
