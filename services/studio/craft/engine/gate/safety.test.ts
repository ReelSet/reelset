import { describe, expect, it } from 'vitest'
import { checkSafety } from './safety'

const HEAD = `import { useClock, type CraftScene } from '../kit/clock'\nimport { Bg } from '../kit/draw'\n`
const scene = (body: string) => `${HEAD}${body}\n`
const codes = (code: string) => checkSafety(code).map((i) => i.token ?? i.code)

const OK = scene(`
const T0 = 1
function Draw() {
  const { t } = useClock()
  return <Bg color="#000" />
}
export const hook: CraftScene = { id: 'hook', t0: 0, t1: 3, tone: 'ink', cap: true, Draw }
`)

describe('safety: imports', () => {
  it('passes a clean scene', () => {
    expect(checkSafety(OK)).toEqual([])
  })

  it('allows react and ../kit/* only', () => {
    expect(
      checkSafety(`import { useMemo } from 'react'\nimport { Bg } from '../kit/draw'\n`),
    ).toEqual([])
    for (const spec of [
      'lodash',
      'remotion',
      './other',
      '../kit',
      '../kit/../x',
      '/etc/x',
      'node:fs',
    ]) {
      const found = checkSafety(`import x from '${spec}'\n`)
      expect(
        found.map((i) => i.code),
        spec,
      ).toContain('import')
    }
  })

  it('rejects side-effect, re-export and require-style imports', () => {
    expect(codes(`import 'evil'`)).toContain('evil')
    expect(codes(`export * from 'evil'`)).toContain('evil')
    expect(codes(`export { a } from 'evil'`)).toContain('evil')
    expect(codes(`import fs = require('fs')`)).toContain('fs')
  })

  it('rejects dynamic import() and import.meta', () => {
    expect(checkSafety(`const m = import('../kit/draw')`).map((i) => i.code)).toContain(
      'dynamic_import',
    )
    expect(checkSafety(`const u = import.meta.url`).map((i) => i.code)).toContain('dynamic_import')
  })
})

describe('safety: banned globals', () => {
  const banned = [
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'eval',
    'Function',
    'require',
    'window',
    'document',
    'globalThis',
    'process',
    'navigator',
    'localStorage',
    'sessionStorage',
    'indexedDB',
    'setTimeout',
    'setInterval',
    'Date',
    'self',
    'Worker',
    'requestAnimationFrame',
  ]
  for (const name of banned) {
    it(`rejects ${name}`, () => {
      const found = checkSafety(scene(`const x = ${name}`))
      expect(
        found.map((i) => i.token),
        name,
      ).toContain(name)
    })
  }

  it('rejects calls, constructors and aliasing', () => {
    expect(codes(scene(`fetch('/x').then(() => 1)`))).toContain('fetch')
    expect(codes(scene(`const f = new Function('return 1')`))).toContain('Function')
    expect(codes(scene(`const d = new Date()`))).toContain('Date')
    expect(codes(scene(`const { fetch: f } = globalThis`))).toContain('globalThis')
    expect(codes(scene(`const w = window.location`))).toContain('window')
  })

  it('rejects Math.random in every spelling, allows other Math', () => {
    expect(codes(scene(`const r = Math.random()`))).toContain('random')
    expect(codes(scene(`const r = Math['random']()`))).toContain('random')
    expect(codes(scene(`const { random } = Math`))).toContain('random')
    expect(codes(scene(`const M = Math; const r = M.random()`))).toContain('Math')
    expect(checkSafety(scene(`const a = Math.max(Math.floor(2.5), Math.PI)`))).toEqual([])
  })

  it('does not flag property names, object keys or JSX attribute names', () => {
    const code = scene(`
const o = { window: 1, document: 2 }
const a = o.window + o.process
const el = <Bg color="#fff" window="x" />
`)
    expect(checkSafety(code)).toEqual([])
  })

  it('rejects a reserved name even when declared locally', () => {
    expect(codes(scene(`function f(window: number) { return window }`))).toContain('window')
    expect(codes(scene(`const process = 3`))).toContain('process')
  })
})

describe('safety: computed access tricks', () => {
  it('rejects string-built banned names', () => {
    expect(codes(scene(`const f = o['fet' + 'ch']`))).toContain('fetch')
    expect(codes(scene("const f = o[`fet${''}ch`]"))).toContain('fetch')
    expect(codes(scene(`const k = 'fe' + 'tch'\nconst f = o[k]`))).toContain('fetch')
    expect(codes(scene(`const f = o['constr' + 'uctor']['constr' + 'uctor']`))).toContain(
      'constructor',
    )
  })

  it('rejects dynamic keys built from banned fragments', () => {
    expect(checkSafety(scene(`const f = o['fet' + part]`)).map((i) => i.code)).toContain(
      'computed_access',
    )
    expect(
      checkSafety(scene(`const f = o[String.fromCharCode(102, 101)]`)).map((i) => i.code),
    ).toContain('computed_access')
    expect(checkSafety(scene(`const f = o[['f','e'].join('')]`)).map((i) => i.code)).toContain(
      'computed_access',
    )
  })

  it('rejects .constructor and __proto__', () => {
    expect(codes(scene(`const c = (() => 1).constructor`))).toContain('constructor')
    expect(codes(scene(`const c = ''['constructor']`))).toContain('constructor')
    expect(codes(scene(`const p = o.__proto__`))).toContain('__proto__')
  })

  it('allows ordinary indexing', () => {
    const code = scene(`
const rows = [1, 2, 3]
const i = 2
const a = rows[i % 3] + rows[0] + COL['ink'] + rows[Math.floor(i / 2)] + o['a' + i]
`)
    expect(checkSafety(code)).toEqual([])
  })

  it('allows String.fromCharCode outside property keys', () => {
    expect(checkSafety(scene(`const ch = String.fromCharCode(65 + 2)`))).toEqual([])
  })
})

describe('safety: markup', () => {
  it('rejects foreignObject, dangerouslySetInnerHTML and embedding tags', () => {
    expect(codes(scene(`const a = <foreignObject x="0"><div /></foreignObject>`))).toContain(
      'foreignObject',
    )
    expect(codes(scene(`const a = <div dangerouslySetInnerHTML={{ __html: 'x' }} />`))).toContain(
      'dangerouslySetInnerHTML',
    )
    for (const tag of ['script', 'iframe', 'embed', 'object', 'link']) {
      expect(codes(scene(`const a = <${tag} src="x" />`)), tag).toContain(tag)
    }
    expect(codes(scene(`const a = <div ref={(e) => { e.innerHTML = 'x' }} />`))).toContain(
      'innerHTML',
    )
  })

  it('rejects network urls in loading attributes and css', () => {
    expect(codes(scene(`const a = <image href="https://x.test/a.png" />`))).toContain('network_url')
    expect(codes(scene(`const a = <img src="//x.test/a.png" />`))).toContain('network_url')
    expect(codes(scene(`const s = { background: 'url(https://x.test/a.png)' }`))).toContain(
      'network_url',
    )
    expect(codes(scene("const s = `@import url('x.css')`"))).toContain('network_url')
  })

  it('allows a displayed domain and data: or #fragment hrefs', () => {
    const code = scene(`
const a = <Bg color="#fff" />
const l = <use href="#g1" />
const t = 'SOURCE nsa.gov'
`)
    expect(checkSafety(code)).toEqual([])
  })
})

describe('safety: output', () => {
  it('reports a syntax error and a line number', () => {
    const found = checkSafety(`const a = (`)
    expect(found[0]?.code).toBe('syntax')
    const lined = checkSafety(`const a = 1\nconst b = fetch('/x')\n`)
    expect(lined[0]?.line).toBe(2)
  })

  it('never echoes source text in messages', () => {
    const secret = 'SENTINEL_ZXQ_98765'
    const found = checkSafety(`const a = fetch('/${secret}')\nconst b = eval('${secret}')`)
    expect(found.length).toBeGreaterThan(1)
    expect(JSON.stringify(found)).not.toContain(secret)
  })
})
