export const REELS_PREFIX = 'reels/'

export function videoKeyFor(itemId: string, renderKey: string): string {
  return `${REELS_PREFIX}${itemId}/${renderKey}.mp4`
}

export function posterKeyFor(itemId: string, renderKey: string): string {
  return `${REELS_PREFIX}${itemId}/${renderKey}.jpg`
}

export function thumbKeyFor(itemId: string, renderKey: string): string {
  return `${REELS_PREFIX}${itemId}/${renderKey}.thumb.webp`
}

export const TRACES_PREFIX = 'traces/'

/** The run trace of one render, in the private traces bucket (never the public media one). */
export function traceKeyFor(itemId: string, renderKey: string): string {
  return `${TRACES_PREFIX}${itemId}/${renderKey}.json`
}

const VIDEO_KEY_PATTERN = new RegExp(`^${REELS_PREFIX}([^/]+)/([^/]+)\\.mp4$`)

// Poster of the same render as a videoKeyFor key; null for any key not built by videoKeyFor.
export function posterKeyForVideoKey(videoKey: string): string | null {
  const [, itemId, renderKey] = VIDEO_KEY_PATTERN.exec(videoKey) ?? []
  return itemId && renderKey ? posterKeyFor(itemId, renderKey) : null
}

export function containerJobId(renderKey: string): string {
  return `r${renderKey.slice(0, 40)}`
}

/** A later craft attempt gets its own box job, so a leftover job of an earlier one cannot answer for it. */
export function craftJobId(renderKey: string, attempt: number): string {
  const base = containerJobId(renderKey)
  return attempt > 1 ? `${base}-a${attempt}` : base
}
