import type { ItemKind } from '@reelset/core'

const DAY_MS = 86_400_000
const ITEM_KINDS: readonly ItemKind[] = ['repo', 'video', 'article', 'discussion']

export const WINDOW_FROM_DAYS = 3
export const WINDOW_TO_DAYS = 10
export const KIND_WIDE_DAYS = 21
export const MIN_REELS = 10
export const RANK_SIZE = 5
export const KIND_MIN_REELS = 8
export const BEFORE_AFTER_MIN = 8
export const BEFORE_MAX = 20

export type PromptUse = { name: string; version: number }

export type LearningReel = {
  postId: string
  itemId: string
  title: string
  kind: ItemKind
  postedAt: Date
  views: number
  views3d: number | null
  reach: number | null
  shares: number | null
  saves: number | null
  method: string | null
  /** The craft profile that made the reel (name@version), from the render's meta. */
  profile: string | null
  prompts: PromptUse[]
  permalink: string | null
}

const METHOD_PROMPTS: Record<string, readonly string[]> = {
  complex: [
    'studio.complex.angles.system',
    'studio.complex.hooks.system',
    'studio.complex.write.system',
    'studio.complex.retention.system',
  ],
  simple: ['studio.simple.system'],
}

export const kindPromptName = (kind: ItemKind) => `studio.kind.${kind}`

/** Views keep growing with age, so the fixed-age snapshot wins when the reel has one. */
export function score(r: LearningReel): number {
  return r.views3d ?? r.views
}

function postedBetween(r: LearningReel, now: Date, fromDays: number, toDays: number): boolean {
  const age = now.getTime() - r.postedAt.getTime()
  return age >= fromDays * DAY_MS && age <= toDays * DAY_MS
}

export function inWindow<T extends LearningReel>(
  reels: readonly T[],
  now: Date,
  fromDays = WINDOW_FROM_DAYS,
  toDays = WINDOW_TO_DAYS,
): T[] {
  return reels.filter((r) => postedBetween(r, now, fromDays, toDays))
}

/** Top and bottom by score; with fewer than ten reels the top takes the larger half, no overlap. */
export function rankReels<T extends LearningReel>(reels: readonly T[]): {
  top: T[]
  bottom: T[]
} {
  const sorted = [...reels].sort((a, b) => score(b) - score(a))
  const topSize = Math.min(RANK_SIZE, Math.ceil(sorted.length / 2))
  const bottomSize = Math.min(RANK_SIZE, sorted.length - topSize)
  return {
    top: sorted.slice(0, topSize),
    bottom: sorted.slice(sorted.length - bottomSize).reverse(),
  }
}

/** Kinds with enough reels to learn from: 8 in the usual window, else 8 in the last 21 days. */
export function eligibleKinds(reels: readonly LearningReel[], now: Date): ItemKind[] {
  return ITEM_KINDS.filter((kind) => {
    const ofKind = reels.filter((r) => r.kind === kind)
    if (inWindow(ofKind, now).length >= KIND_MIN_REELS) return true
    return inWindow(ofKind, now, WINDOW_FROM_DAYS, KIND_WIDE_DAYS).length >= KIND_MIN_REELS
  })
}

/** The rows the live method reads that the loop may edit; the lesson method has none here. */
export function editablePrompts(method: string, kinds: readonly ItemKind[]): string[] {
  const base = METHOD_PROMPTS[method]
  if (!base) return []
  return [...base, ...kinds.map(kindPromptName)]
}

export const versionOf = (r: LearningReel, name: string): number | null =>
  r.prompts.find((p) => p.name === name)?.version ?? null

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export type BeforeAfter = {
  status: 'too_early' | 'ready'
  before: { median: number | null; n: number }
  after: { median: number | null; n: number }
  mixed: boolean
}

/**
 * Median 3-day views of reels made with the version before a change vs the version it brought.
 * `mixed` when the craft profile or any other script prompt differs between the two groups, so the change cannot
 * take all the credit.
 */
export function beforeAfter(
  reels: readonly LearningReel[],
  change: { promptName: string; baseVersion: number; appliedVersion: number; kind?: ItemKind },
): BeforeAfter {
  const pool = reels.filter(
    (r) => r.views3d !== null && (change.kind === undefined || r.kind === change.kind),
  )
  const before = pool
    .filter((r) => versionOf(r, change.promptName) === change.baseVersion)
    .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())
    .slice(0, BEFORE_MAX)
  const after = pool.filter((r) => versionOf(r, change.promptName) === change.appliedVersion)
  const others = new Set([...before, ...after].flatMap((r) => r.prompts.map((p) => p.name)))
  others.delete(change.promptName)
  const profiles = new Set([...before, ...after].map((r) => r.profile))
  const mixed =
    profiles.size > 1 ||
    [...others].some((name) => {
      const seen = new Set([...before, ...after].map((r) => versionOf(r, name)))
      return seen.size > 1
    })
  const side = (group: LearningReel[]) => ({
    median: median(group.map((r) => r.views3d!)),
    n: group.length,
  })
  const ready = before.length >= BEFORE_AFTER_MIN && after.length >= BEFORE_AFTER_MIN
  return { status: ready ? 'ready' : 'too_early', before: side(before), after: side(after), mixed }
}
