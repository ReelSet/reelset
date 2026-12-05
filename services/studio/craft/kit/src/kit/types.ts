export type Word = { text: string; start: number; end: number; box: boolean }
export type Img = {
  src: string
  w: number
  h: number
  kind: string
  focus?: [number, number]
  about?: string
}
export type Broll = { src: string; seconds: number; grade: string; about: string; credit?: string }

/** Look switches: prod = the Skia production chrome; studio captions = the qwen-v1 studio look. */
export type ReelStyle = {
  captions: 'prod' | 'studio'
  progress: boolean
  sources: 'full' | 'truncate'
}

export type ReelData = {
  title: string
  duration: number
  endCardAt: number
  words: [string, number, number, boolean?][]
  pages: number[][]
  audio: { src: string; at: number }[]
  segments: [number, number][]
  source: { label: string; kind: string }
  end: { name: string; subtitle: string; sources: string[] }
  images: Record<string, Img>
  broll: Record<string, Broll>
  /** Caption chunks as written in the script (unsplit), for the studio caption style. */
  chunks?: number[][]
  style?: Partial<ReelStyle>
}

export const DEFAULT_STYLE: ReelStyle = { captions: 'prod', progress: true, sources: 'full' }

export function resolveStyle(style?: Partial<ReelStyle>): ReelStyle {
  return {
    captions: style?.captions ?? DEFAULT_STYLE.captions,
    progress: style?.progress ?? DEFAULT_STYLE.progress,
    sources: style?.sources ?? DEFAULT_STYLE.sources,
  }
}

/** The look switches of a resolved craft profile's `kit` block. */
export function styleFromProfile(kit: ReelStyle & { version: number }): ReelStyle {
  return { captions: kit.captions, progress: kit.progress, sources: kit.sources }
}
