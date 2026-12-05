import type { Broll, Img, ReelData, ReelStyle } from './types'

export const MAX_PAGE_WORDS = 7

export type TimelineWord = {
  text: string
  box?: boolean
  chunk: number
  start: number
  end: number
}
export type Timeline = {
  fps: number
  durationInFrames: number
  scenes: { id: string; from: number; durationInFrames: number; words: TimelineWord[] }[]
  references?: { host: string; title: string }[]
  referencesFrom?: number
}

export type CraftInputs = {
  images: Record<string, Img>
  broll: Record<string, Broll>
  end: { name: string; subtitle: string }
  sourceLabel: string
}

type Keyed = { scene: string; chunk: number }

/** Word indexes grouped by narration chunk (consecutive words sharing scene and chunk). */
export function chunksOf(words: Keyed[]): number[][] {
  const groups: number[][] = []
  words.forEach((w, i) => {
    const prev = words[i - 1]
    if (prev && prev.scene === w.scene && prev.chunk === w.chunk) groups[groups.length - 1]!.push(i)
    else groups.push([i])
  })
  return groups
}

/** Caption pages: one per narration chunk, long chunks halved. */
export function pagesOf(words: Keyed[]): number[][] {
  return chunksOf(words).flatMap((g) => {
    if (g.length <= MAX_PAGE_WORDS) return [g]
    const half = Math.ceil(g.length / 2)
    return [g.slice(0, half), g.slice(half)]
  })
}

/** Reference title -> full URL, from "- [kind] <title> (<url>)" lines of the job's source note. */
export function referenceUrlsFromText(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of text.matchAll(/^- \[[^\]]+\] (.+) \((https?:\/\/[^\s)]+\/?)\)\s*$/gm))
    out.set(m[1]!.trim(), m[2]!)
  return out
}

const round3 = (n: number) => +n.toFixed(3)

/** data.json for the kit, from the voiced job's timeline. */
export function craftData(
  timeline: Timeline,
  inputs: CraftInputs,
  withBroll: boolean,
  urls: Map<string, string> = new Map(),
  style: Partial<ReelStyle> = {},
): ReelData {
  const fps = timeline.fps
  const flat = timeline.scenes.flatMap((s) =>
    s.words.map((w) => ({
      text: w.text,
      start: round3((s.from + w.start) / fps),
      end: round3((s.from + w.end) / fps),
      box: w.box === true,
      scene: s.id,
      chunk: w.chunk,
    })),
  )
  const endCardAt = (timeline.referencesFrom ?? timeline.durationInFrames) / fps
  return {
    title: inputs.end.name,
    duration: round3(timeline.durationInFrames / fps),
    endCardAt: round3(endCardAt),
    words: flat.map((w) => [w.text, w.start, w.end, w.box]),
    pages: pagesOf(flat),
    chunks: chunksOf(flat),
    style,
    audio: timeline.scenes.map((s) => ({ src: `audio/${s.id}.mp3`, at: round3(s.from / fps) })),
    segments: timeline.scenes.map((s, i) => [
      round3(s.from / fps),
      round3(
        (i === timeline.scenes.length - 1 ? endCardAt * fps : s.from + s.durationInFrames) / fps,
      ),
    ]),
    source: { label: inputs.sourceLabel, kind: 'news' },
    end: {
      ...inputs.end,
      sources: (timeline.references ?? []).map((r) => urls.get(r.title) ?? r.host),
    },
    images: inputs.images,
    broll: withBroll ? inputs.broll : {},
  }
}
