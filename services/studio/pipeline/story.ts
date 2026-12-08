import { z } from 'zod'
import { cleanQueries } from './background'
import type { LlmReply, LlmRequest, StageDeps } from './deps'
import { newsDocuments } from './facts'
import { hookSentences } from './hook'
import { extractJson } from './json'
import {
  KIND_PROMPT_NAMES,
  renderPrompt,
  renderPromptSet,
  type ItemKind,
  type PromptSet,
} from './prompts'
import { isSoftProblem, parseScript, spokenWords, studioScriptProblems } from './script'
import { POSES } from './script-rules'
import {
  untrusted,
  verifyQuote,
  type Fact,
  type FactLedger,
  type NewsEvidence,
  type StudioScript,
} from './shared'
import { speechProblems, speechSegments } from './speech'
import { clip, lines, plainNarration, round } from './text'

export type StoryMethod = 'simple' | 'complex'

/** About 45 to 75 seconds: shorter than the lesson reel, so the story has no room to sag. */
export const STORY_LIMITS = { minScenes: 5, maxScenes: 8, minWords: 130, maxWords: 220 }
const TARGET_WORDS = 175
const WORDS_PER_MINUTE = 174
const DOC_MAX_CHARS = 15_000
const SOURCES_MAX_CHARS = 70_000
const MAX_ATTEMPTS = 3
const MIN_FACTS = 3
const PREVIOUS_MAX_CHARS = 12_000
const MAX_TOKENS = /max_tokens/
const MAX_EXPLAIN_QUERIES = 4
const EXPLAIN_DOC_MAX_CHARS = 4_000
const EXPLAIN_MAX_CHARS = 16_000
// a period at a caption break that cuts a sentence: the voice stops where the sentence goes on
const BROKEN_SENTENCE =
  /\S*[.!?]["'\u2019\u201D]?\s+(?:after|and|but|or|so|then|because|which|while|with|to|of|for|as|if|that|when|where|who)\b/

/** `background` pages explain a term the story uses; they are never the news itself. */
export type StoryDoc = {
  n: number
  url: string
  title: string
  text: string
  background?: boolean
}

export type ExplainDoc = { url: string; title: string; text: string }

/** Researches plain explanations of the terms a viewer needs, by search query. */
export type ExplainFn = (queries: string[]) => Promise<ExplainDoc[]>

type Item = { title: string; canonicalUrl: string }

/**
 * Every scraped page as a numbered source, the item's own saved text first. The writer reads them
 * all at once, so the dump is capped per page and in total.
 */
export function storyDocuments(evidence: NewsEvidence, item: Item): StoryDoc[] {
  const story = evidence.chunks
    .filter((c) => c.id.endsWith(':story') && !c.sourceUrl)
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join('\n\n')
  const docs = [
    ...(story ? [{ url: item.canonicalUrl, title: item.title, text: story }] : []),
    ...newsDocuments(evidence),
  ]
  const out: StoryDoc[] = []
  let room = SOURCES_MAX_CHARS
  for (const doc of docs) {
    if (room <= 0) break
    const text = doc.text.slice(0, Math.min(DOC_MAX_CHARS, room))
    room -= text.length
    out.push({ n: out.length + 1, url: doc.url, title: doc.title, text })
  }
  return out
}

export function sourcesBlock(prompts: PromptSet, docs: StoryDoc[]): string {
  return docs
    .map((d) =>
      renderPrompt(prompts, 'studio.story.source', {
        n: d.n,
        title: d.background
          ? `${JSON.stringify(d.title)} [background explainer]`
          : JSON.stringify(d.title),
        url: d.url,
        text: untrusted(`source ${d.n}`, d.url, d.text),
      }),
    )
    .join('')
}

export function formatVars() {
  return {
    minScenes: STORY_LIMITS.minScenes,
    maxScenes: STORY_LIMITS.maxScenes,
    minWords: STORY_LIMITS.minWords,
    maxWords: STORY_LIMITS.maxWords,
    seconds: Math.round((TARGET_WORDS / WORDS_PER_MINUTE) * 60),
    poses: POSES.join(', '),
  }
}

const RawFactsSchema = z.object({
  facts: z
    .array(
      z.object({
        id: z.string().regex(/^[\w-]{1,20}$/),
        source: z.coerce.number().int(),
        quote: z.string().min(1).max(600),
      }),
    )
    .max(40),
})
export type RawFact = z.infer<typeof RawFactsSchema>['facts'][number]

export type Draft =
  | { script: StudioScript; facts: RawFact[]; problems: string[] }
  | { script: null; facts: RawFact[]; problems: string[] }

/** A draft is a studio script plus the quotes it cites: `facts: [{ id, source, quote }]`. */
export function parseDraft(value: unknown): Draft {
  const parsed = parseScript(JSON.stringify(value ?? null))
  if (!parsed.script) return { script: null, facts: [], problems: parsed.problems }
  const facts = RawFactsSchema.safeParse(value)
  if (!facts.success) {
    return {
      script: parsed.script,
      facts: [],
      problems: ['facts: the answer needs a top-level "facts" array of { id, source, quote }'],
    }
  }
  return { script: parsed.script, facts: facts.data.facts, problems: [] }
}

/**
 * The ledger is only the quotes found word for word in the sources the writer saw. A quote that
 * is not there is dropped, so a scene citing it fails the citation check and gets repaired.
 */
export function buildLedger(
  raw: RawFact[],
  docs: StoryDoc[],
): { ledger: FactLedger; dropped: Map<string, string> } {
  const facts: Fact[] = []
  const dropped = new Map<string, string>()
  for (const f of raw) {
    if (facts.some((kept) => kept.id === f.id)) {
      dropped.set(f.id, `fact ${f.id}: the id is used twice`)
      continue
    }
    const named = docs.find((d) => d.n === f.source)
    const hit = (named ? verifyQuote(f.quote, [named]) : null) ?? verifyQuote(f.quote, docs)
    if (!hit) {
      dropped.set(
        f.id,
        `fact ${f.id}: the quote is not word for word in source ${f.source}; copy at least 25 characters exactly as the source writes them`,
      )
      continue
    }
    const background = docs.find((d) => d.url === hit.url)?.background === true
    facts.push({
      id: f.id,
      kind: background ? 'concept' : 'news',
      claim: f.quote,
      quote: f.quote,
      sourceUrl: hit.url,
    })
  }
  const documents = [...new Map(docs.map((d) => [d.url, d])).values()].map((d) => ({
    url: d.url,
    title: d.title,
    kind: d.background ? ('concept' as const) : ('news' as const),
  }))
  return { ledger: { facts, documents }, dropped }
}

/** Mechanical checks only: scene shape, citations against the quotes, and what the voice can read. */
export function storyProblems(
  script: StudioScript,
  ledger: FactLedger,
  dropped: Map<string, string>,
): string[] {
  const problems = studioScriptProblems(script, ledger, STORY_LIMITS, null)
  const cited = new Set(script.scenes.flatMap((s) => s.facts))
  for (const [id, why] of dropped) if (cited.has(id)) problems.push(why)
  if (ledger.facts.length < MIN_FACTS) {
    problems.push(
      `facts: only ${ledger.facts.length} quotes were found word for word in the sources; give at least ${MIN_FACTS}`,
    )
  }
  for (const scene of script.scenes) {
    const broken = BROKEN_SENTENCE.exec(plainNarration(scene.text))
    if (broken) {
      problems.push(
        `scene ${scene.id}: a sentence goes on after a period ("${broken[0].trim()}"); a caption break is not a sentence end, so drop that period or start a full new sentence`,
      )
    }
  }
  problems.push(...speechProblems(speechSegments(script)))
  return problems
}

export type StoryRun = {
  method: StoryMethod
  script: StudioScript
  ledger: FactLedger
  hook: string
  attempts: number
  costUsd: number
  /** Short ids of soft problems the accepted script still has. */
  warnings: string[]
  /** What the complex steps chose, for the private trace only. */
  notes: Record<string, unknown>
}

type Llm = (req: LlmRequest) => Promise<LlmReply>

class Spend {
  usd = 0
  constructor(private readonly llm: Llm) {}
  async call(req: LlmRequest): Promise<string> {
    const out = await this.llm(req)
    this.usd += out.costUsd
    return out.text
  }
}

function readJson(text: string): unknown {
  try {
    return extractJson(text)
  } catch {
    return null
  }
}

function softIds(problems: string[]): string[] {
  const ids = problems.map((p) => (/spoken words; need/.test(p) ? 'story-length' : 'story-meta'))
  return [...new Set(ids)]
}

function openingLine(script: StudioScript): string {
  const first = plainNarration(script.scenes[0]?.text ?? '')
  return hookSentences(first)[0] ?? first
}

/**
 * Takes a first answer (or asks for one), checks it, and asks for a repair with the problems listed
 * until it passes or the attempts run out. Soft problems alone pass on the last attempt.
 */
async function settle(
  deps: StageDeps,
  spend: Spend,
  opts: { system: string; task: string; label: string; docs: StoryDoc[]; first?: string },
): Promise<{ script: StudioScript; ledger: FactLedger; attempts: number; warnings: string[] }> {
  const log = deps.log.child({ stage: 'studio.story', label: opts.label })
  let text = opts.first
  let user = opts.task
  let last: string[] = []
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (text === undefined) {
      const label = attempt === 1 ? opts.label : 'studio.story.repair'
      try {
        text = await spend.call({ system: opts.system, user, label })
      } catch (err) {
        if (!(err instanceof Error) || !MAX_TOKENS.test(err.message)) throw err
        log.warn({ attempt }, 'story answer hit max_tokens')
        last = [
          'the answer stopped at the output limit before the JSON was complete; answer shorter',
        ]
        user = repairPrompt(deps.prompts, opts.task, '', last)
        continue
      }
    }
    const draft = parseDraft(readJson(text))
    let problems = draft.problems
    let accepted: { script: StudioScript; ledger: FactLedger } | null = null
    if (draft.script) {
      const { ledger, dropped } = buildLedger(draft.facts, opts.docs)
      problems = [...problems, ...storyProblems(draft.script, ledger, dropped)]
      const blocking = problems.filter((p) => !isSoftProblem(p))
      if (blocking.length === 0 && (problems.length === 0 || attempt === MAX_ATTEMPTS)) {
        accepted = { script: draft.script, ledger }
      } else if (blocking.length === 0 && attempt < MAX_ATTEMPTS) {
        log.info(
          { attempt, soft: problems.length },
          'story has only soft problems, asking once more',
        )
      }
    }
    if (accepted) {
      log.info(
        {
          attempt,
          scenes: accepted.script.scenes.length,
          words: spokenWords(accepted.script),
          facts: accepted.ledger.facts.length,
          soft: problems.length,
        },
        'story accepted',
      )
      return { ...accepted, attempts: attempt, warnings: softIds(problems) }
    }
    last = problems
    log.warn(
      { attempt, problems: problems.length, first: problems.slice(0, 3).map((p) => clip(p, 160)) },
      'story answer rejected',
    )
    user = repairPrompt(deps.prompts, opts.task, text, problems)
    text = undefined
  }
  throw new Error(
    `the story failed its checks after ${MAX_ATTEMPTS} attempts (${last.length} problems): ${last.slice(0, 12).join('; ')}`,
  )
}

function repairPrompt(prompts: PromptSet, task: string, previous: string, problems: string[]) {
  return renderPrompt(prompts, 'studio.story.repair', {
    task,
    previous:
      previous.length > PREVIOUS_MAX_CHARS ? `${previous.slice(0, PREVIOUS_MAX_CHARS)}…` : previous,
    problems: lines(problems.map((p) => `- ${p}`)),
  })
}

/** One call over every scraped source: find the story and tell it. No plan, no critic. */
/**
 * The writer's system rows: the method's base row, then the item kind's guidance block when that
 * row exists, then the format. A missing block is not an error: the kind blocks are optional rows.
 */
export function writeSystemNames(deps: StageDeps, base: string, kind?: ItemKind): string[] {
  if (!kind) return [base, 'studio.story.format']
  const block = KIND_PROMPT_NAMES[kind]
  if (Object.hasOwn(deps.prompts, block)) return [base, block, 'studio.story.format']
  deps.log.info({ kind }, 'kind_block_missing')
  return [base, 'studio.story.format']
}

export async function runSimple(
  deps: StageDeps,
  input: { title: string; docs: StoryDoc[]; kind?: ItemKind },
): Promise<StoryRun> {
  const { prompts } = deps
  const spend = new Spend(deps.llm)
  deps.log.info({ docs: input.docs.length, method: 'simple' }, 'story start')
  const system = renderPromptSet(
    prompts,
    writeSystemNames(deps, 'studio.simple.system', input.kind),
    formatVars(),
  )
  const task = renderPrompt(prompts, 'studio.simple.task', {
    title: JSON.stringify(input.title),
    sources: sourcesBlock(prompts, input.docs),
  })
  const done = await settle(deps, spend, { system, task, label: 'studio.simple', docs: input.docs })
  return {
    method: 'simple',
    ...done,
    hook: openingLine(done.script),
    costUsd: round(spend.usd, 5),
    notes: {},
  }
}

/** A step whose answer only steers the next one: an unreadable answer is skipped, not fatal. */
async function steer(
  deps: StageDeps,
  spend: Spend,
  req: LlmRequest,
): Promise<Record<string, unknown> | null> {
  try {
    const value = readJson(await spend.call(req))
    if (value && typeof value === 'object') return value as Record<string, unknown>
    deps.log.warn({ label: req.label }, 'story step answer is not JSON, skipped')
  } catch (err) {
    if (!(err instanceof Error) || !MAX_TOKENS.test(err.message)) throw err
    deps.log.warn({ label: req.label }, 'story step hit max_tokens, skipped')
  }
  return null
}

function winningAngle(mined: Record<string, unknown> | null): unknown {
  const angles = Array.isArray(mined?.angles) ? (mined.angles as Record<string, unknown>[]) : []
  return angles.find((a) => a?.name === mined?.winner) ?? angles[0] ?? null
}

/** The search queries the angle step asked for, to explain the terms a newcomer would not know. */
export function explainQueries(mined: Record<string, unknown> | null): string[] {
  try {
    return cleanQueries(mined?.explain).slice(0, MAX_EXPLAIN_QUERIES)
  } catch {
    return []
  }
}

/** Explainer pages numbered after the news sources, each and all of them capped. */
export function withBackground(docs: StoryDoc[], extra: ExplainDoc[]): StoryDoc[] {
  const out = [...docs]
  const seen = new Set(docs.map((d) => d.url))
  let room = EXPLAIN_MAX_CHARS
  for (const doc of extra) {
    if (room <= 0) break
    if (seen.has(doc.url) || !doc.text.trim()) continue
    seen.add(doc.url)
    const text = doc.text.slice(0, Math.min(EXPLAIN_DOC_MAX_CHARS, room))
    room -= text.length
    out.push({ n: out.length + 1, url: doc.url, title: doc.title, text, background: true })
  }
  return out
}

/** An explain step that fails or finds nothing leaves the news sources as they were. */
async function explained(
  deps: StageDeps,
  docs: StoryDoc[],
  queries: string[],
  explain: ExplainFn | undefined,
): Promise<StoryDoc[]> {
  const log = deps.log.child({ step: 'studio.complex.explain' })
  if (!explain || queries.length === 0) {
    log.info({ queries: queries.length, wired: explain !== undefined }, 'explain skipped')
    return docs
  }
  try {
    const extra = await explain(queries)
    const out = withBackground(docs, extra)
    log.info(
      { queries: queries.length, found: extra.length, added: out.length - docs.length },
      'explain done',
    )
    return out
  } catch (err) {
    log.warn(
      { queries: queries.length, err: err instanceof Error ? err.message : String(err) },
      'explain failed, writing from the news only',
    )
    return docs
  }
}

/** A rewrite replaces the draft only when it still parses as a full draft. */
function rewritten(current: string, answer: Record<string, unknown> | null): string {
  const script = answer?.script
  return script && parseDraft(script).script ? JSON.stringify(script) : current
}

/**
 * Pick the strongest angle, run a hook tournament, write to a beat sheet, then a retention pass
 * and a fact-check pass rewrite the draft. The same mechanical checks as the simple method close it.
 */
export async function runComplex(
  deps: StageDeps,
  input: { title: string; docs: StoryDoc[]; explain?: ExplainFn; kind?: ItemKind },
): Promise<StoryRun> {
  const { prompts } = deps
  const log = deps.log.child({ method: 'complex' })
  const spend = new Spend(deps.llm)
  log.info({ docs: input.docs.length }, 'story start')
  const vars = formatVars()

  const mined = await steer(deps, spend, {
    system: renderPrompt(prompts, 'studio.complex.angles.system'),
    user: renderPrompt(prompts, 'studio.complex.angles.task', {
      title: JSON.stringify(input.title),
      sources: sourcesBlock(prompts, input.docs),
    }),
    label: 'studio.complex.angles',
  })
  const queries = explainQueries(mined)
  const docs = await explained(deps, input.docs, queries, input.explain)
  const sources = sourcesBlock(prompts, docs)
  const angle = winningAngle(mined)
  const angleText = angle ? JSON.stringify(angle, null, 2) : 'none'
  log.info(
    { angles: Array.isArray(mined?.angles) ? mined.angles.length : 0, picked: angle !== null },
    'angle picked',
  )

  const hooks = await steer(deps, spend, {
    system: renderPrompt(prompts, 'studio.complex.hooks.system'),
    user: renderPrompt(prompts, 'studio.complex.hooks.task', { angle: angleText, sources }),
    label: 'studio.complex.hooks',
  })
  const hook = typeof hooks?.pick === 'string' ? hooks.pick : ''
  log.info({ hook: hook !== '' }, 'hook picked')

  const writeSystem = renderPromptSet(
    prompts,
    writeSystemNames(deps, 'studio.complex.write.system', input.kind),
    vars,
  )
  const writeTask = renderPrompt(prompts, 'studio.complex.write.task', {
    hook: hook ? JSON.stringify(hook) : 'none',
    angle: angleText,
    sources,
  })
  let draft: string | undefined
  try {
    draft = await spend.call({
      system: writeSystem,
      user: writeTask,
      label: 'studio.complex.write',
    })
  } catch (err) {
    if (!(err instanceof Error) || !MAX_TOKENS.test(err.message)) throw err
    log.warn('complex draft hit max_tokens, the repair loop writes it again')
  }

  const notes: Record<string, unknown> = {
    angle,
    hooks,
    explain: { queries, added: docs.length - input.docs.length },
  }
  const draftJson = draft === undefined ? null : readJson(draft)
  if (draft !== undefined && draftJson && parseDraft(draftJson).script) {
    let current = JSON.stringify(draftJson)
    const retention = await steer(deps, spend, {
      system: renderPromptSet(
        prompts,
        ['studio.complex.retention.system', 'studio.story.format'],
        vars,
      ),
      user: renderPrompt(prompts, 'studio.complex.retention.task', { script: current, sources }),
      label: 'studio.complex.retention',
    })
    current = rewritten(current, retention)
    const checked = await steer(deps, spend, {
      system: renderPromptSet(
        prompts,
        ['studio.complex.factcheck.system', 'studio.story.format'],
        vars,
      ),
      user: renderPrompt(prompts, 'studio.complex.factcheck.task', { script: current, sources }),
      label: 'studio.complex.factcheck',
    })
    current = rewritten(current, checked)
    notes.retention = retention?.scores ?? null
    notes.factcheck = checked?.checks ?? null
    draft = current
  } else {
    log.warn('complex draft did not parse, skipping the retention and fact-check passes')
  }

  const done = await settle(deps, spend, {
    system: writeSystem,
    task: writeTask,
    label: 'studio.complex.write',
    docs,
    first: draft,
  })
  return {
    method: 'complex',
    ...done,
    hook: openingLine(done.script),
    costUsd: round(spend.usd, 5),
    notes,
  }
}

export function runStory(
  deps: StageDeps,
  input: {
    method: StoryMethod
    title: string
    docs: StoryDoc[]
    explain?: ExplainFn
    kind?: ItemKind
  },
): Promise<StoryRun> {
  return input.method === 'complex' ? runComplex(deps, input) : runSimple(deps, input)
}
