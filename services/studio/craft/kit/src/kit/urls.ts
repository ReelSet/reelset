const BREAK_AFTER = /[/\-_.?&=,]/

export type WidthOf = (s: string) => number

export const stripScheme = (url: string) => url.replace(/^https?:\/\/(www\.)?/, '')

/** One line, cut with an ellipsis when it does not fit. */
export function clipTo(s: string, widthOf: WidthOf, maxW: number): string {
  if (widthOf(s) <= maxW) return s
  let out = s
  while (out.length > 4 && widthOf(`${out}...`) > maxW) out = out.slice(0, -1)
  return `${out}...`
}

/** Wraps a URL to `maxW` without dropping any character, preferring breaks after / - _ . ? & =. */
export function wrapUrl(url: string, widthOf: WidthOf, maxW: number): string[] {
  const lines: string[] = []
  let rest = url
  while (rest.length > 0) {
    if (widthOf(rest) <= maxW) {
      lines.push(rest)
      break
    }
    let n = 1
    while (n < rest.length && widthOf(rest.slice(0, n + 1)) <= maxW) n++
    let cut = n
    for (let i = n; i > n * 0.55; i--) {
      if (BREAK_AFTER.test(rest[i - 1]!)) {
        cut = i
        break
      }
    }
    lines.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  return lines
}

/** End-card source lines: `truncate` clips each to one line without its scheme, `full` wraps the whole url. */
export function sourceBlocks(
  urls: string[],
  mode: 'full' | 'truncate',
  widthOf: WidthOf,
  maxW: number,
): string[][] {
  return urls.map((u) =>
    mode === 'truncate' ? [clipTo(stripScheme(u), widthOf, maxW)] : wrapUrl(u, widthOf, maxW),
  )
}
