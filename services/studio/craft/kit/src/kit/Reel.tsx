import {
  AbsoluteFill,
  Html5Audio,
  interpolate,
  Sequence,
  staticFile,
  useCurrentFrame,
} from 'remotion'
import { SCENES as AUTHORED } from '../scenes'
import { Captions, Finish, Header } from './chrome'
import { ClockCtx, clipFor, type CraftScene } from './clock'
import { DATA, STYLE, TOTAL_FRAMES, frames } from './data'
import { StudioCaptions } from './StudioCaptions'
import { END_SCENE } from './EndCard'
import { FontGate } from './fonts'
import { COL, FPS, H, PAGE, W, clamp, ei4, eo4 } from './tokens'

// The production seam (skia/src/render.ts): the outgoing scene accelerates away over its last 8
// frames, the incoming one decelerates in over its first 10, with a motion smear along the velocity.
const NOUT = 8 / 30
const NIN = 10 / 30
const D = 300
const DS = 325
const DY = 420
const DYS = 450
const SMEAR = [
  [-0.5, 1],
  [0, 0.5],
  [0.5, 1 / 3],
] as const

// The music bed's gain (the bed file sits at -26 LUFS): under the narration, then on the end card.
const BED_UNDER_VOICE = 0.16
const BED_END_CARD = 0.3

/** Authored scenes plus the end card, contiguous; the scene before the end card always exits up. */
export const ALL: CraftScene[] = (() => {
  const body = AUTHORED.filter((s) => s.t0 < DATA.endCardAt - 0.6).map((s) => ({ ...s }))
  const last = body[body.length - 1]
  if (last) {
    last.t1 = DATA.endCardAt
    last.exit = 'up'
  }
  return [...body, END_SCENE]
})()

const fromOf = (s: CraftScene) => frames(s.t0)
const lenOf = (s: CraftScene) => Math.max(1, frames(s.t1) - frames(s.t0))

export function sceneAt(t: number): CraftScene {
  return ALL.find((s) => t >= s.t0 && t < s.t1) ?? ALL[ALL.length - 1]!
}

function Body({ scene, t }: { scene: CraftScene; t: number }) {
  const { Draw } = scene
  return (
    <ClockCtx.Provider value={{ t, lt: t - scene.t0, scene, clip: clipFor(scene.id) }}>
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        style={{ position: 'absolute', inset: 0 }}
      >
        <rect width={W} height={H} fill={PAGE[scene.tone]} />
        <Draw />
      </svg>
    </ClockCtx.Provider>
  )
}

function seam(i: number, t: number): { x: number; y: number; vx: number; vy: number } | null {
  const s = ALL[i]!
  const next = ALL[i + 1]
  const dt = 1 / FPS
  const dur = s.t1 - s.t0
  const exitPos = (p: number, up: boolean) =>
    (up ? [0, -DY * ei4(p)] : [-D * ei4(p), 0]) as [number, number]
  const entryPos = (q: number, up: boolean) =>
    (up ? [0, DYS * (1 - eo4(q))] : [DS * (1 - eo4(q)), 0]) as [number, number]
  if (next && t >= s.t1 - NOUT && dur > NOUT + NIN) {
    const up = s.exit === 'up'
    const [x, y] = exitPos(clamp((t - (s.t1 - NOUT) + dt) / NOUT), up)
    const [x0, y0] = exitPos(clamp((t - (s.t1 - NOUT)) / NOUT), up)
    return { x, y, vx: x - x0, vy: y - y0 }
  }
  if (i > 0 && t < s.t0 + NIN) {
    const up = ALL[i - 1]!.exit === 'up'
    const [x, y] = entryPos((t - s.t0) / NIN, up)
    const [x1, y1] = entryPos(Math.min(1, (t - s.t0 + dt) / NIN), up)
    return { x, y, vx: x1 - x, vy: y1 - y }
  }
  return null
}

/** One scene inside its Sequence, with the production push seams. */
function SceneHost({ index, seams }: { index: number; seams: boolean }) {
  const f = useCurrentFrame()
  const scene = ALL[index]!
  const t = (fromOf(scene) + f) / FPS
  const xf = seams ? seam(index, t) : null
  if (!xf) return <Body scene={scene} t={t} />
  return (
    <AbsoluteFill style={{ background: COL.ink }}>
      {SMEAR.map(([k, a]) => (
        <AbsoluteFill
          key={k}
          style={{
            transform: `translate(${xf.x + xf.vx * 0.8 * k}px, ${xf.y + xf.vy * 0.8 * k}px)`,
            opacity: a,
          }}
        >
          <Body scene={scene} t={t} />
        </AbsoluteFill>
      ))}
    </AbsoluteFill>
  )
}

function Chrome({ t }: { t: number }) {
  const s = sceneAt(t)
  return (
    <>
      <Finish tone={s.tone} />
      {s.cap ? (
        STYLE.captions === 'studio' ? (
          <StudioCaptions t={t} tone={s.tone} />
        ) : (
          <Captions t={t} tone={s.tone} />
        )
      ) : null}
      <Header t={t} tone={s.tone} />
    </>
  )
}

export function Reel() {
  const f = useCurrentFrame()
  const end = frames(DATA.endCardAt)
  return (
    <AbsoluteFill style={{ background: COL.ink }}>
      <FontGate>
        {ALL.map((s, i) => (
          <Sequence key={s.id} from={fromOf(s)} durationInFrames={lenOf(s)} name={s.id}>
            <SceneHost index={i} seams />
          </Sequence>
        ))}
        <Chrome t={f / FPS} />
      </FontGate>
      {DATA.audio.map((a) => (
        <Sequence key={a.src} from={frames(a.at)} name={a.src}>
          <Html5Audio src={staticFile(a.src)} />
        </Sequence>
      ))}
      <Html5Audio
        src={staticFile('music/bed.m4a')}
        loop
        volume={(fr) =>
          interpolate(
            fr,
            [0, 20, end - 10, end + 15, TOTAL_FRAMES - 25, TOTAL_FRAMES],
            [0, BED_UNDER_VOICE, BED_UNDER_VOICE, BED_END_CARD, BED_END_CARD, 0],
            { extrapolateRight: 'clamp' },
          )
        }
      />
    </AbsoluteFill>
  )
}

/** One scene alone (no seams), with the chrome, for sheets and stills. */
export function OneScene({ id }: { id: string }) {
  const f = useCurrentFrame()
  const index = ALL.findIndex((s) => s.id === id)
  const s = ALL[index]!
  return (
    <AbsoluteFill style={{ background: COL.ink }}>
      <FontGate>
        <SceneHost index={index} seams={false} />
        <Chrome t={(fromOf(s) + f) / FPS} />
      </FontGate>
    </AbsoluteFill>
  )
}

export const sceneFrames = (s: CraftScene) => lenOf(s)
