import { describe, expect, it } from 'vitest'
import {
  beforeAfter,
  editablePrompts,
  eligibleKinds,
  inWindow,
  rankReels,
  score,
  type LearningReel,
} from './select'

const NOW = new Date('2026-12-14T03:05:00Z')
const DAY = 86_400_000

function reel(n: number, over: Partial<LearningReel> = {}): LearningReel {
  return {
    postId: `p${n}`,
    itemId: `i${n}`,
    title: `reel ${n}`,
    kind: 'article',
    postedAt: new Date(NOW.getTime() - 5 * DAY),
    views: n * 10,
    views3d: null,
    reach: null,
    shares: null,
    saves: null,
    method: 'complex',
    profile: 'craft-ds@4',
    prompts: [],
    permalink: null,
    ...over,
  }
}

describe('score', () => {
  it('prefers the 3-day snapshot over the current views', () => {
    expect(score(reel(1, { views: 900, views3d: 300 }))).toBe(300)
    expect(score(reel(1, { views: 900 }))).toBe(900)
  })
})

describe('inWindow', () => {
  it('keeps reels posted 3 to 10 days before now', () => {
    const at = (days: number, n: number) =>
      reel(n, { postedAt: new Date(NOW.getTime() - days * DAY) })
    const kept = inWindow([at(2.9, 1), at(3, 2), at(10, 3), at(10.1, 4)], NOW)
    expect(kept.map((r) => r.postId)).toEqual(['p2', 'p3'])
  })
})

describe('rankReels', () => {
  it('takes the top and bottom five by score', () => {
    const reels = Array.from({ length: 12 }, (_, i) => reel(i + 1))
    const { top, bottom } = rankReels(reels)
    expect(top.map((r) => r.postId)).toEqual(['p12', 'p11', 'p10', 'p9', 'p8'])
    expect(bottom.map((r) => r.postId)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'])
  })

  it('never puts a reel on both sides when there are fewer than ten', () => {
    const { top, bottom } = rankReels(Array.from({ length: 7 }, (_, i) => reel(i + 1)))
    expect(top.map((r) => r.postId)).toEqual(['p7', 'p6', 'p5', 'p4'])
    expect(bottom.map((r) => r.postId)).toEqual(['p1', 'p2', 'p3'])
  })
})

describe('eligibleKinds', () => {
  it('needs eight reels of a kind, looking back 21 days when 10 are not enough', () => {
    const repos = Array.from({ length: 8 }, (_, i) =>
      reel(i, { kind: 'repo', postedAt: new Date(NOW.getTime() - (4 + i * 2) * DAY) }),
    )
    const videos = Array.from({ length: 7 }, (_, i) => reel(20 + i, { kind: 'video' }))
    expect(eligibleKinds([...repos, ...videos], NOW)).toEqual(['repo'])
  })

  it('ignores reels younger than 3 days or older than 21', () => {
    const young = Array.from({ length: 8 }, (_, i) =>
      reel(i, { kind: 'repo', postedAt: new Date(NOW.getTime() - 1 * DAY) }),
    )
    const old = Array.from({ length: 8 }, (_, i) =>
      reel(i, { kind: 'video', postedAt: new Date(NOW.getTime() - 22 * DAY) }),
    )
    expect(eligibleKinds([...young, ...old], NOW)).toEqual([])
  })
})

describe('editablePrompts', () => {
  it('lists the system rows the live method reads plus eligible kind blocks', () => {
    expect(editablePrompts('complex', ['repo'])).toEqual([
      'studio.complex.angles.system',
      'studio.complex.hooks.system',
      'studio.complex.write.system',
      'studio.complex.retention.system',
      'studio.kind.repo',
    ])
    expect(editablePrompts('simple', [])).toEqual(['studio.simple.system'])
  })

  it('offers nothing for the lesson method', () => {
    expect(editablePrompts('lesson', [])).toEqual([])
    expect(editablePrompts('lesson', ['repo'])).toEqual([])
  })
})

describe('beforeAfter', () => {
  const HOOKS = 'studio.complex.hooks.system'
  const made = (
    n: number,
    version: number,
    views3d: number,
    extra: { name: string; version: number }[] = [],
  ) =>
    reel(n, {
      views3d,
      postedAt: new Date(NOW.getTime() - n * 3_600_000),
      prompts: [{ name: HOOKS, version }, ...extra],
    })
  const change = { promptName: HOOKS, baseVersion: 2, appliedVersion: 3 }

  it('is too early with seven reels on the new version', () => {
    const reels = [
      ...Array.from({ length: 8 }, (_, i) => made(100 + i, 2, 100)),
      ...Array.from({ length: 7 }, (_, i) => made(i, 3, 200)),
    ]
    const out = beforeAfter(reels, change)
    expect(out.status).toBe('too_early')
    expect(out.after.n).toBe(7)
  })

  it('reports both medians once each side has eight', () => {
    const reels = [
      ...Array.from({ length: 8 }, (_, i) => made(100 + i, 2, 100 + i)),
      ...Array.from({ length: 8 }, (_, i) => made(i, 3, 200 + i)),
    ]
    expect(beforeAfter(reels, change)).toEqual({
      status: 'ready',
      before: { median: 103.5, n: 8 },
      after: { median: 203.5, n: 8 },
      mixed: false,
    })
  })

  it('counts only reels with a 3-day snapshot and at most the 20 newest before', () => {
    const reels = [
      ...Array.from({ length: 25 }, (_, i) => made(100 + i, 2, 50)),
      made(1, 3, 0),
      reel(2, { prompts: [{ name: HOOKS, version: 3 }] }),
    ]
    const out = beforeAfter(reels, change)
    expect(out.before.n).toBe(20)
    expect(out.after.n).toBe(1)
  })

  it('is mixed when another editable prompt also changed between the groups', () => {
    const W = 'studio.complex.write.system'
    const reels = [
      ...Array.from({ length: 8 }, (_, i) => made(100 + i, 2, 100, [{ name: W, version: 1 }])),
      ...Array.from({ length: 8 }, (_, i) => made(i, 3, 200, [{ name: W, version: 2 }])),
    ]
    expect(beforeAfter(reels, change).mixed).toBe(true)
  })

  it('is mixed when the craft profile changed between the groups', () => {
    const reels = [
      ...Array.from({ length: 8 }, (_, i) => ({ ...made(100 + i, 2, 100), profile: 'craft-ds@3' })),
      ...Array.from({ length: 8 }, (_, i) => ({ ...made(i, 3, 200), profile: 'craft-ds@4' })),
    ]
    expect(beforeAfter(reels, change).mixed).toBe(true)
  })

  it('compares only reels of that kind for a kind block change', () => {
    const K = 'studio.kind.repo'
    const reels = [
      ...Array.from({ length: 8 }, (_, i) =>
        reel(100 + i, { kind: 'repo', views3d: 10, prompts: [{ name: K, version: 1 }] }),
      ),
      ...Array.from({ length: 8 }, (_, i) =>
        reel(i, { kind: 'video', views3d: 10, prompts: [{ name: K, version: 1 }] }),
      ),
    ]
    const out = beforeAfter(reels, {
      promptName: K,
      baseVersion: 1,
      appliedVersion: 2,
      kind: 'repo',
    })
    expect(out.before.n).toBe(8)
  })
})
