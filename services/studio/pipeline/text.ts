/** Narration without script markup: "@pose", "/", "*word*", "{shown|spoken}" -> shown. */
export function plainNarration(text: string): string {
  return text
    .replace(/@\w+\s*/g, '')
    .replace(/\{([^|}]*)\|[^}]*\}/g, '$1')
    .replace(/[*/]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

export function round(n: number, places = 3): number {
  const f = 10 ** places
  return Math.round(n * f) / f
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'invalid-url'
  }
}

/** One item per line, each line ended: a list that sits at the start of a line in a prompt row. */
export function lines(items: readonly string[]): string {
  return items.map((item) => `${item}\n`).join('')
}
