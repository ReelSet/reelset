import type { Logger } from 'pino'
import { checkHonesty, type HonestyFact, type HonestyFlag } from './honesty'
import { checkSafety, type GateIssue } from './safety'
import { checkStructure, type PlanEntry } from './structure'

export type { GateIssue, HonestyFlag, PlanEntry }
export { checkHonesty, checkSafety, checkStructure }

export type GateScene = { id: string; code: string; fallback?: boolean }

export type GateInput = {
  scenes: GateScene[]
  plan: PlanEntry[]
  narration: string
  facts?: HonestyFact[]
  allow?: string[]
  sampleComponents?: string[]
  config: { maxFallbackScenes: number; requireHonestyLint: boolean }
  logger: Logger
  jobId?: string
  itemId?: string
}

export type SceneVerdict = {
  id: string
  ok: boolean
  fallback: boolean
  safety: GateIssue[]
  structure: GateIssue[]
  honesty: HonestyFlag[]
}

export type GateResult = {
  ok: boolean
  scenes: SceneVerdict[]
  failing: SceneVerdict[]
  fallbacks: string[]
  fallbackCount: number
  fallbackBudgetExceeded: boolean
  reasons: string[]
}

const issueReason = (id: string, kind: string, i: GateIssue) => `${id}:${kind}:${i.token ?? i.code}`

export function runGate(input: GateInput): GateResult {
  const log = input.logger.child({ stage: 'gate', jobId: input.jobId, itemId: input.itemId })
  const byId = new Map(input.scenes.map((s) => [s.id, s]))
  const planned = new Set(input.plan.map((p) => p.id))
  const scenes: SceneVerdict[] = []
  const reasons: string[] = []

  const verdict = (v: Omit<SceneVerdict, 'ok'>): SceneVerdict => ({
    ...v,
    ok: v.fallback || (!v.safety.length && !v.structure.length && !v.honesty.length),
  })

  for (const entry of input.plan) {
    const scene = byId.get(entry.id)
    if (!scene) {
      const missing: GateIssue = {
        code: 'missing',
        message: 'no code for a planned scene',
        line: 1,
      }
      scenes.push(
        verdict({ id: entry.id, fallback: false, safety: [], structure: [missing], honesty: [] }),
      )
      continue
    }
    if (scene.fallback) {
      scenes.push(verdict({ id: entry.id, fallback: true, safety: [], structure: [], honesty: [] }))
      continue
    }
    const safety = checkSafety(scene.code)
    const structure = checkStructure(scene.code, entry)
    const honesty = input.config.requireHonestyLint
      ? checkHonesty(scene.code, {
          narration: input.narration,
          facts: input.facts,
          allow: input.allow,
          sampleComponents: input.sampleComponents,
        })
      : []
    scenes.push(verdict({ id: entry.id, fallback: false, safety, structure, honesty }))
  }
  for (const s of input.scenes) {
    if (planned.has(s.id)) continue
    const extra: GateIssue = { code: 'unplanned', message: 'scene is not in the plan', line: 1 }
    scenes.push(verdict({ id: s.id, fallback: false, safety: [], structure: [extra], honesty: [] }))
  }

  for (const s of scenes) {
    for (const i of s.safety) reasons.push(issueReason(s.id, 'safety', i))
    for (const i of s.structure) reasons.push(issueReason(s.id, 'structure', i))
    for (const f of s.honesty) reasons.push(`${s.id}:honesty:${f.token}`)
    if (!s.ok) {
      log.warn(
        {
          sceneId: s.id,
          safety: s.safety.map((i) => i.token ?? i.code),
          structure: s.structure.map((i) => i.code),
          honesty: s.honesty.map((f) => f.token),
        },
        'scene failed the gate',
      )
    }
  }

  const fallbacks = scenes.filter((s) => s.fallback).map((s) => s.id)
  const failing = scenes.filter((s) => !s.ok)
  const max = input.config.maxFallbackScenes
  const fallbackBudgetExceeded = fallbacks.length > max
  if (fallbackBudgetExceeded) reasons.push(`gate:fallbacks:${fallbacks.length}>${max}`)

  const result: GateResult = {
    ok: failing.length === 0 && !fallbackBudgetExceeded,
    scenes,
    failing,
    fallbacks,
    fallbackCount: fallbacks.length,
    fallbackBudgetExceeded,
    reasons,
  }
  log.info(
    {
      ok: result.ok,
      scenes: scenes.length,
      failing: failing.map((f) => f.id),
      fallbackCount: fallbacks.length,
      maxFallbackScenes: max,
    },
    'gate finished',
  )
  return result
}
