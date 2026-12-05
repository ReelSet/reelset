import { describe, expect, it } from 'vitest'
import { checkHonesty, type HonestyContext } from './honesty'

const scene = (jsx: string, pre = '') =>
  `import { Rise } from '../kit/draw'\n${pre}\nfunction Draw() {\n  return (<>${jsx}</>)\n}\n`

const PQC: HonestyContext = {
  narration:
    'The NSA is not waiting. Post-quantum cryptography is designed to resist quantum computers. ' +
    'A full migration takes years, so vendors should accelerate.',
  facts: [
    'NSA advises owners to accelerate the transition to post-quantum cryptography (PQC).',
    { claim: 'The advisory names API stability.', quote: 'Frontier models solved math problems.' },
  ],
}

const tokens = (code: string, ctx: HonestyContext = PQC) =>
  checkHonesty(code, ctx).map((f) => f.token)

describe('honesty: acronyms', () => {
  it('flags POC in a PQC reel', () => {
    const found = checkHonesty(scene(`<Rise str="POC" />`), PQC)
    expect(found).toEqual([expect.objectContaining({ token: 'POC', kind: 'acronym' })])
  })

  it('passes NSA, PQC and API when spoken or cited', () => {
    const code = scene(`<Rise str="NSA" /><Rise str="PQC" /><Rise str="API" />`)
    expect(tokens(code)).toEqual([])
  })

  it('compares case-insensitively with spoken words and plurals', () => {
    const code = scene(`<Rise str="ACCELERATE" /><Rise str="VENDORS" /><Rise str="YEARS" />`)
    expect(tokens(code)).toEqual([])
    expect(tokens(scene(`<Rise str="NSAs" />`))).toEqual([])
  })

  it('accepts a shorthand spelled by consecutive spoken words', () => {
    const ctx: HonestyContext = { narration: 'It is a proof of concept for post quantum tools.' }
    expect(tokens(scene(`<Rise str="POC" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="PQT" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="XYZ" />`), ctx)).toEqual(['XYZ'])
  })

  it('accepts a close inflection of a spoken word, not an unrelated word', () => {
    const ctx: HonestyContext = { narration: 'You encrypt data and the encryption holds.' }
    expect(tokens(scene(`<Rise str="ENCRYPTED" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="ENCRYPTX" />`), ctx)).toEqual(['ENCRYPTX'])
  })

  it('allows the allowlist and generic function words', () => {
    const ctx: HonestyContext = { narration: 'hello', allow: ['TLS'] }
    expect(tokens(scene(`<Rise str="TLS" /><Rise str="THE" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="SSL" />`), ctx)).toEqual(['SSL'])
  })

  it('reads acronyms out of JSX text, props, template strings and arrays', () => {
    const code = scene(
      `<Rise str="a" /><b>RSA</b>{label}`,
      "const NAMES = ['DES', 'ECC']\nconst t = `KEM ${1}`",
    )
    expect(tokens(code).sort()).toEqual(['DES', 'ECC', 'KEM', 'RSA'])
  })

  it('ignores two-letter words, mixed case and font names', () => {
    const code = scene(`<Rise str="AI" fam="MonoB" /><Rise str="Hello World" fam="BrikX" />`)
    expect(tokens(code)).toEqual([])
  })

  it('does not look at word anchors, keys, colors or imports', () => {
    const code = scene(
      `<Rise str="ok" color="#FFF" fill="rgba(11,11,14,0.5)" className="ABC" />`,
      "const a = at('XYZ', 1)\nconst k = { ABC: 1 }\nif (mode === 'DEF') {}",
    )
    expect(tokens(code)).toEqual([])
  })

  it('reports each token once with the first line', () => {
    const found = checkHonesty(scene(`<Rise str="POC" />\n<Rise str="POC" />`), PQC)
    expect(found).toHaveLength(1)
    expect(found[0]?.line).toBeGreaterThan(0)
  })
})

describe('honesty: numbers and years', () => {
  const ctx: HonestyContext = {
    narration: 'Twenty twenty seven is the target. It takes ninety seven days and 40 percent more.',
    facts: ['The window is 2030 for new systems, with 1,000 devices.'],
  }

  it('flags digits absent from narration and facts', () => {
    const found = checkHonesty(scene(`<Rise str="42%" />`), ctx)
    expect(found).toEqual([expect.objectContaining({ token: '42', kind: 'number' })])
  })

  it('passes digits that are spoken as digits, as words, or cited', () => {
    expect(tokens(scene(`<Rise str="40%" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="97 days" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="2030" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="1000" /><Rise str="1,000" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="2027" />`), ctx)).toEqual([])
  })

  it('flags invented ruler years, in JSX, arrays and numeric lists', () => {
    const code = scene(
      `<Rise str="2025" /><Rise str="2028" />`,
      "const TICKS = ['2025', '2026', '2027', '2030']\nconst NUM = [2031, 2032]",
    )
    const found = checkHonesty(code, ctx)
    expect(found.map((f) => f.token).sort()).toEqual(['2025', '2026', '2028', '2031', '2032'])
    expect(found.every((f) => f.kind === 'year')).toBe(true)
  })

  it('does not take canvas sizes or coordinates as years', () => {
    const code = scene(
      `<rect width={1080} height={1920} /><Rise str="x" y={1950} />`,
      "const vb = '0 0 1080 1920'\nconst dash = '5 11'",
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('does not take colors, paths, ids or css values as numbers', () => {
    const code = scene(
      `<path d="M194 894 Q240 860 286 894" fill="url(#g1)" stroke="rgba(11,11,14,0.5)" />` +
        `<Clip id="c1" style={{ width: '50px', transform: 'rotate(45deg)' }} />` +
        `<Rise str="x" color="#c8f751" />`,
      "const GRAD = 'g2'\nconst W = '12px'",
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('treats a jsx numeric child as shown', () => {
    expect(tokens(scene(`<b>{73}</b>`), ctx)).toEqual(['73'])
  })

  it('allows zero-padded list markers', () => {
    expect(tokens(scene(`<b>01</b><b>02</b>`), ctx)).toEqual([])
    expect(tokens(scene(`<b>3</b>`), ctx)).toEqual([])
  })
})

describe('honesty: decorative sample data', () => {
  const ctx: HonestyContext = { narration: 'A model scores a query.', facts: [] }

  it('exempts digits inside sample components', () => {
    const code = scene(
      `<Matrix rows={[['0.87', '0.12'], ['0.33', '0.64']]} /><Code text="1 min" />`,
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('exempts digits in sample-named declarations and hex or binary dumps', () => {
    const code = scene(
      `<Rise str="x" />`,
      "const SAMPLE_ROWS = ['0.87', '42']\nconst weights = ['0.5']\n" +
        "const blocks = ['0xA7F3C2', '1101 0110', 'A7F3C2']",
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('still flags digits in plain data', () => {
    expect(tokens(scene(`<Rise str="0.87" />`), ctx)).toEqual(['0.87'])
  })

  it('still flags acronyms and years inside sample data', () => {
    const code = scene(`<Matrix rows={[['2031', 'POC']]} />`, "const SAMPLE = ['2029', 'QZX']")
    const found = checkHonesty(code, ctx)
    expect(found.map((f) => f.token).sort()).toEqual(['2029', '2031', 'POC', 'QZX'])
  })

  it('takes sample components from the context', () => {
    const code = scene(`<Plot rows={['9.9']} />`)
    expect(tokens(code, ctx)).toEqual(['9.9'])
    expect(tokens(code, { ...ctx, sampleComponents: ['Plot'] })).toEqual([])
  })

  it('allows code keywords in sample context only', () => {
    const code = scene(`<Code text="SELECT name FROM users" />`)
    expect(tokens(code, ctx)).toEqual([])
    expect(tokens(scene(`<Code text="DEF x" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="DEF" />`), ctx)).toEqual(['DEF'])
  })
})

describe('honesty: display words, urls and decoration', () => {
  const ctx: HonestyContext = {
    narration: 'The agency warns about encryption.',
    facts: [{ claim: 'It warns.', sourceUrl: 'https://www.nsa.gov/press/4662430/release' }],
  }

  it('lets ordinary English labels through but not invented names', () => {
    expect(tokens(scene(`<Rise str="NETWORK" /><Rise str="EVERYONE ELSE" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="KYBER" />`), ctx)).toEqual(['KYBER'])
  })

  it('takes the host words of cited urls as shown source labels', () => {
    expect(tokens(scene(`<Rise str="SOURCE NSA.GOV" />`), ctx)).toEqual([])
    expect(tokens(scene(`<Rise str="SOURCE FBI.GOV" />`), ctx)).toEqual(['FBI'])
  })

  it('reads a template literal as one string, so css functions inside it are ignored', () => {
    const code = scene(
      `<Rise str="x" />`,
      'const c = (a: number) => `rgba(11,13,4,${a.toFixed(3)})`',
    )
    expect(tokens(code, ctx)).toEqual([])
    const path = scene(
      `<Rise str="x" />`,
      'const p = (r: number) => `M${r} 0A${r} ${r} 0 0 1 ${r} 5Z`',
    )
    expect(tokens(path, ctx)).toEqual([])
  })

  it('skips hex chips and single-character glyph pools', () => {
    const code = scene(
      `<Rise str="x" />`,
      "const CHIPS = ['7F·E2', 'C5·77']\nconst GLYPHS = ['X', 'Q', '7', '9', 'F']",
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('flags a year computed into shown text', () => {
    const shown = scene('<b>{`${2026 + i}`}</b>')
    expect(tokens(shown, ctx)).toEqual(['2026'])
    const geometry = scene('<rect y={1950} transform={`translate(${1920} 0)`} />')
    expect(tokens(geometry, ctx)).toEqual([])
  })
})

describe('honesty: calendar and UI data labels', () => {
  const ctx: HonestyContext = { narration: 'The tool shipped over four months.' }

  it('lets month names and abbreviations through on a timeline axis', () => {
    const code = scene(
      ['AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR', 'APR', 'JUN', 'JUL', 'SEPT']
        .map((m) => `<Rise str="${m}" />`)
        .join('') + '<Rise str="OCTOBER" /><Rise str="NOVEMBER" /><Rise str="AUGUST" />',
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('lets weekday names and abbreviations through', () => {
    const code = scene(
      ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN', 'MONDAY', 'TUESDAY', 'WEDNESDAY']
        .map((d) => `<Rise str="${d}" />`)
        .join('') + '<Rise str="THURSDAY" /><Rise str="FRIDAY" /><Rise str="SATURDAY" />',
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('lets common UI and data labels through', () => {
    const labels = ['EDITOR', 'TERMINAL', 'ENTRIES', 'PIPELINE', 'DEFINITION', 'DENSE', 'PER']
    const code = scene(labels.map((l) => `<Rise str="${l}" />`).join(''))
    expect(tokens(code, ctx)).toEqual([])
  })

  it('still flags acronyms that are not on the reviewed list', () => {
    const code = scene(`<Rise str="POC" /><Rise str="GEO" /><Rise str="TEX" />`)
    expect(tokens(code, ctx)).toEqual(['POC', 'GEO', 'TEX'])
  })

  it('still flags a month label next to a year the script never gave', () => {
    const code = scene(`<Rise str="NOV 2031" /><Rise str="AUG" />`)
    expect(checkHonesty(code, ctx)).toEqual([
      expect.objectContaining({ token: '2031', kind: 'year' }),
    ])
  })

  it('accepts the year when the narration gives it', () => {
    const spoken: HonestyContext = { narration: 'It launched in November 2031.' }
    expect(tokens(scene(`<Rise str="NOV 2031" />`), spoken)).toEqual([])
  })

  it('does not let the label list excuse an acronym built from a month', () => {
    expect(tokens(scene(`<Rise str="NOVA" /><Rise str="SEPA" />`), ctx)).toEqual(['NOVA', 'SEPA'])
  })
})

describe('honesty: identifier-style keys do not hide acronyms', () => {
  it('flags POC under name, kind and other label keys in objects', () => {
    for (const key of ['name', 'kind', 'mode', 'variant', 'icon', 'values', 'id', 'key']) {
      const code = scene(`<Rise str="x" />`, `const ITEMS = [{ ${key}: 'POC', other: 'FBI' }]`)
      expect(tokens(code), key).toEqual(['POC', 'FBI'])
    }
  })

  it('flags POC under the same keys as JSX attributes', () => {
    for (const key of ['name', 'kind', 'mode', 'variant', 'icon', 'values', 'id', 'key']) {
      expect(tokens(scene(`<Chip ${key}="POC" />`)), key).toEqual(['POC'])
    }
    expect(tokens(scene(`<Chip kind={'POC'} />`))).toEqual(['POC'])
  })

  it('still passes spoken acronyms and lowercase or numeric identifiers under those keys', () => {
    const code = scene(
      `<Chip kind="bone" name="lock" mode="3" id="a1" values="0;1;0" icon="NSA" />`,
      "const ITEMS = [{ name: 'lock', kind: 'bone', id: 12, key: 'k2', mode: 'PQC' }]",
    )
    expect(tokens(code)).toEqual([])
  })

  it('keeps style-only keys fully skipped', () => {
    const code = scene(
      `<path d="M0 0L9 9" fill="ABC" stroke="DEF" className="GHI" viewBox="0 0 1 1" />`,
    )
    expect(tokens(code)).toEqual([])
  })
})

describe('honesty: ordinary english words in capitals', () => {
  const ctx: HonestyContext = {
    narration: 'The NSA names API stability for post-quantum cryptography (PQC) on boot.',
    facts: [],
  }
  const WORDS = [
    'LIVE',
    'STARTUP',
    'EMULATION',
    'PIXELS',
    'REVERSE',
    'CHANNEL',
    'BOOT',
    'TRANSLATION',
    'NOTES',
    'CONTEXT',
    'DOCS',
    'CATCH',
    'DUPLICATE',
  ]
  const pqc: HonestyContext = { ...ctx, narration: 'Post-quantum cryptography resists attacks.' }

  it('passes dictionary words that the script never spoke', () => {
    const code = scene(WORDS.map((w) => `<Rise str="${w}" />`).join(''))
    expect(tokens(code, pqc)).toEqual([])
  })

  it('passes simple inflections of dictionary words', () => {
    const code = scene(
      ['RUNNING', 'REVERSED', 'CHANNELS', 'EMULATIONS', 'CATCHES', 'STARTUPS', 'BOOTED', 'WRITER']
        .map((w) => `<Rise str="${w}" />`)
        .join(''),
    )
    expect(tokens(code, pqc)).toEqual([])
  })

  it('still flags invented acronyms and names that are not words', () => {
    const code = scene(`<Rise str="POC" /><Rise str="KYBER" /><Rise str="FBI" />`)
    expect(checkHonesty(code, pqc).map((f) => f.token)).toEqual(['POC', 'KYBER', 'FBI'])
  })

  it('still flags short dictionary entries that are names or shorthands, not common words', () => {
    const code = scene(
      ['NOVA', 'GEO', 'TEX', 'SHA', 'UFO', 'DUP'].map((w) => `<Rise str="${w}" />`).join(''),
    )
    expect(tokens(code, pqc).sort()).toEqual(['DUP', 'GEO', 'NOVA', 'SHA', 'TEX', 'UFO'])
  })

  it('passes KYBER, FBI and POC once spoken or cited', () => {
    const spoken: HonestyContext = {
      narration: 'Kyber is the key encapsulation winner.',
      facts: ['FBI warned about POC code.'],
    }
    expect(
      tokens(scene(`<Rise str="KYBER" /><Rise str="FBI" /><Rise str="POC" />`), spoken),
    ).toEqual([])
  })

  it('passes API, NSA and PQC when spoken or cited', () => {
    const code = scene(`<Rise str="API" /><Rise str="NSA" /><Rise str="PQC" />`)
    expect(tokens(code, ctx)).toEqual([])
  })

  it('stem-matches the narration and facts', () => {
    const spoken: HonestyContext = { narration: 'Kyberization of lattices.' }
    expect(tokens(scene(`<Rise str="KYBERIZED" />`), spoken)).toEqual([])
  })
})

describe('honesty: single-digit counters', () => {
  const ctx: HonestyContext = { narration: 'A model scores a query.' }

  it('passes the digits 0 to 9 and 10 as counters, axes and steps', () => {
    const code = scene(
      '<Rise str="0" /><Rise str="1 / 3" /><Rise str="STEP 7" /><Rise str="9" /><Rise str="10" />' +
        '<b>{0}</b><b>{5}</b><b>{10}</b>',
    )
    expect(tokens(code, ctx)).toEqual([])
  })

  it('flags a single digit that carries a unit, an invented stat', () => {
    const code = scene(
      '<b>5x faster</b><b>7%</b><b>3M users</b><b>$9</b><b>9 out of 10 devs</b><b>4 percent</b>',
    )
    expect(tokens(code, ctx).sort()).toEqual(['3', '4', '5', '7', '9'])
  })

  it('still flags multi-digit numbers and decimals', () => {
    const code = scene('<Rise str="11" /><Rise str="0.5" /><Rise str="73" /><Rise str="3.5" />')
    expect(tokens(code, ctx).sort()).toEqual(['0.5', '11', '3.5', '73'])
  })

  it('still flags a year anywhere when the script never gave it', () => {
    const code = scene('<Rise str="2031" /><b>{1999}</b>')
    expect(checkHonesty(code, ctx).map((f) => f.kind)).toEqual(['year', 'year'])
  })
})
