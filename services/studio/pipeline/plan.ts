import { z } from 'zod'
import type { StageDeps } from './deps'
import { extractJson } from './json'
import { renderPrompt, renderPromptSet, type PromptSet } from './prompts'
import {
  DEFAULT_STORY_STYLE,
  untrusted,
  type NewsEvidence,
  type StoryStyle,
  type TeachingPlan,
} from './shared'
import { clip, lines, round } from './text'

export type PlanItem = { itemId?: string; title: string; canonicalUrl: string }

export const NEWS_MAX_CHARS = 60_000
const MAX_ATTEMPTS = 2
const MIN_DOC_CHARS = 4000
const COUNTERWEIGHT_MAX_CHARS = 400
const NUANCE_PHRASE = new RegExp(
  [
    String.raw`\b(?:no|not) (?:an? )?(?:immediate|imminent)\b`,
    String.raw`immediate,? (?:and )?widespread`,
    String.raw`\bno near-term\b`,
    String.raw`\bnot yet practical\b`,
    String.raw`\bno evidence\b`,
    String.raw`\bdoes not mean\b`,
    String.raw`\bno cause for\b`,
    String.raw`\bremains? secure\b`,
    String.raw`\bstill secure\b`,
    String.raw`\bno need to panic\b`,
    String.raw`\bposes? no\b`,
  ].join('|'),
  'i',
)
const THREAT_WORD = /threat|risk|danger|attack|break|broke|secure|vulnerab|panic|harm|concern/i

const word = (min: number, max: number) => z.string().trim().min(min).max(max)
const query = word(3, 200)

const StepSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9]{0,23}$/, 'id must be one lowercase word of letters and digits'),
  concept: word(2, 120),
  gloss: word(10, 400),
  visual: word(5, 300),
  needs: z
    .object({ newsFactHint: word(3, 300).optional(), conceptQuery: query.optional() })
    .refine((n) => Boolean(n.newsFactHint || n.conceptQuery), {
      message: 'needs a newsFactHint or a conceptQuery',
    }),
})

export const TeachingPlanSchema = z.object({
  bigQuestion: word(10, 300),
  reusedIdea: word(3, 300).optional(),
  comparison: word(10, 300).nullable().optional(),
  steps: z.array(StepSchema).min(5, 'need 5 to 7 steps').max(7, 'need 5 to 7 steps'),
  conceptQueries: z
    .array(query)
    .min(2, 'need 2 to 6 conceptQueries')
    .max(6, 'need 2 to 6 conceptQueries'),
  counterweight: word(10, 400).nullable(),
})


export function planSystemPrompt(
  prompts: PromptSet,
  style: StoryStyle = DEFAULT_STORY_STYLE,
): string {
  const kind = style === 'educational' ? 'educational' : 'news'
  return renderPromptSet(prompts, [
    `studio.plan.opening.${kind}`,
    `studio.plan.body.${kind}`,
    'studio.plan.tail',
  ])
}

export type NewsBlock = { label: string; url: string; text: string }

function collectBlocks(evidence: NewsEvidence): NewsBlock[] {
  const byId = new Map(evidence.chunks.map((c) => [c.id, c]))
  const ordered = evidence.promptChunkIds.flatMap((id) => byId.get(id) ?? [])
  const chunks = ordered.length > 0 ? ordered : evidence.chunks
  const seenText = new Set<string>()
  const groups = new Map<string, { label: string; url: string; parts: string[] }>()
  for (const chunk of chunks) {
    const text = chunk.text.trim()
    if (!text || seenText.has(text)) continue
    seenText.add(text)
    const key = chunk.sourceUrl ?? `mention:${chunk.mentionId}`
    const group = groups.get(key) ?? {
      label: chunk.label ?? chunk.source,
      url: chunk.sourceUrl ?? '',
      parts: [],
    }
    group.parts.push(text)
    groups.set(key, group)
  }
  return [...groups.values()].map((g) => ({
    label: g.label,
    url: g.url,
    text: g.parts.join('\n\n'),
  }))
}

/** All the news text, uncut: what the counterweight check reads. */
export function fullNewsText(evidence: NewsEvidence): string {
  return collectBlocks(evidence)
    .map((b) => b.text)
    .join('\n\n')
}

function sliceCodePoints(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

/**
 * The news pages of the evidence, grouped by page. Every page first gets an equal share of `max`
 * chars (at least MIN_DOC_CHARS while the budget lasts), then what is left goes to the pages that
 * were cut, in order, so one long page cannot crowd out the others.
 */
export function newsBlocks(evidence: NewsEvidence, max: number = NEWS_MAX_CHARS): NewsBlock[] {
  const full = collectBlocks(evidence)
  if (full.length === 0) return []
  const share = Math.max(Math.floor(max / full.length), MIN_DOC_CHARS)
  let left = max
  const taken = full.map((block) => {
    const text = sliceCodePoints(block.text, Math.min(share, left))
    left -= text.length
    return text
  })
  for (const [i, block] of full.entries()) {
    if (left <= 0) break
    const current = taken[i] ?? ''
    if (current.length >= block.text.length) continue
    const text = sliceCodePoints(block.text, current.length + left)
    left -= text.length - current.length
    taken[i] = text
  }
  return full.flatMap((block, i) => {
    const text = taken[i] ?? ''
    return text ? [{ ...block, text }] : []
  })
}

/** The first sentence of the news that plays a threat down, or null. */
export function findCounterweight(newsText: string): string | null {
  for (const raw of newsText.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.replace(/\s+/g, ' ').trim()
    if (NUANCE_PHRASE.test(sentence) && THREAT_WORD.test(sentence)) {
      return clip(sentence, COUNTERWEIGHT_MAX_CHARS)
    }
  }
  return null
}

export function buildUserPrompt(prompts: PromptSet, item: PlanItem, blocks: NewsBlock[]) {
  return renderPrompt(prompts, 'studio.plan.task', {
    storyTitle: untrusted('story title', item.canonicalUrl, item.title),
    newsBlocks: blocks.map((b) => `${untrusted(b.label, b.url, b.text)}\n\n`).join(''),
  })
}

export function retryPrompt(
  prompts: PromptSet,
  user: string,
  problems: string[],
  evidence: string[] = [],
): string {
  return renderPrompt(prompts, 'studio.plan.retry', {
    user,
    problems: lines(problems.map((p) => `- ${p}`)),
    evidence: evidence.length > 0 ? `\n${evidence.join('\n')}\n` : '',
  })
}

export function nuanceProblem(prompts: PromptSet): string {
  return renderPrompt(prompts, 'studio.plan.nuanceProblem')
}

function dropEmptyNeeds(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { steps?: unknown }).steps)) {
    return raw
  }
  const plan = raw as { steps: unknown[] }
  return {
    ...plan,
    steps: plan.steps.map((step) => {
      if (!step || typeof step !== 'object') return step
      const needs = (step as { needs?: unknown }).needs
      if (!needs || typeof needs !== 'object') return step
      const kept = Object.fromEntries(
        Object.entries(needs).filter(([, v]) => typeof v === 'string' && v.trim() !== ''),
      )
      return { ...step, needs: kept }
    }),
  }
}

type Parsed = { plan: TeachingPlan; problems: [] } | { plan: null; problems: string[] }

export function parsePlan(text: string, style: StoryStyle = DEFAULT_STORY_STYLE): Parsed {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (err) {
    const why = err instanceof Error ? err.message : 'unreadable'
    return { plan: null, problems: [`the answer is not valid JSON (${why})`] }
  }
  const parsed = TeachingPlanSchema.safeParse(dropEmptyNeeds(raw))
  if (!parsed.success) {
    return {
      plan: null,
      problems: parsed.error.issues.map((i) => {
        const path = i.path.join('.')
        return path ? `${path}: ${i.message}` : i.message
      }),
    }
  }
  const plan = parsed.data
  const problems: string[] = []
  const ids = plan.steps.map((s) => s.id)
  const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (dupIds.length > 0) problems.push(`steps: duplicate ids ${[...new Set(dupIds)].join(', ')}`)
  const norm = (q: string) => q.toLowerCase().replace(/\s+/g, ' ').trim()
  const queries = new Set(plan.conceptQueries.map(norm))
  if (queries.size !== plan.conceptQueries.length) {
    problems.push('conceptQueries: the queries must all be different')
  }
  const used = new Set<string>()
  for (const step of plan.steps) {
    const q = step.needs.conceptQuery
    if (!q) continue
    used.add(norm(q))
    if (!queries.has(norm(q))) {
      problems.push(`steps.${step.id}.needs.conceptQuery "${q}" is not in conceptQueries`)
    }
  }
  for (const q of plan.conceptQueries) {
    if (!used.has(norm(q))) problems.push(`conceptQueries: "${q}" is not used by any step`)
  }
  const withQuery = plan.steps.filter((s) => s.needs.conceptQuery).length
  const newsOnly = plan.steps.length - withQuery
  const minQueries = style === 'educational' ? 3 : 2
  const maxNewsOnly = style === 'educational' ? 2 : 4
  if (withQuery < minQueries) {
    problems.push(`steps: at least ${minQueries} steps need a conceptQuery (found ${withQuery})`)
  }
  if (newsOnly > maxNewsOnly) {
    problems.push(`steps: at most ${maxNewsOnly} steps may be news-only (found ${newsOnly})`)
  }
  const withNews = plan.steps.filter((s) => s.needs.newsFactHint).length
  if (style === 'educational') {
    if (withNews < 1) {
      problems.push('steps: at least 1 step needs a newsFactHint, the reason to care now')
    }
    if (!plan.steps[0]!.needs.conceptQuery) {
      problems.push('steps: the first step introduces the idea, so it needs a conceptQuery')
    }
  } else {
    if (!plan.steps[0]!.needs.newsFactHint) {
      problems.push('steps: the first step must report what happened, so it needs a newsFactHint')
    }
    if (withNews < 4) {
      problems.push(`steps: at least 4 steps need a newsFactHint (found ${withNews})`)
    }
  }
  return problems.length > 0 ? { plan: null, problems } : { plan: style === 'educational' ? { ...plan, style } : plan, problems: [] }
}

export type PlanOptions = {
  model?: string
  effort?: string
  style: StoryStyle
  /** Stop when the evidence has no news text, instead of warning and going on. */
  requireText: boolean
}

export type PlanRun = {
  plan: TeachingPlan
  attempts: number
  costUsd: number
  /** The problems of every rejected answer, in order. */
  rejections: string[][]
  counterweightFromNews: string | null
  pages: number
  newsChars: number
  sentChars: number
}

export async function runPlan(
  deps: StageDeps,
  input: { item: PlanItem; evidence: NewsEvidence },
  opts: PlanOptions,
): Promise<PlanRun> {
  const { item, evidence } = input
  const { prompts, llm } = deps
  const { model, effort, style } = opts
  const log = deps.log.child({ itemId: item.itemId, stage: 'studio.plan' })

  const fullText = fullNewsText(evidence)
  const fullChars = collectBlocks(evidence).reduce((sum, b) => sum + b.text.length, 0)
  const nuance = findCounterweight(fullText)
  const blocks = newsBlocks(evidence)
  const sentChars = blocks.reduce((sum, b) => sum + b.text.length, 0)
  log.info(
    {
      model,
      effort,
      strict: opts.requireText,
      pages: blocks.length,
      newsChars: fullChars,
      sentChars,
      nuanceInNews: nuance !== null,
    },
    'plan start',
  )
  if (sentChars < fullChars) {
    log.warn({ newsChars: fullChars, sentChars }, 'news cut to fit the plan prompt')
  }
  if (sentChars === 0) {
    if (opts.requireText) throw new Error('the evidence has no text to plan from')
    log.warn({}, 'evidence has no text, the canned plan does not need it')
  }

  const system = planSystemPrompt(prompts, style)
  const baseUser = buildUserPrompt(prompts, item, blocks)
  const rejections: string[][] = []
  let costUsd = 0
  let user = baseUser
  let accepted: TeachingPlan | null = null
  let nuanceMissing: TeachingPlan | null = null
  let counterweightFromNews: string | null = null
  let attempts = 0

  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !accepted; attempt++) {
    attempts = attempt
    deps.progress?.(Math.round(((attempt - 1) / MAX_ATTEMPTS) * 80), `model call ${attempt}`)
    const out = await llm({ system, user, label: 'studio.plan', model, effort })
    costUsd += out.costUsd
    const parsed = parsePlan(out.text, style)
    if (parsed.plan && !(parsed.plan.counterweight === null && nuance)) {
      accepted = parsed.plan
      break
    }
    const problems = parsed.plan ? [nuanceProblem(prompts)] : parsed.problems
    if (parsed.plan) nuanceMissing = parsed.plan
    rejections.push(problems)
    log.warn(
      { attempt, canned: out.canned === true, problems: problems.slice(0, 5).map((p) => clip(p, 160)) },
      'plan answer rejected',
    )
    if (out.canned) break
    user = retryPrompt(
      prompts,
      baseUser,
      problems,
      parsed.plan && nuance
        ? [untrusted('news sentence that plays the threat down', item.canonicalUrl, clip(nuance, 400))]
        : [],
    )
  }

  if (!accepted && nuanceMissing && nuance) {
    accepted = { ...nuanceMissing, counterweight: nuance }
    counterweightFromNews = nuance
    log.warn({ counterweightChars: nuance.length }, 'counterweight added from the news text')
  }

  if (!accepted) {
    const last = rejections[rejections.length - 1] ?? []
    throw new Error(
      `the teaching plan failed validation after ${attempts} attempt${attempts === 1 ? '' : 's'}: ${last.slice(0, 6).join('; ')}`,
    )
  }

  log.info(
    {
      attempts,
      steps: accepted.steps.length,
      conceptQueries: accepted.conceptQueries.length,
      counterweight: accepted.counterweight !== null,
      costUsd: round(costUsd, 5),
    },
    'plan accepted',
  )
  return {
    plan: accepted,
    attempts,
    costUsd,
    rejections,
    counterweightFromNews,
    pages: blocks.length,
    newsChars: fullChars,
    sentChars,
  }
}
