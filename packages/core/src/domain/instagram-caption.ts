import { z } from 'zod'
import { INSTAGRAM_CAPTION_MAX_CHARS } from './instagram-post'

export const BRAND_HASHTAGS = ['#reelset', '#developers'] as const
export const TOPIC_HASHTAG_MAX = 5
export const MAX_CREDITED_CREATORS = 5

export type CaptionCredit =
  { kind: 'stock'; creator?: string | null; craft?: boolean } | { kind: 'demo'; repo?: string }

export type CaptionInput = {
  title: string
  hook: string | null
  tldr: string | null
  canonicalUrl: string
  topics: readonly string[]
  credits: readonly CaptionCredit[]
}

export function topicHashtags(topics: readonly string[], limit = TOPIC_HASHTAG_MAX): string[] {
  const tags = topics
    .map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))
    .filter((t) => t.length >= 2 && t.length <= 30)
    .map((t) => `#${t}`)
  return [...new Set(tags)].slice(0, limit)
}

function stockCreators(credits: readonly CaptionCredit[], craft: boolean): string[] {
  return [
    ...new Set(
      credits.flatMap((c) =>
        c.kind === 'stock' && Boolean(c.craft) === craft && c.creator ? [c.creator.trim()] : [],
      ),
    ),
  ].slice(0, MAX_CREDITED_CREATORS)
}

function creditLines(credits: readonly CaptionCredit[]): string[] {
  const creators = stockCreators(credits, false)
  const craftCreators = stockCreators(credits, true)
  const repos = [...new Set(credits.flatMap((c) => (c.kind === 'demo' && c.repo ? [c.repo] : [])))]
  const lines: string[] = []
  if (creators.length) lines.push(`Stock video by ${creators.join(', ')} on Pexels (pexels.com)`)
  for (const creator of craftCreators) lines.push(`Video: ${creator} / Pexels`)
  if (repos.length) lines.push(`Demo footage: github.com/${repos[0]}`)
  return lines
}

/** The default Instagram caption for a reel: hook, source, credits, hashtags. */
export function buildCaption(input: CaptionInput): string {
  const lead = (input.hook ?? input.tldr ?? input.title).trim()
  const source = `Source: ${input.canonicalUrl}`
  const credits = creditLines(input.credits).join('\n')
  const tags = [...topicHashtags(input.topics), ...BRAND_HASHTAGS].join(' ')
  const join = (blocks: string[]) => blocks.filter((b) => b.length > 0).join('\n\n')
  // When it is too long, credits go first and the source line is never dropped.
  for (const tail of [
    [source, credits, tags],
    [source, tags],
    [source, BRAND_HASHTAGS.join(' ')],
  ]) {
    const caption = join([lead, ...tail])
    if (caption.length <= INSTAGRAM_CAPTION_MAX_CHARS) return caption
  }
  const room = INSTAGRAM_CAPTION_MAX_CHARS - source.length - 2
  return join([lead.slice(0, Math.max(0, room)).trim(), source]).slice(
    0,
    INSTAGRAM_CAPTION_MAX_CHARS,
  )
}

const captionCreditsSchema = z.array(
  z.union([
    z.object({
      kind: z.literal('stock'),
      creator: z.string().nullish(),
      craft: z.boolean().optional(),
    }),
    z.object({ kind: z.literal('demo'), repo: z.string().optional() }),
  ]),
)

const CAPTION_CREDIT_KINDS: readonly string[] = ['stock', 'demo']

function hasUnknownKind(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false
  const { kind } = entry as { kind?: unknown }
  return typeof kind === 'string' && !CAPTION_CREDIT_KINDS.includes(kind)
}

/** Render credits from the `render.credits` JSON column; entries of other kinds (cited sources) are skipped, anything else malformed reads as none. */
export function parseCaptionCredits(raw: unknown): CaptionCredit[] {
  const known = Array.isArray(raw) ? raw.filter((entry) => !hasUnknownKind(entry)) : raw
  const list = captionCreditsSchema.safeParse(known)
  return list.success ? (list.data as CaptionCredit[]) : []
}
