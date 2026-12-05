import { useMemo } from 'react'
import { AbsoluteFill } from 'remotion'
import { captionWord, pageAt as pageAtIn } from './captions'
import { DATA, PAGES, STYLE, type Word } from './data'
import { STACK } from './fonts'
import { fit, measure, wrap } from './measure'
import { CAPTION_BASE, COL, H, HEADER_Y, L, R, W, clamp, eo, mix, pr, type Tone } from './tokens'

const SCALE = 1.45
const SEG_GAP = 8

/** The source glyph on a 24-unit grid (news/article: a page with lines). */
function Glyph({ x, y, size, light }: { x: number; y: number; size: number; light: boolean }) {
  const fg = light ? COL.ink : '#f4f4f5'
  return (
    <g
      transform={`translate(${x} ${y}) scale(${size / 24})`}
      fill="none"
      stroke={fg}
      strokeWidth={1.8}
      strokeLinecap="round"
    >
      <rect x={3} y={3.5} width={18} height={17} rx={3} />
      <path d="M7 8.5h10M7 12h10M7 15.5h6" />
    </g>
  )
}

/** Pill with the source glyph and label (the production chip). */
export function Chip({
  x,
  y,
  label,
  size = SCALE,
  light = false,
}: {
  x: number
  y: number
  label: string
  size?: number
  light?: boolean
}) {
  const fs = 16 * size
  const w = 40 * size + measure(label, 'Geist', fs, 0.01) + 14 * size + 2
  const h = 36 * size + 2
  return (
    <g>
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={h / 2}
        fill={light ? 'rgba(11,11,14,0.07)' : 'rgba(255,255,255,0.06)'}
      />
      <rect
        x={x + 0.5}
        y={y + 0.5}
        width={w - 1}
        height={h - 1}
        rx={h / 2}
        fill="none"
        stroke={light ? 'rgba(11,11,14,0.12)' : 'rgba(255,255,255,0.09)'}
        strokeWidth={1}
      />
      <Glyph x={x + 1 + 10 * size} y={y + (h - 20 * size) / 2} size={20 * size} light={light} />
      <text
        x={x + 1 + 40 * size}
        y={y + h / 2 + 1}
        dominantBaseline="middle"
        fontFamily={STACK.Geist}
        fontWeight={600}
        fontSize={fs}
        letterSpacing={0.01 * fs}
        fill={light ? COL.ink : '#f4f4f5'}
      >
        {label}
      </text>
    </g>
  )
}

function Wordmark({ xr, mid, light }: { xr: number; mid: number; light: boolean }) {
  const size = 1.5
  const fs = 17 * size
  const tw = measure('reelset', 'Geist', fs, -0.01)
  const sq = 10 * size
  const x = xr - (sq + 8 * size + tw)
  return (
    <g>
      <rect
        x={x}
        y={mid - sq / 2}
        width={sq}
        height={sq}
        rx={3 * size}
        fill={light ? COL.ink : COL.lime}
      />
      <text
        x={x + sq + 8 * size}
        y={mid + 1}
        dominantBaseline="middle"
        fontFamily={STACK.Geist}
        fontWeight={700}
        fontSize={fs}
        letterSpacing={-0.01 * fs}
        fill={light ? COL.ink : '#f4f4f5'}
      >
        reelset
      </text>
    </g>
  )
}

/** Header: one progress segment per narration section, the source chip and the wordmark. */
export function Header({ t, tone }: { t: number; tone: Tone }) {
  const light = tone !== 'ink'
  const segs = DATA.segments
  const n = Math.max(1, segs.length)
  const segW = (R - L - SEG_GAP * (n - 1)) / n
  const cy = HEADER_Y + 24
  const h = 36 * SCALE + 2
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: 'absolute', inset: 0 }}>
      {light ? null : (
        <>
          <linearGradient id="hdr" x1={0} y1={0} x2={0} y2={320} gradientUnits="userSpaceOnUse">
            <stop offset={0} stopColor="rgb(9,9,11)" stopOpacity={0.7} />
            <stop offset={0.7} stopColor="rgb(9,9,11)" stopOpacity={0.45} />
            <stop offset={1} stopColor="rgb(9,9,11)" stopOpacity={0} />
          </linearGradient>
          <rect width={W} height={320} fill="url(#hdr)" />
        </>
      )}
      {(STYLE.progress ? segs : []).map(([a, b], i) => {
        const x = L + i * (segW + SEG_GAP)
        const fill = clamp((t - a) / Math.max(0.01, b - a))
        return (
          <g key={i}>
            <rect
              x={x}
              y={HEADER_Y}
              width={segW}
              height={6}
              rx={3}
              fill={light ? 'rgba(11,11,14,0.16)' : 'rgba(255,255,255,0.18)'}
            />
            {fill > 0 ? (
              <rect
                x={x}
                y={HEADER_Y}
                width={Math.max(6, segW * fill)}
                height={6}
                rx={3}
                fill={light ? COL.ink : '#f4f4f5'}
              />
            ) : null}
          </g>
        )
      })}
      <Chip x={L} y={cy} label={DATA.source.label} light={light} />
      <Wordmark xr={R - 16} mid={cy + h / 2} light={light} />
    </svg>
  )
}

const CAP_W = 810
const CAP_MAX = 68
const CAP_MIN = 46
const CAP_LS = -0.025
const pageAt = (t: number) => pageAtIn(PAGES, t)

type Lay = { size: number; lines: { idx: number[]; xs: number[]; ws: number[] }[]; strs: string[] }

function layout(page: Word[]): Lay {
  const strs = page.map((w) => captionWord(w.text))
  const whole = strs.join(' ')
  let size = CAP_MAX
  let lines = wrap(whole, 'BrikX', size, CAP_W, CAP_LS)
  while (size > CAP_MIN && lines.length > 2) {
    size -= 2
    lines = wrap(whole, 'BrikX', size, CAP_W, CAP_LS)
  }
  size = Math.min(size, ...lines.map((l) => fit(l, 'BrikX', CAP_W, size, CAP_MIN, CAP_LS)))
  const gap = measure(' ', 'BrikX', size, CAP_LS) + 6
  let wi = 0
  return {
    size,
    strs,
    lines: lines.map((ls) => {
      const count = ls.split(' ').length
      const idx = Array.from({ length: count }, (_, k) => wi + k)
      wi += count
      const ws = idx.map((k) => measure(strs[k] ?? '', 'BrikX', size, CAP_LS))
      const xs: number[] = []
      let x = L
      for (const w of ws) {
        xs.push(x)
        x += w + gap
      }
      return { idx, xs, ws }
    }),
  }
}

/** Lower-third karaoke: words rise in, spoken words go full, the current word is lime with a sliding underline. */
export function Captions({ t, tone }: { t: number; tone: Tone }) {
  const pi = pageAt(t)
  const page = pi >= 0 ? PAGES[pi]! : null
  const lay = useMemo(() => (page ? layout(page) : null), [page])
  if (!page || !lay) return null
  const light = tone !== 'ink'
  const fullCol = light ? COL.ink : COL.white
  const upcoming = light ? 'rgba(11,11,14,0.30)' : 'rgba(246,244,238,0.32)'
  const nowCol = light ? COL.ink : COL.lime
  let cur = -1
  page.forEach((w, i) => {
    if (t >= w.start) cur = i
  })
  const appear = page[0]!.start - 0.16
  const lh = lay.size * 1.14
  const base0 = CAPTION_BASE - (lay.lines.length - 1) * lh
  const top = base0 - lay.size * 1.4
  const pos = (wi: number) => {
    for (const [li, line] of lay.lines.entries()) {
      const k = line.idx.indexOf(wi)
      if (k >= 0) return { x: line.xs[k]!, w: line.ws[k]!, y: base0 + li * lh }
    }
    return null
  }
  let underline = null
  if (cur >= 0) {
    const c = pos(cur)
    const p = pos(Math.max(0, cur - 1))
    if (c && p) {
      const g = eo(pr(t - page[cur]!.start, 0, 0.2))
      const same = c.y === p.y
      underline = (
        <rect
          x={same ? mix(p.x, c.x, g) : c.x}
          y={c.y + 14}
          width={same ? mix(p.w, c.w, g) : c.w}
          height={7}
          rx={3.5}
          fill={nowCol}
          opacity={eo(pr(t, appear + 0.1, 0.3))}
        />
      )
    }
  }
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: 'absolute', inset: 0 }}>
      {light ? null : (
        <>
          <linearGradient
            id="capband"
            x1={0}
            y1={top - 60}
            x2={0}
            y2={CAPTION_BASE + 90}
            gradientUnits="userSpaceOnUse"
          >
            <stop offset={0} stopColor="rgb(9,9,11)" stopOpacity={0} />
            <stop offset={0.35} stopColor="rgb(9,9,11)" stopOpacity={0.55} />
            <stop offset={1} stopColor="rgb(9,9,11)" stopOpacity={0.55} />
          </linearGradient>
          <rect
            x={0}
            y={top - 60}
            width={W}
            height={CAPTION_BASE + 150 - top}
            fill="url(#capband)"
          />
        </>
      )}
      {lay.lines.map((line, li) =>
        line.idx.map((wi, k) => {
          const p = eo(pr(t, appear + wi * 0.06, 0.32))
          if (p <= 0) return null
          const w = page[wi]!
          const now = wi === cur
          const spoken = wi <= cur
          const pop = now ? 1 + 0.06 * Math.sin(Math.min(1, (t - w.start) / 0.18) * Math.PI) : 1
          const x = line.xs[k]!
          const ww = line.ws[k]!
          const base = base0 + li * lh
          const col = now || (w.box && spoken) ? nowCol : spoken ? fullCol : upcoming
          return (
            <svg
              key={wi}
              x={x - 30}
              y={base - lay.size * 1.02}
              width={ww + 60}
              height={lay.size * 1.42}
              overflow="hidden"
            >
              <g transform={`translate(${30 + ww / 2} ${lay.size * 1.02}) scale(${pop})`}>
                <text
                  x={-ww / 2}
                  y={(1 - p) * lay.size * 0.9}
                  fontFamily={STACK.BrikX}
                  fontSize={lay.size}
                  letterSpacing={CAP_LS * lay.size}
                  fill={col}
                >
                  {lay.strs[wi]}
                </text>
              </g>
            </svg>
          )
        }),
      )}
      {underline}
    </svg>
  )
}

let grainUrl: string | null = null
function grain(): string {
  if (grainUrl) return grainUrl
  const cv = document.createElement('canvas')
  cv.width = cv.height = 512
  const g = cv.getContext('2d')!
  const id = g.createImageData(512, 512)
  let seed = 7
  const r = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296
  for (let i = 0; i < id.data.length; i += 4) {
    const v = r() > 0.5 ? 255 : 0
    id.data[i] = id.data[i + 1] = id.data[i + 2] = v
    id.data[i + 3] = 10 + r() * 3
  }
  g.putImageData(id, 0, 0)
  grainUrl = cv.toDataURL('image/png')
  return grainUrl
}

/** Vignette on dark pages and static film grain over everything but the chrome. */
export function Finish({ tone }: { tone: Tone }) {
  return (
    <AbsoluteFill>
      {tone === 'ink' ? (
        <AbsoluteFill
          style={{
            background: `radial-gradient(ellipse ${H * 0.78}px ${H * 0.78}px at 50% 47%, rgba(0,0,0,0) ${(0.3 / 0.78) * 100}%, rgba(0,0,0,0.38) 100%)`,
          }}
        />
      ) : null}
      <AbsoluteFill style={{ backgroundImage: `url(${grain()})`, backgroundRepeat: 'repeat' }} />
    </AbsoluteFill>
  )
}
