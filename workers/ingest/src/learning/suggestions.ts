import { z } from 'zod'

export const MAX_PATTERNS = 5
export const MAX_SUGGESTIONS = 2
export const MAX_LENGTH_CHANGE = 0.3

export const modelOutputSchema = z.object({
  patterns: z
    .array(
      z.object({
        claim: z.string().trim().min(1).max(600),
        reelIds: z.array(z.string().min(1)).max(20),
      }),
    )
    .max(MAX_PATTERNS),
  suggestions: z
    .array(
      z.object({
        promptName: z.string().min(1).max(80),
        newContent: z.string().min(1).max(200_000),
        why: z.string().trim().min(1).max(1200),
        patternRefs: z.array(z.number().int().min(0)).max(MAX_PATTERNS),
      }),
    )
    .max(MAX_SUGGESTIONS),
})

export type ModelOutput = z.infer<typeof modelOutputSchema>
export type ModelSuggestion = ModelOutput['suggestions'][number]

export type LivePrompt = { name: string; version: number; content: string }

export type SuggestionCheck =
  { ok: true } | { ok: false; reason: 'not_allowed' | 'placeholders' | 'length' | 'unchanged' }

const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g

const placeholders = (text: string) => new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))

/** Mechanical guards before a suggestion reaches the admin; the owner's review is the last one. */
export function checkSuggestion(
  s: Pick<ModelSuggestion, 'promptName' | 'newContent'>,
  live: LivePrompt | undefined,
  allowed: readonly string[],
): SuggestionCheck {
  if (!allowed.includes(s.promptName) || !live || live.name !== s.promptName) {
    return { ok: false, reason: 'not_allowed' }
  }
  if (s.newContent === live.content) return { ok: false, reason: 'unchanged' }
  // Same set both ways: a dropped one loses data, a new one has no value and breaks every job.
  const next = placeholders(s.newContent)
  const current = placeholders(live.content)
  if (next.size !== current.size || [...current].some((name) => !next.has(name))) {
    return { ok: false, reason: 'placeholders' }
  }
  const change = Math.abs(s.newContent.length - live.content.length) / live.content.length
  if (change > MAX_LENGTH_CHANGE) return { ok: false, reason: 'length' }
  return { ok: true }
}
