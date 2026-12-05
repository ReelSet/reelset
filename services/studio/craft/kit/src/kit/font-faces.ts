export type FontFaceSpec = { family: string; file: string; weight?: string }

/** Every face the kit uses, from `public/fonts` (never fetched from a font service). */
export const FONT_FACES: FontFaceSpec[] = [
  { family: 'BrikX', file: 'bricolage-grotesque-latin-800-normal.woff2' },
  { family: 'BrikB', file: 'bricolage-grotesque-latin-700-normal.woff2' },
  { family: 'MonoM', file: 'jetbrains-mono-latin-500-normal.woff2' },
  { family: 'MonoB', file: 'jetbrains-mono-latin-700-normal.woff2' },
  { family: 'SerifI', file: 'instrument-serif-latin-400-italic.woff2' },
  { family: 'Geist', file: 'geist.woff2' },
  { family: 'Inter', file: 'inter-400-normal.woff2', weight: '400' },
  { family: 'Inter', file: 'inter-700-normal.woff2', weight: '700' },
]

/** Licence file (in `public/fonts/licenses`) for each font file prefix. */
export const FONT_LICENSES: { prefix: string; file: string }[] = [
  { prefix: 'bricolage-grotesque', file: 'bricolage-grotesque.OFL.txt' },
  { prefix: 'geist', file: 'geist.OFL.txt' },
  { prefix: 'instrument-serif', file: 'instrument-serif.OFL.txt' },
  { prefix: 'inter', file: 'inter.OFL.txt' },
  { prefix: 'jetbrains-mono', file: 'jetbrains-mono.OFL.txt' },
]
