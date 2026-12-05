import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KIT_FILES, buildAuthorSystem, loadKitSource } from './system'
import { REEL, fakePrompt } from './test/harness'
import { reelContextVars, sceneVars, wordClock } from './vars'
import { planOf } from './test/harness'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('loadKitSource', () => {
  it('reads the real kit files a scene may use', () => {
    const src = loadKitSource()
    for (const f of KIT_FILES) expect(src).toContain(`--- kit/${f} ---`)
    expect(src).toContain('export type CraftScene')
  })

  it('labels each file and reads from the given folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kit-'))
    dirs.push(dir)
    for (const f of KIT_FILES) writeFileSync(join(dir, f), `// ${f}`)
    expect(loadKitSource(dir).split('\n\n')).toHaveLength(KIT_FILES.length)
  })
})

describe('buildAuthorSystem', () => {
  it('joins the pinned rows around the kit, reel context last', () => {
    const slots: string[] = []
    const text = buildAuthorSystem(
      (slot, vars) => {
        slots.push(slot)
        return fakePrompt(slot, vars)
      },
      REEL,
      'KIT SOURCE',
    )
    expect(slots).toEqual(['system', 'guide', 'examples', 'reelContext'])
    const at = (s: string) => text.indexOf(s)
    expect(at('[system]')).toBeLessThan(at('[guide]'))
    expect(at('[guide]')).toBeLessThan(at('KIT SOURCE'))
    expect(at('KIT SOURCE')).toBeLessThan(at('[examples]'))
    expect(at('[examples]')).toBeLessThan(at('[reelContext]'))
  })
})

describe('prompt variables', () => {
  it('formats the word clock one sentence per line', () => {
    expect(wordClock(REEL.words)).toBe(
      '0.20 Pigeons | 0.70 find | 1.00 home | 1.40 by | 1.60 smell.\n' +
        '3.00 They | 3.30 read | 3.60 magnetic | 4.10 fields | 4.50 too.',
    )
  })

  it('gives the reel context as data lines', () => {
    const v = reelContextVars(REEL)
    expect(v).toMatchObject({ title: REEL.title, sourceLabel: 'news', endCardAt: 30 })
    expect(v.images).toBe("- img('og'): og, 1200x630, focus [0.5,0.4]. a pigeon")
    expect(String(v.clips).split('\n')).toEqual([
      "- c1: birds in flight (6 s, graded 'lime')",
      "- c2: a city roof (5 s, graded 'lime')",
    ])
    expect(reelContextVars({ ...REEL, images: [], clips: [] })).toMatchObject({
      images: '(none)',
      clips: '(none)',
    })
  })

  it('fills every placeholder the scene row has', () => {
    const plan = planOf({ n: 6 })
    const v = sceneVars(plan[1]!, plan, REEL.words)
    expect(Object.keys(v).sort()).toEqual(
      [
        'clipClause',
        'exitClause',
        'exitProp',
        'id',
        'nextScene',
        'plan',
        'prevScene',
        't0',
        't0Exact',
        't1',
        't1Exact',
        'tone',
        'words',
      ].sort(),
    )
  })
})
