import { AbsoluteFill, interpolate, spring, Easing } from 'remotion'
import { CHUNK_LEAD as LEAD, chunkAt } from './captions'
import { CHUNKS } from './data'
import { STACK } from './fonts'
import { FPS, type Tone } from './tokens'

// The studio (qwen-v1) caption: the active script chunk builds up word by word, centered; spoken
// key words are bold inside a blue selection box with two handles. Placed in the caption zone.
const fontFamily = STACK.Inter

const TOP = 1385
const BAND = 230

const PALETTE = {
  dark: {
    text: '#F4F4F4',
    muted: '#8C8C8C',
    card: '#1C1D1D',
    boxFill: 'rgba(59,130,246,0.22)',
    boxStroke: '#5B8FF0',
  },
  light: {
    text: '#111111',
    muted: '#6E6E6E',
    card: '#FFFFFF',
    boxFill: 'rgba(59,130,246,0.14)',
    boxStroke: '#2F6FE0',
  },
}
type Pal = (typeof PALETTE)['dark']

const ease = Easing.bezier(0.22, 1, 0.36, 1)
const prog = (t: number, at: number, dur: number) =>
  interpolate(t, [at, at + dur], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: ease,
  })
const pop = (t: number, at: number) =>
  spring({ frame: (t - at) * FPS, fps: FPS, config: { damping: 12, stiffness: 180, mass: 0.7 } })

function SelectionBox({ p, k }: { p: Pal; k: number }) {
  const handle = {
    position: 'absolute' as const,
    width: 13,
    height: 13,
    borderRadius: 7,
    background: p.card,
    border: `3px solid ${p.boxStroke}`,
    transform: `scale(${k})`,
  }
  return (
    <div
      style={{
        position: 'absolute',
        inset: '2px -10px 0px -10px',
        background: p.boxFill,
        border: `3px solid ${p.boxStroke}`,
        borderRadius: 6,
        opacity: Math.min(1, k * 1.5),
        transform: `scale(${0.7 + 0.3 * k})`,
        zIndex: -1,
      }}
    >
      <div style={{ ...handle, left: -9, top: -9 }} />
      <div style={{ ...handle, right: -9, bottom: -9 }} />
    </div>
  )
}

export function StudioCaptions({ t, tone }: { t: number; tone: Tone }) {
  const hit = chunkAt(CHUNKS, t)
  if (!hit) return null
  const p = tone === 'ink' ? PALETTE.dark : PALETTE.light
  const shown = hit.words.slice(0, hit.active + 1)
  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      <div
        style={{
          position: 'absolute',
          top: TOP,
          left: 70,
          right: 70,
          height: BAND,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            fontFamily,
            fontSize: 66,
            lineHeight: 1.3,
            letterSpacing: -1.2,
            textAlign: 'center',
            textShadow: tone === 'ink' ? '0 2px 18px rgba(0,0,0,0.55)' : undefined,
          }}
        >
          {shown.map((w, i) => {
            const k = prog(t, w.start - LEAD, 5 / FPS)
            const strong = i === hit.active || w.box
            return (
              <span
                key={`${w.start}-${w.text}`}
                style={{
                  position: 'relative',
                  display: 'inline-block',
                  margin: w.box ? '0 16px' : '0 9px',
                  opacity: k,
                  transform: `translateY(${(1 - k) * 14}px)`,
                  fontWeight: strong ? 700 : 400,
                  color: strong ? p.text : p.muted,
                  zIndex: 0,
                }}
              >
                {w.box ? <SelectionBox p={p} k={pop(t, w.start - LEAD)} /> : null}
                {w.text}
              </span>
            )
          })}
        </div>
      </div>
    </AbsoluteFill>
  )
}
