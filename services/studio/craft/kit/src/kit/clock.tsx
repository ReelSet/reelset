import { createContext, useContext, type FC } from 'react'
import { DATA, type Broll } from './data'
import type { Tone } from './tokens'

export type CraftScene = {
  id: string
  t0: number
  t1: number
  tone: Tone
  /** Karaoke captions over the scene (keep y 1400-1600 free when true). */
  cap: boolean
  /** 'up' makes the NEXT seam vertical: only on the scene before the conclusion. */
  exit?: 'up'
  Draw: FC
}

export type Clock = { t: number; lt: number; scene: CraftScene; clip: Broll | null }

export const ClockCtx = createContext<Clock | null>(null)

/** Absolute time `t`, scene-local time `lt`, the scene and its b-roll clip (null when the reel has none). */
export function useClock(): Clock {
  const c = useContext(ClockCtx)
  if (!c) throw new Error('useClock outside a scene')
  return c
}

export const clipFor = (id: string): Broll | null => DATA.broll[id] ?? null
