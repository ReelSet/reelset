import type { PlannedScene, Word } from './types'

const norm = (w: string) => w.toUpperCase().replace(/[^A-Z0-9']/g, '')
const MAX_WORDS = 4
const FALLBACK_WORDS = 3

/** Words whose start falls inside a scene's window, in order. */
export function spokenIn(words: Word[], t0: number, t1: number): string[] {
  return words.filter(([, start]) => start >= t0 - 0.05 && start < t1).map(([w]) => w)
}

/** Only words the narrator says: the focal phrase narrowed to the scene's own words. */
function shownWords(focal: string, spoken: string[]): string[] {
  const said = new Set(spoken.map(norm).filter(Boolean))
  const fromFocal = focal
    .split(/\s+/)
    .map(norm)
    .filter((w) => w && said.has(w))
  if (fromFocal.length) return fromFocal.slice(0, MAX_WORDS)
  return spoken.map(norm).filter(Boolean).slice(0, FALLBACK_WORDS)
}

/** A safe scene when the model's file never worked: the key words as kinetic type. */
export function fallbackScene(s: PlannedScene, spoken: string[]): string {
  const words = shownWords(s.focal, spoken)
  const first = s.tone === 'ink' ? 'COL.lime' : 'fg'
  return [
    "import { type CraftScene } from '../kit/clock'",
    "import { Rise } from '../kit/draw'",
    "import { fit } from '../kit/measure'",
    "import { COL, CW, L, inkOf } from '../kit/tokens'",
    '',
    `const W = ${JSON.stringify(words)}`,
    'function Draw() {',
    `  const fg = inkOf('${s.tone}').fg`,
    '  return (',
    '    <>',
    '      {W.map((w, i) => (',
    '        <Rise',
    '          key={i}',
    '          str={w}',
    '          x={L}',
    '          base={520 + i * 150}',
    "          size={fit(w, 'BrikX', CW, 140, 60, -0.03)}",
    '          fam="BrikX"',
    `          color={i === 0 ? ${first} : fg}`,
    `          t0={${s.t0} + 0.1 + i * 0.25}`,
    '          ls={-0.03}',
    '        />',
    '      ))}',
    '    </>',
    '  )',
    '}',
    `export const ${s.id}: CraftScene = { id: '${s.id}', t0: ${s.t0}, t1: ${s.t1}, tone: '${s.tone}', cap: true,${s.exit ? " exit: 'up'," : ''} Draw }`,
    '',
  ].join('\n')
}
