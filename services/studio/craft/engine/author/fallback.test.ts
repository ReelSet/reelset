import { describe, expect, it } from 'vitest'
import { checkSafety } from '../gate/safety'
import { checkStructure } from '../gate/structure'
import { fallbackScene, spokenIn } from './fallback'
import { REEL, planOf } from './test/harness'

const plan = planOf({ n: 6 })

describe('spokenIn', () => {
  it('lists the words that start inside the scene window', () => {
    expect(spokenIn(REEL.words, 0, 2.5)).toEqual(['Pigeons', 'find', 'home', 'by', 'smell.'])
    expect(spokenIn(REEL.words, 3, 5)).toEqual(['They', 'read', 'magnetic', 'fields', 'too.'])
  })
})

describe('fallbackScene', () => {
  it('passes the safety and structure gates', () => {
    for (const s of plan) {
      const code = fallbackScene(s, spokenIn(REEL.words, s.t0, s.t1))
      expect(checkSafety(code)).toEqual([])
      expect(checkStructure(code, s)).toEqual([])
    }
  })

  it('shows only words the narrator says', () => {
    const s = { ...plan[0]!, focal: 'pigeons find home with GPS' }
    const code = fallbackScene(s, spokenIn(REEL.words, 0, 5))
    expect(code).toContain('"PIGEONS"')
    expect(code).not.toContain('GPS')
  })

  it('uses the first spoken words when the focal phrase has none of them', () => {
    const s = { ...plan[1]!, focal: 'completely different' }
    const code = fallbackScene(s, ['They', 'read', 'magnetic', 'fields', 'too.'])
    expect(code).toContain('"THEY"')
    expect(code).not.toContain('COMPLETELY')
  })

  it('still draws something for a silent scene', () => {
    const code = fallbackScene({ ...plan[2]!, focal: '' }, [])
    expect(checkStructure(code, plan[2]!)).toEqual([])
  })

  it('carries the exit and the exact plan times', () => {
    const s = plan[4]!
    const code = fallbackScene(s, ['hello'])
    expect(code).toContain("exit: 'up'")
    expect(code).toContain(`t0: ${s.t0}, t1: ${s.t1}`)
    expect(fallbackScene(plan[1]!, ['hello'])).not.toContain('exit:')
  })

  it('is deterministic', () => {
    const s = plan[3]!
    expect(fallbackScene(s, ['a', 'b'])).toBe(fallbackScene(s, ['a', 'b']))
  })
})
