import raw from '../data.json'
import { FPS } from './tokens'
import { resolveStyle, type ReelData, type Word } from './types'

export type { Broll, Img, ReelData, ReelStyle, Word } from './types'
export const DATA = raw as unknown as ReelData
export const WORDS: Word[] = DATA.words.map(([text, start, end, box]) => ({
  text,
  start,
  end,
  box: box === true,
}))
export const STYLE = resolveStyle(DATA.style)
export const CHUNKS: Word[][] = (DATA.chunks ?? DATA.pages).map((p) => p.map((i) => WORDS[i]!))
export const PAGES: Word[][] = DATA.pages.map((p) => p.map((i) => WORDS[i]!))
export const TOTAL_FRAMES = Math.round(DATA.duration * FPS)
export const sec = (frames: number) => frames / FPS
export const frames = (s: number) => Math.round(s * FPS)

const norm = (s: string) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9%$.]/g, '')
    .replace(/\.$/, '')
const WD = WORDS.map((w) => [norm(w.text), w.start] as const)

/** Start time of the first `word` spoken at or after `after` (fallback `fb`). Words repeat: always pass `after`. */
export function at(word: string, after = 0, fb = after): number {
  const k = norm(word)
  const f = WD.find(([w, s]) => s >= after - 0.01 && w === k)
  return f ? f[1] : fb
}
/** End time of that word. */
export function endOf(word: string, after = 0, fb = after): number {
  const k = norm(word)
  const f = WORDS.find((w) => w.start >= after - 0.01 && norm(w.text) === k)
  return f ? f.end : fb
}
