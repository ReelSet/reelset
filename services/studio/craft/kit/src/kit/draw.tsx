import type { ReactNode } from 'react'
import { useClock } from './clock'
import { STACK, type Fam } from './fonts'
import ICONS_RAW from './icons.json'
import { measure } from './measure'
import { COL, H, W, clamp, eb, ei4, eo, polyLen, pr, type Pt } from './tokens'

type Align = 'left' | 'center' | 'right'
const anchor = (a?: Align) => (a === 'center' ? 'middle' : a === 'right' ? 'end' : 'start')

/** Full-frame fill: start every scene with one. */
export function Bg({ color }: { color: string }) {
  return <rect x={-40} y={-40} width={W + 80} height={H + 80} fill={color} />
}

/** Static text at a baseline. */
export function Txt({
  children,
  x,
  y,
  fam,
  size,
  color,
  ls = 0,
  align,
  alpha = 1,
}: {
  children: ReactNode
  x: number
  y: number
  fam: Fam
  size: number
  color: string
  ls?: number
  align?: Align
  alpha?: number
}) {
  if (alpha <= 0) return null
  return (
    <text
      x={x}
      y={y}
      fontFamily={STACK[fam]}
      fontSize={size}
      fill={color}
      letterSpacing={ls * size}
      textAnchor={anchor(align)}
      opacity={alpha}
      style={{ whiteSpace: 'pre' }}
    >
      {children}
    </text>
  )
}

type RiseOpts = {
  dur?: number
  ls?: number
  align?: Align
  dist?: number
  /** Time the word leaves (rises out, ei4). */
  out?: number | null
  outDur?: number
  alpha?: number
}

/** Masked word rise (expo-out) starting at `t0`, the house title move. */
export function Rise({
  str,
  x,
  base,
  size,
  fam,
  color,
  t0,
  ...o
}: {
  str: string
  x: number
  base: number
  size: number
  fam: Fam
  color: string
  t0: number
} & RiseOpts) {
  const { t } = useClock()
  const ls = o.ls ?? 0
  const w = measure(str, fam, size, ls)
  const x0 = o.align === 'center' ? x - w / 2 : o.align === 'right' ? x - w : x
  const p = pr(t, t0, o.dur ?? 0.5)
  if (p <= 0) return null
  let off = (1 - eo(p)) * size * (o.dist ?? 1.1)
  if (o.out !== undefined && o.out !== null) {
    const q = pr(t, o.out, o.outDur ?? 0.3)
    if (q >= 1) return null
    if (q > 0) off = -ei4(q) * size * 1.15
  }
  const top = base - size * 0.98
  return (
    <svg x={x0 - 40} y={top} width={w + 80} height={size * 1.32} overflow="hidden">
      <Txt x={40} y={base - top + off} fam={fam} size={size} color={color} ls={ls} alpha={o.alpha}>
        {str}
      </Txt>
    </svg>
  )
}

/** Per-character rise, `step` seconds apart. */
export function RiseChars({
  str,
  x,
  base,
  size,
  fam,
  color,
  t0,
  step = 0.026,
  dur = 0.5,
  ls = 0,
  align,
}: {
  str: string
  x: number
  base: number
  size: number
  fam: Fam
  color: string
  t0: number
  step?: number
  dur?: number
  ls?: number
  align?: 'left' | 'center'
}) {
  const w = measure(str, fam, size, ls)
  const x0 = align === 'center' ? x - w / 2 : x
  return (
    <>
      {[...str].map((ch, i) => {
        const cx = x0 + measure(str.slice(0, i), fam, size, ls)
        return (
          <Rise
            key={i}
            str={ch}
            x={cx}
            base={base}
            size={size}
            fam={fam}
            color={color}
            t0={t0 + i * step}
            dur={dur}
            ls={ls}
          />
        )
      })}
    </>
  )
}

export function RRect({
  x,
  y,
  w,
  h,
  r,
  fill = 'none',
  stroke,
  sw = 2,
  alpha = 1,
  dash,
}: {
  x: number
  y: number
  w: number
  h: number
  r: number
  fill?: string
  stroke?: string
  sw?: number
  alpha?: number
  dash?: string
}) {
  if (w <= 0 || h <= 0 || alpha <= 0) return null
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  return (
    <rect
      x={x}
      y={y}
      width={w}
      height={h}
      rx={rr}
      fill={fill}
      stroke={stroke}
      strokeWidth={stroke ? sw : undefined}
      strokeDasharray={dash}
      opacity={alpha}
    />
  )
}

/** Polyline drawn on by `prog` 0..1 of its length. */
export function Line({
  pts,
  prog = 1,
  color,
  w = 4,
  close = false,
  dash,
  alpha = 1,
  cap = 'round',
}: {
  pts: Pt[]
  prog?: number
  color: string
  w?: number
  close?: boolean
  dash?: string
  alpha?: number
  cap?: 'round' | 'butt' | 'square'
}) {
  if (prog <= 0 || pts.length < 2 || alpha <= 0) return null
  const d =
    pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('') +
    (close ? 'Z' : '')
  const len =
    polyLen(pts) +
    (close ? Math.hypot(pts[0]![0] - pts.at(-1)![0], pts[0]![1] - pts.at(-1)![1]) : 0)
  const drawn = prog >= 1 ? undefined : `${(len * prog).toFixed(1)} ${len + 40}`
  return (
    <path
      d={d}
      fill="none"
      stroke={color}
      strokeWidth={w}
      strokeLinecap={cap}
      strokeLinejoin="round"
      strokeDasharray={dash ?? drawn}
      opacity={alpha}
    />
  )
}

/** Any SVG path drawn on by `prog` (pathLength-normalised). */
export function PathOn({
  d,
  prog = 1,
  color,
  w = 4,
  fill = 'none',
  alpha = 1,
}: {
  d: string
  prog?: number
  color: string
  w?: number
  fill?: string
  alpha?: number
}) {
  if (prog <= 0 || alpha <= 0) return null
  return (
    <path
      d={d}
      pathLength={1}
      fill={fill}
      stroke={color}
      strokeWidth={w}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray={prog >= 1 ? undefined : `${prog} 2`}
      opacity={alpha}
    />
  )
}

const ICONS = ICONS_RAW as Record<string, { d: string; len: number }[]>
export const ICON_NAMES = Object.keys(ICONS).sort()

/** Lucide line icon, top-left (x, y), `size` px, drawn on by `prog`. `lw` is in the icon's 24-unit grid. */
export function Icon({
  name,
  x,
  y,
  size,
  prog = 1,
  color,
  lw = 2,
  alpha = 1,
}: {
  name: string
  x: number
  y: number
  size: number
  prog?: number
  color: string
  lw?: number
  alpha?: number
}) {
  const parts = ICONS[name]
  if (!parts || prog <= 0 || alpha <= 0) return null
  const total = parts.reduce((a, b) => a + b.len, 0)
  let run = prog * total
  return (
    <g transform={`translate(${x} ${y}) scale(${size / 24})`} opacity={alpha}>
      {parts.map((p, i) => {
        const take = Math.min(run, p.len)
        run -= p.len
        if (take <= 0.01) return null
        return (
          <path
            key={i}
            d={p.d}
            fill="none"
            stroke={color}
            strokeWidth={lw}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={take >= p.len - 0.01 ? undefined : `${take} ${p.len + 50}`}
          />
        )
      })}
    </g>
  )
}

/** Transform group: translate to (x, y), then rotate (deg) and scale about that point; `ox, oy` shifts content. */
export function G({
  x = 0,
  y = 0,
  s = 1,
  sx,
  sy,
  r = 0,
  o = 1,
  children,
}: {
  x?: number
  y?: number
  s?: number
  sx?: number
  sy?: number
  r?: number
  o?: number
  children: ReactNode
}) {
  if (o <= 0) return null
  return (
    <g transform={`translate(${x} ${y}) rotate(${r}) scale(${sx ?? s} ${sy ?? s})`} opacity={o}>
      {children}
    </g>
  )
}

/** Shockwave from (x, y) at `t0`: two rings 0.1 s apart, radius eo, alpha and width falling. */
export function Ring({
  x,
  y,
  t0,
  color = COL.lime,
  r0 = 40,
  r1 = 180,
  dur = 0.5,
  w = 6,
}: {
  x: number
  y: number
  t0: number
  color?: string
  r0?: number
  r1?: number
  dur?: number
  w?: number
}) {
  const { t } = useClock()
  return (
    <>
      {[0, 0.1].map((d) => {
        const q = pr(t, t0 + d, dur)
        if (q <= 0 || q >= 1) return null
        return (
          <circle
            key={d}
            cx={x}
            cy={y}
            r={r0 + (r1 - r0) * eo(q)}
            fill="none"
            stroke={color}
            strokeWidth={w * (1 - q) + 0.5}
            opacity={1 - q}
          />
        )
      })}
    </>
  )
}

/** Stamp slam at `t0`: scale 1.7 -> 1 (back-out) with a 3-frame shake. Content is centered on (x, y). */
export function Stamp({
  x,
  y,
  t0,
  rot = -4,
  children,
}: {
  x: number
  y: number
  t0: number
  rot?: number
  children: ReactNode
}) {
  const { t } = useClock()
  const p = pr(t, t0, 0.38)
  if (p <= 0) return null
  const k = 1.7 - 0.7 * eb(p, 1.9)
  const f = (t - t0) * 30
  const shake = f > 3 && f < 7 ? Math.sin(f * 2.7) * 5 * (1 - (f - 3) / 4) : 0
  return (
    <G x={x + shake} y={y + shake * 0.4} r={rot} s={k} o={clamp(p * 4)}>
      {children}
    </G>
  )
}

/** Width of a string, for laying words side by side. */
export { measure }
