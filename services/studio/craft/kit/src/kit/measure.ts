import { STACK, type Fam } from './fonts'

let ctx: CanvasRenderingContext2D | null = null
const cache = new Map<string, number>()

/** Advance width of `str` in px, matching how SVG text with the same letter-spacing renders. */
export function measure(str: string, fam: Fam, size: number, ls = 0): number {
  const key = `${fam}|${size}|${ls}|${str}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  ctx ??= document.createElement('canvas').getContext('2d')!
  ctx.font = `${size}px ${STACK[fam]}`
  ;(ctx as unknown as { letterSpacing: string }).letterSpacing = `${(ls * size).toFixed(2)}px`
  const w = ctx.measureText(String(str)).width
  if (cache.size > 8000) cache.clear()
  cache.set(key, w)
  return w
}

/** Largest size (stepping by 2) at which `str` fits `maxW`. */
export function fit(str: string, fam: Fam, maxW: number, max: number, min = 20, ls = 0): number {
  let s = max
  while (s > min && measure(str, fam, s, ls) > maxW) s -= 2
  return s
}

/** Greedy word wrap to `maxW`. */
export function wrap(str: string, fam: Fam, size: number, maxW: number, ls = 0): string[] {
  const out: string[] = []
  let line = ''
  for (const word of String(str).split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word
    if (measure(next, fam, size, ls) <= maxW || !line) line = next
    else {
      out.push(line)
      line = word
    }
  }
  if (line) out.push(line)
  return out
}
