import { describe, expect, it } from 'vitest'
import { checkStructure } from './structure'

const entry = { id: 'hook', t0: 0, t1: 3.75 }
const make = (obj: string, pre = '') =>
  `import type { CraftScene } from '../kit/clock'\n${pre}\nfunction Draw() { return null }\n` +
  `export const hook: CraftScene = ${obj}\n`

const GOOD = make("{ id: 'hook', t0: 0, t1: 3.75, tone: 'ink', cap: true, Draw }")
const codes = (code: string, e = entry) => checkStructure(code, e).map((i) => i.code)

describe('structure', () => {
  it('passes a well-formed scene', () => {
    expect(checkStructure(GOOD, entry)).toEqual([])
  })

  it('requires exactly one exported CraftScene named by the plan id', () => {
    expect(codes(`function Draw() { return null }`)).toContain('export_count')
    expect(codes(GOOD + `export const other: CraftScene = {} as CraftScene\n`)).toContain(
      'export_count',
    )
    expect(codes(GOOD + `export function helper() { return 1 }\n`)).toContain('export_count')
    expect(codes(GOOD + `export default 1\n`)).toContain('export_count')
    expect(codes(GOOD.replace('export const hook', 'export const intro'))).toContain('export_name')
    expect(codes(GOOD.replace(': CraftScene', ''))).toContain('export_type')
    expect(codes(GOOD.replace(': CraftScene', ': Scene'))).toContain('export_type')
  })

  it('rejects an extra exported helper next to the scene', () => {
    expect(codes(GOOD.replace('function Draw', 'export function Draw'))).toContain('export_count')
  })

  it('requires the id field to equal the plan id', () => {
    expect(codes(GOOD.replace("id: 'hook'", "id: 'x'"))).toContain('field_id')
  })

  it('requires t0 and t1 to match the plan entry', () => {
    expect(codes(GOOD.replace('t0: 0', 't0: 0.5'))).toContain('time_t0')
    expect(codes(GOOD.replace('t1: 3.75', 't1: 4'))).toContain('time_t1')
    expect(codes(GOOD.replace('t1: 3.75', 't1: 3.7500001'))).toEqual([])
  })

  it('resolves top-level numeric constants for times', () => {
    const code = make(
      "{ id: 'hook', t0: A, t1: B, tone: 'ink', cap: true, Draw }",
      'const A = 0\nconst B = 3.75',
    )
    expect(codes(code)).toEqual([])
    const bad = make(
      "{ id: 'hook', t0: A, t1: Math.max(1, 2), tone: 'ink', cap: true, Draw }",
      'const A = 0',
    )
    expect(codes(bad)).toContain('time_t1')
  })

  it('requires a valid tone', () => {
    for (const tone of ['ink', 'bone', 'lime']) {
      expect(codes(GOOD.replace("'ink'", `'${tone}'`)), tone).toEqual([])
    }
    expect(codes(GOOD.replace("'ink'", "'red'"))).toContain('tone')
    expect(codes(GOOD.replace("tone: 'ink', ", ''))).toContain('tone')
  })

  it('requires cap and Draw, and a valid exit', () => {
    expect(codes(GOOD.replace('cap: true, ', ''))).toContain('field_cap')
    expect(codes(GOOD.replace(', Draw }', ' }'))).toContain('field_draw')
    expect(codes(GOOD.replace('Draw }', "exit: 'up', Draw }"))).toEqual([])
    expect(codes(GOOD.replace('Draw }', "exit: 'down', Draw }"))).toContain('field_exit')
  })

  it('rejects a non-object initializer', () => {
    expect(codes(make('makeScene()'))).toContain('initializer')
  })

  it('accepts a satisfies or as wrapper around the object', () => {
    const code = make(
      "{ id: 'hook', t0: 0, t1: 3.75, tone: 'ink', cap: false, Draw } as CraftScene",
    )
    expect(codes(code)).toEqual([])
  })
})
