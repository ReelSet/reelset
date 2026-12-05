import type { Word } from './types'

/** Studio captions show a word two frames before it is spoken. */
export const CHUNK_LEAD = 2 / 30
const CHUNK_LINGER = 0.6

const PAGE_LEAD = 0.16
const PAGE_LINGER = 0.25
const LAST_WORD_MAX_S = 0.8

/** The studio caption chunk on screen at `t` and how many of its words are revealed. */
export function chunkAt(chunks: Word[][], t: number): { words: Word[]; active: number } | null {
  let best: { words: Word[]; active: number } | null = null
  for (const words of chunks) {
    const first = words[0]
    if (!first || first.start - CHUNK_LEAD > t) continue
    let active = -1
    words.forEach((w, i) => {
      if (w.start - CHUNK_LEAD <= t) active = i
    })
    best = { words, active }
  }
  if (!best) return null
  const last = best.words[best.words.length - 1]!
  return t > last.end + CHUNK_LINGER ? null : best
}

/** Index of the production caption page on screen at `t`, or -1. */
export function pageAt(pages: Word[][], t: number): number {
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!
    const first = page[0]
    const last = page[page.length - 1]
    if (!first || !last) continue
    const next = pages[i + 1]?.[0]?.start ?? Infinity
    const spoken = Math.min(last.end, last.start + LAST_WORD_MAX_S)
    if (t >= first.start - PAGE_LEAD && t < Math.min(next - PAGE_LEAD, spoken + PAGE_LINGER))
      return i
  }
  return -1
}

/** A word as captioned: trailing punctuation dropped, dotted abbreviations (U.S.) kept. */
export const captionWord = (s: string) =>
  /^(?:[A-Za-z]\.){2,}$/.test(s) ? s : s.replace(/[.,;:]+$/, '') || s
