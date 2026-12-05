export const W = 1080
export const H = 1920
export const FPS = 30

/** The production reel palette (workers/render/container/skia/src/engine/kit.ts). */
export const COL = {
  ink: '#0b0b0e',
  ink2: '#16161b',
  ink3: '#222229',
  bone: '#ece8dc',
  bone2: '#dcd7c8',
  lime: '#c8f751',
  limeInk: '#0b0d04',
  coral: '#ff5b3a',
  dim: '#8c8c95',
  white: '#f6f4ee',
  line: 'rgba(246,244,238,0.10)',
  lineInk: 'rgba(11,11,14,0.14)',
} as const

export type Tone = 'ink' | 'bone' | 'lime'

/** Foreground colors for content drawn on a page tone. */
export function inkOf(tone: Tone) {
  if (tone === 'bone')
    return { fg: COL.ink, sub: 'rgba(11,11,14,0.62)', faint: COL.lineInk, accent: COL.ink }
  if (tone === 'lime')
    return {
      fg: COL.limeInk,
      sub: 'rgba(11,13,4,0.66)',
      faint: 'rgba(11,13,4,0.16)',
      accent: COL.limeInk,
    }
  return { fg: COL.white, sub: 'rgba(246,244,238,0.62)', faint: COL.line, accent: COL.lime }
}

export const PAGE: Record<Tone, string> = { ink: COL.ink, bone: COL.bone, lime: COL.lime }

// Layout: the phone app covers the top ~11%, the bottom ~18% and a right rail.
export const L = 96
export const CW = 810
export const R = L + CW
export const HEADER_Y = 165
export const CONTENT_TOP = 330
export const ZONE_BOTTOM = 1400
export const CAPTION_BASE = 1530

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v))
/** Progress of `t` through [a, a + d], clamped to 0..1. */
export const pr = (t: number, a: number, d: number) =>
  d <= 0 ? (t >= a ? 1 : 0) : clamp((t - a) / d)
export const mix = (a: number, b: number, p: number) => a + (b - a) * p

// House easing: expo-out for entries, power4 in for exits, back-out only for stamps and markers.
export const eo = (p: number) => (p >= 1 ? 1 : 1 - 2 ** (-10 * p))
export const eo3 = (p: number) => 1 - (1 - p) ** 3
export const eo4 = (p: number) => 1 - (1 - p) ** 4
export const ei4 = (p: number) => p ** 4
export const eio = (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2)
export const eb = (p: number, s = 1.7) => 1 + (s + 1) * (p - 1) ** 3 + s * (p - 1) ** 2

/** Deterministic 0..1 noise (no Math.random: every frame must render the same way twice). */
export const rnd = (i: number) => Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1

export type Pt = [number, number]
export function polyLen(pts: Pt[]): number {
  let l = 0
  for (let i = 1; i < pts.length; i++)
    l += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1])
  return l
}
/** Point at fraction `q` of a polyline's length. */
export function along(pts: Pt[], q: number): Pt {
  let d = polyLen(pts) * clamp(q)
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1]!
    const [bx, by] = pts[i]!
    const l = Math.hypot(bx - ax, by - ay)
    if (d <= l) return [mix(ax, bx, l ? d / l : 0), mix(ay, by, l ? d / l : 0)]
    d -= l
  }
  return pts[pts.length - 1]!
}
