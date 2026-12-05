import { useId, type ReactNode } from 'react'
import { OffthreadVideo, staticFile } from 'remotion'
import { useClock } from './clock'
import { DATA, type Broll, type Img } from './data'
import { COL, H, W } from './tokens'

export type Box = { x: number; y: number; w: number; h: number }
const FULL: Box = { x: 0, y: 0, w: W, h: H }

/** A job image by name (`og`, `article`, `page`), or null when the reel has none. */
export const img = (name: string): Img | null => DATA.images[name] ?? null

/** Cover-fit an image into `box` with zoom `k` about focus (fx, fy), clipped to the box. */
export function Cover({
  image,
  k = 1,
  fx = 0.5,
  fy = 0.5,
  box = FULL,
  alpha = 1,
}: {
  image: Img | null
  k?: number
  fx?: number
  fy?: number
  box?: Box
  alpha?: number
}) {
  if (!image || alpha <= 0) return null
  const s = Math.max(box.w / image.w, box.h / image.h) * k
  const dw = image.w * s
  const dh = image.h * s
  const x = Math.min(0, Math.max(box.w - dw, box.w / 2 - dw * fx))
  const y = Math.min(0, Math.max(box.h - dh, box.h / 2 - dh * fy))
  return (
    <svg x={box.x} y={box.y} width={box.w} height={box.h} overflow="hidden" opacity={alpha}>
      <image
        href={staticFile(image.src)}
        x={x}
        y={y}
        width={dw}
        height={dh}
        preserveAspectRatio="none"
      />
    </svg>
  )
}

/** The whole image contained in `box` (no crop); returns the element and the drawn rect. */
export function containRect(image: Img, box: Box): Box {
  const s = Math.min(box.w / image.w, box.h / image.h)
  const w = image.w * s
  const h = image.h * s
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h }
}

/** Full-frame blurred, dimmed copy of an image, for behind a contained card. */
export function Backdrop({ image, dim = 0.72 }: { image: Img | null; dim?: number }) {
  const id = useId().replace(/:/g, '')
  if (!image) return null
  return (
    <>
      <filter id={`bl${id}`} x="-10%" y="-10%" width="120%" height="120%">
        <feGaussianBlur stdDeviation={46} />
      </filter>
      <g filter={`url(#bl${id})`}>
        <Cover image={image} k={1.15} />
      </g>
      <rect width={W} height={H} fill={`rgba(11,11,14,${dim})`} />
    </>
  )
}

/** Image in a rounded card with a drop shadow and a slow push `k` toward its focus. */
export function ImageCard({
  image,
  box,
  r = 26,
  k = 1,
  fx,
  fy,
  alpha = 1,
}: {
  image: Img | null
  box: Box
  r?: number
  k?: number
  fx?: number
  fy?: number
  alpha?: number
}) {
  const id = useId().replace(/:/g, '')
  if (!image || alpha <= 0) return null
  return (
    <g opacity={alpha}>
      <rect
        x={box.x + 6}
        y={box.y + 18}
        width={box.w}
        height={box.h}
        rx={r}
        fill="rgba(0,0,0,0.45)"
      />
      <clipPath id={`cc${id}`}>
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={r} />
      </clipPath>
      <g clipPath={`url(#cc${id})`}>
        <Cover
          image={image}
          k={k}
          fx={fx ?? image.focus?.[0]}
          fy={fy ?? image.focus?.[1]}
          box={box}
        />
      </g>
    </g>
  )
}

/**
 * This scene's b-roll frame, cover-fit into `box` with push `k`. Already graded by the job (prod grades
 * in the decoder the same way). Plays from the scene's start; null when the reel has no clip here.
 */
export function Clip({
  clip,
  k = 1,
  box = FULL,
  alpha = 1,
  fx = 0.5,
  fy = 0.5,
}: {
  clip: Broll | null
  k?: number
  box?: Box
  alpha?: number
  fx?: number
  fy?: number
}) {
  if (!clip || alpha <= 0) return null
  const s = Math.max(box.w / 1080, box.h / 1920) * k
  const dw = 1080 * s
  const dh = 1920 * s
  const x = Math.min(0, Math.max(box.w - dw, box.w / 2 - dw * fx))
  const y = Math.min(0, Math.max(box.h - dh, box.h / 2 - dh * fy))
  return (
    <svg x={box.x} y={box.y} width={box.w} height={box.h} overflow="hidden" opacity={alpha}>
      <foreignObject x={x} y={y} width={dw} height={dh}>
        <OffthreadVideo
          src={staticFile(clip.src)}
          muted
          style={{ width: dw, height: dh, display: 'block', objectFit: 'cover' }}
        />
      </foreignObject>
    </svg>
  )
}

/** Clip inside a rounded window (split/monitor treatment). */
export function ClipWindow({
  clip,
  box,
  r = 28,
  k = 1,
  alpha = 1,
  fx,
  fy,
}: {
  clip: Broll | null
  box: Box
  r?: number
  k?: number
  alpha?: number
  fx?: number
  fy?: number
}) {
  const id = useId().replace(/:/g, '')
  if (!clip || alpha <= 0) return null
  return (
    <g opacity={alpha}>
      <clipPath id={`cw${id}`}>
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={r} />
      </clipPath>
      <g clipPath={`url(#cw${id})`}>
        <Clip clip={clip} k={k} box={box} fx={fx} fy={fy} />
      </g>
    </g>
  )
}

/**
 * Knock-out type: the footage shows through the letters drawn by `children` (draw them in white),
 * over the same footage darkened by `under` (0..1 ink). Same `k` for both so letters read as windows.
 */
export function Knockout({
  clip,
  k = 1,
  under = 0.68,
  tint = 0.22,
  children,
}: {
  clip: Broll | null
  k?: number
  under?: number
  tint?: number
  children: ReactNode
}) {
  const id = useId().replace(/:/g, '')
  return (
    <>
      {clip ? <Clip clip={clip} k={k} /> : null}
      <rect width={W} height={H} fill={COL.ink} opacity={clip ? under : 1} />
      <mask id={`ko${id}`} maskUnits="userSpaceOnUse" x={0} y={0} width={W} height={H}>
        <rect width={W} height={H} fill="black" />
        {children}
      </mask>
      <g mask={`url(#ko${id})`}>
        {clip ? <Clip clip={clip} k={k} /> : <rect width={W} height={H} fill={COL.lime} />}
        <rect width={W} height={H} fill={COL.lime} opacity={clip ? tint : 0} />
      </g>
    </>
  )
}

/** Vertical scrim: clear at `y0`, `a` ink by `y1` and below (type over footage). */
export function Scrim({
  y0 = 640,
  y1 = 1100,
  a = 0.82,
  top = 0,
}: {
  y0?: number
  y1?: number
  a?: number
  top?: number
}) {
  const id = useId().replace(/:/g, '')
  return (
    <>
      <linearGradient id={`sc${id}`} x1={0} y1={y0} x2={0} y2={y1} gradientUnits="userSpaceOnUse">
        <stop offset={0} stopColor={COL.ink} stopOpacity={top} />
        <stop offset={1} stopColor={COL.ink} stopOpacity={a} />
      </linearGradient>
      <rect width={W} height={H} fill={`url(#sc${id})`} />
    </>
  )
}

/** Current scene clip helper for scenes. */
export function useClip(): Broll | null {
  return useClock().clip
}
