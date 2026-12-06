import { z } from 'zod'
import type { StageDeps } from './deps'
import { extractJson } from './json'
import { renderPrompt, type PromptSet } from './prompts'
import {
  DEFAULT_STORY_STYLE,
  HYPE_WORDS,
  checkCitations,
  claimTokens,
  hypeWordsInText,
  storyStyleOf,
  type FactLedger,
  type StoryStyle,
  type StudioScript,
  type TeachingPlan,
} from './shared'
import { clip, lines, plainNarration, round } from './text'

export const HOOK_STYLES = ['bold-claim', 'contradiction', 'auto'] as const
export type HookStyle = (typeof HOOK_STYLES)[number]

export const HOOK_STRATEGIES = [
  'bold-claim',
  'contradiction',
  'time-bomb',
  'withheld-detail',
  'scene-in-motion',
] as const

export type HookCandidate = {
  n: number
  strategy: string
  text: string
  uses: string[]
  problems: string[]
  /** The model's own scores, 0 to 3: does it flip the obvious, could a non-technical person repeat it. */
  reframe?: number
  plain?: number
}

export type HookChoice = {
  chosen: { text: string; strategy: string; uses: string[] }
  candidates: HookCandidate[]
  style: string
  /** The hand-written sample from an offline run. */
  canned?: boolean
}

export const HOOK_LIMITS = {
  minWords: 18,
  maxWords: 38,
  firstSentenceMaxWords: 18,
  maxSentences: 3,
}

const MAX_ATTEMPTS = 2
const WORDY = /[\p{L}\p{N}]/u
const SENTENCE_SPLIT = /(?<=[.!?]["'’”)]*)\s+/
const BANNED_START = /^(?:picture|imagine|think of|let['’]s|here['’]s the|today we['’]ll)\b/i
const BANNED_ANYWHERE = [
  /\bimagine\b/i,
  /\bhere['’]s the (?:thing|news|deal)\b/i,
  /\bit['’]s not\b[^.!?]*,\s*it['’]s\b/i,
]
const NARRATOR =
  /\bI(?:['’](?:ve|d))?\s+(?:always\s+|once\s+|never\s+|honestly\s+|really\s+)?(?:thought|used to|believed|assumed|figured|remember(?:ed)?|grew up)\b|\bwhen I was\b/
const DASH = /[—–]|\s-\s/
const MARKUP = /[*/@{}|]/
const ACRONYM = /^\p{Lu}{2,}(?:-\p{Lu}+)*$/u

/** All-caps names a general viewer knows; any other all-caps word of 3+ letters is jargon. */
export const HOOK_ACRONYMS = [
  'NSA',
  'NIST',
  'FBI',
  'CIA',
  'CISA',
  'AI',
  'USA',
  'NASA',
  'GPS',
  'DNA',
  'NATO',
  'UN',
  'EU',
  'UK',
]

const REASSURANCE = [
  /\bno immediate\b/i,
  /\bnot an immediate\b/i,
  /\bdo(?:es)? not pose\b/i,
  /\bdo(?:es)?n['\u2019]t pose\b/i,
  /\bno cause for\b/i,
  /\bnothing to worry\b/i,
  /\bnot a threat\b/i,
]
const ECHO_WORDS = 5

function isJargon(token: string): boolean {
  return (
    ACRONYM.test(token) && token.replace(/-/g, '').length >= 3 && !HOOK_ACRONYMS.includes(token)
  )
}

function plainWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

/** The first run of ECHO_WORDS words the hook shares with a counterweight text, or null. */
function counterweightEcho(text: string, counterweights: string[]): string | null {
  const hay = ` ${plainWords(text).join(' ')} `
  for (const cw of counterweights) {
    const w = plainWords(cw)
    const size = Math.min(ECHO_WORDS, w.length)
    if (size < 3) continue
    for (let i = 0; i + size <= w.length; i++) {
      const gram = w.slice(i, i + size).join(' ')
      if (hay.includes(` ${gram} `)) return gram
    }
  }
  return null
}

const words = (text: string) => text.split(/\s+/).filter((w) => WORDY.test(w))

export function hookSentences(text: string): string[] {
  return text
    .trim()
    .split(SENTENCE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => WORDY.test(s))
}

/** Every mechanical problem of one hook candidate against the ledger; [] means it may be used. */
export function hookCandidateProblems(
  candidate: { text: string; uses: string[] },
  ledger: FactLedger,
  counterweight?: string | null,
): string[] {
  const text = candidate.text.replace(/\s+/g, ' ').trim()
  if (!text) return ['the hook text is empty']
  const problems: string[] = []
  if (MARKUP.test(text)) problems.push('plain spoken text only: no markup characters (* / @ { } |)')
  const script: StudioScript = {
    title: '',
    chapters: [],
    caption: '',
    scenes: [{ id: 'hook', theme: 'dark', chapter: -1, text, facts: candidate.uses }],
  }
  problems.push(...checkCitations(script, ledger).map((p) => p.replace(/^scene hook: /, '')))
  const sentences = hookSentences(text)
  const banned = [
    ...sentences.flatMap((s) => BANNED_START.exec(s)?.[0] ?? []),
    ...BANNED_ANYWHERE.flatMap((re) => re.exec(text)?.[0] ?? []),
  ]
  for (const phrase of [...new Set(banned.map((b) => b.toLowerCase()))]) {
    problems.push(`banned phrase "${phrase}"`)
  }
  for (const word of hypeWordsInText(text)) problems.push(`hype word "${word}"`)
  for (const token of new Set(text.split(/\s+/).map(nameCore))) {
    if (isJargon(token)) problems.push(`jargon: ${token} (say it in plain words)`)
  }
  for (const re of REASSURANCE) {
    const hit = re.exec(text)?.[0]
    if (hit) {
      problems.push(
        `reassurance "${hit.toLowerCase()}": the counterweight belongs in the turn scene; the hook opens the tension`,
      )
    }
  }
  const counterweights = [
    ...ledger.facts.filter((f) => f.counterweight === true).flatMap((f) => [f.claim, f.quote]),
    ...(counterweight ? [counterweight] : []),
  ]
  const echo = counterweightEcho(text, counterweights)
  if (echo) {
    problems.push(
      `repeats the counterweight ("${echo}"): it belongs in the turn scene; the hook opens the tension`,
    )
  }
  if (DASH.test(text)) problems.push('uses a dash; write two sentences instead')
  if (text.includes(';')) problems.push('uses a semicolon; write two sentences instead')
  const count = words(text).length
  if (count < HOOK_LIMITS.minWords || count > HOOK_LIMITS.maxWords) {
    problems.push(`${count} words; need ${HOOK_LIMITS.minWords} to ${HOOK_LIMITS.maxWords}`)
  }
  const first = words(sentences[0] ?? '').length
  if (first > HOOK_LIMITS.firstSentenceMaxWords) {
    problems.push(
      `the first sentence has ${first} words; keep it to ${HOOK_LIMITS.firstSentenceMaxWords} or fewer`,
    )
  }
  if (sentences.length > HOOK_LIMITS.maxSentences) {
    problems.push(`${sentences.length} sentences; use 2 or 3`)
  }
  if (NARRATOR.test(text)) {
    problems.push(
      'a first-person narrator claim ("I thought", "I used to"); the narrator has no backstory',
    )
  }
  return problems
}

function mixCounts(style: HookStyle, n: number): [string, number][] {
  if (style === 'auto') {
    const base = Math.floor(n / HOOK_STRATEGIES.length)
    const extra = n % HOOK_STRATEGIES.length
    return HOOK_STRATEGIES.map((s, i) => [s, base + (i < extra ? 1 : 0)])
  }
  const other = style === 'bold-claim' ? 'contradiction' : 'bold-claim'
  const primary = Math.ceil(n / 2)
  const secondary = Math.max(1, Math.floor(n / 4))
  return [
    [style, primary],
    [other, secondary],
    ['rest', Math.max(0, n - primary - secondary)],
  ]
}

function mixLine(prompts: PromptSet, style: HookStyle, n: number): string {
  const parts = mixCounts(style, n)
    .filter(([, count]) => count > 0)
    .map(([s, count]) =>
      s === 'rest' ? renderPrompt(prompts, 'studio.hook.mix.rest', { count }) : `${count} ${s}`,
    )
  const last = parts.pop()
  return parts.length > 0 ? `${parts.join(', ')} and ${last}` : (last ?? '')
}

function rankLine(prompts: PromptSet, style: HookStyle): string {
  if (style === 'bold-claim') return renderPrompt(prompts, 'studio.hook.rank.boldClaim')
  if (style === 'contradiction') return renderPrompt(prompts, 'studio.hook.rank.contradiction')
  return renderPrompt(prompts, 'studio.hook.rank.auto')
}

export function hookSystemPrompt(
  prompts: PromptSet,
  style: HookStyle,
  n: number,
  story: StoryStyle = DEFAULT_STORY_STYLE,
): string {
  const addendum =
    story === 'educational'
      ? `${renderPrompt(prompts, 'studio.hook.addendum.educational')}\n\n`
      : ''
  return renderPrompt(prompts, 'studio.hook.system', {
    n,
    style,
    mix: mixLine(prompts, style, n),
    rank: rankLine(prompts, style),
    acronyms: HOOK_ACRONYMS.join(', '),
    hypeWords: HYPE_WORDS.join(', '),
    addendum,
    strategies: HOOK_STRATEGIES.map((s) => `"${s}"`).join(' | '),
  })
}

const q = (text: string) => JSON.stringify(text)

const MAX_NAMES = 40
const POSSESSIVE = /['\u2019]s$/i
const ALL_CAPS_NAME = /^\p{Lu}{2,}(?:-\p{Lu}+)*$/u

function nameCore(raw: string): string {
  return raw.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '')
}

/**
 * Names and acronyms exactly as the ledger spells them (runs of capitalised words in claims and
 * quotes, ordinary sentence openers dropped): the spellings the citation checker will accept.
 */
export function ledgerNames(ledger: FactLedger): string[] {
  const texts = ledger.facts.flatMap((f) => [f.claim, f.quote])
  const midCaps = new Set<string>()
  for (const text of texts) {
    let start = true
    for (const raw of text.split(/\s+/)) {
      const core = nameCore(raw).replace(POSSESSIVE, '')
      if (!start && /^\p{Lu}/u.test(core)) midCaps.add(core)
      start = /[.!?]["')\]\u2019\u201D]*$/.test(raw)
    }
  }
  const out: string[] = []
  for (const text of texts) {
    let run: string[] = []
    let runAtStart = false
    let start = true
    const flush = () => {
      const first = run[0]
      if (first && runAtStart && !ALL_CAPS_NAME.test(first) && !midCaps.has(first)) {
        const possessive = run.length === 1 && POSSESSIVE.test(first)
        if (!possessive) run.shift()
      }
      while (run[0] && claimTokens(run[0].replace(POSSESSIVE, '')).length === 0) run.shift()
      const name = run.map((w) => w.replace(POSSESSIVE, '')).join(' ')
      if (name && !out.includes(name) && !name.split(' ').some(isJargon)) out.push(name)
      run = []
    }
    for (const raw of text.split(/\s+/)) {
      const core = nameCore(raw)
      const capital = /^\p{Lu}/u.test(core) && !/\d/.test(core)
      if (/^[^\p{L}\p{N}]/u.test(raw) || !capital) flush()
      if (capital) {
        if (run.length === 0) runAtStart = start
        run.push(core)
      }
      if (/[^\p{L}\p{N}'\u2019]$/u.test(raw)) flush()
      start = /[.!?]["')\]\u2019\u201D]*$/.test(raw)
    }
    flush()
  }
  return out.slice(0, MAX_NAMES)
}

function namesLine(prompts: PromptSet, ledger: FactLedger): string {
  const names = ledgerNames(ledger)
  if (names.length === 0) return ''
  return renderPrompt(prompts, 'studio.hook.names', { names: names.map(q).join(', ') })
}

/** What ingest already wrote about the item: its spoken hook and its summary. */
export type HookAngle = { hook?: string; summary?: string }

function angleLine(prompts: PromptSet, angle: HookAngle | undefined): string {
  if (!angle?.hook && !angle?.summary) return ''
  return renderPrompt(prompts, 'studio.hook.angle', {
    hook: angle.hook ? q(angle.hook) : 'none',
    summary: angle.summary ? q(angle.summary) : 'none',
  })
}

export function buildHookUser(
  prompts: PromptSet,
  plan: TeachingPlan,
  ledger: FactLedger,
  n = 8,
  angle?: HookAngle,
): string {
  const task = renderPrompt(prompts, 'studio.hook.task', {
    n,
    bigQuestion: q(plan.bigQuestion),
    counterweight: plan.counterweight ? q(plan.counterweight) : 'none in the news',
    names: namesLine(prompts, ledger),
    ledgerClaims: lines(
      ledger.facts.map(
        (f) =>
          `- ${q(f.id)} (${f.kind}${f.counterweight ? ', carries the counterweight' : ''}): ${q(f.claim)}`,
      ),
    ),
  })
  return task + angleLine(prompts, angle)
}

const AnswerSchema = z.object({
  candidates: z
    .array(
      z.object({
        strategy: z.string().default(''),
        text: z.string().optional(),
        hook: z.string().optional(),
        uses: z.array(z.string()).default([]),
        reframe: z.unknown().optional(),
        plain: z.unknown().optional(),
      }),
    )
    .min(1, 'need at least one candidate'),
})

type Parsed =
  | { candidates: Omit<HookCandidate, 'problems'>[]; problem: '' }
  | { candidates: null; problem: string }

function score(key: 'reframe' | 'plain', value: unknown): Partial<Record<typeof key, number>> {
  const n = typeof value === 'number' ? value : Number(value)
  if (value === undefined || value === null || !Number.isFinite(n)) return {}
  return { [key]: Math.min(3, Math.max(0, Math.round(n))) }
}

export function parseHookAnswer(text: string): Parsed {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (err) {
    return {
      candidates: null,
      problem: `the answer is not valid JSON (${err instanceof Error ? err.message : 'unreadable'})`,
    }
  }
  const parsed = AnswerSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      candidates: null,
      problem: `the answer could not be read: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    }
  }
  return {
    candidates: parsed.data.candidates.map((c, i) => ({
      n: i + 1,
      strategy: c.strategy,
      text: (c.text ?? c.hook ?? '').replace(/\s+/g, ' ').trim(),
      uses: c.uses,
      ...score('reframe', c.reframe),
      ...score('plain', c.plain),
    })),
    problem: '',
  }
}

function runnerUp(style: HookStyle): string {
  return style === 'bold-claim' ? 'contradiction' : 'bold-claim'
}

export function retryPrompt(
  prompts: PromptSet,
  user: string,
  rejected: string[],
  n: number,
  style: HookStyle,
): string {
  const bullets = lines(rejected.map((r) => `- ${r}`))
  if (style === 'auto') {
    return renderPrompt(prompts, 'studio.hook.retry.auto', { user, rejected: bullets, n })
  }
  return renderPrompt(prompts, 'studio.hook.retry.styled', {
    user,
    rejected: bullets,
    n,
    style,
    runnerUp: runnerUp(style),
  })
}

export function describeRejections(candidates: HookCandidate[]): string[] {
  return candidates
    .filter((c) => c.problems.length > 0)
    .map((c) => `#${c.n} (${c.strategy}) ${q(c.text)}: ${c.problems.join('; ')}`)
}

/** 0 for the chosen style, 1 for its runner-up, 2 for the rest; every strategy is 0 for auto. */
export function strategyTier(style: HookStyle, strategy: string): number {
  if (style === 'auto' || strategy === style) return 0
  return strategy === runnerUp(style) ? 1 : 2
}

/** Candidates in selection order: by strategy tier for the style, then in the model's order. */
const points = (c: HookCandidate) => (c.reframe ?? 0) + (c.plain ?? 0)

/** Selection order: strategy tier for the style, then reframe + plain, then the model's order. */
export function preferenceOrder(candidates: HookCandidate[], style: HookStyle): HookCandidate[] {
  return [...candidates].sort(
    (a, b) =>
      strategyTier(style, a.strategy) - strategyTier(style, b.strategy) || points(b) - points(a),
  )
}

export function chooseHook(candidates: HookCandidate[], style: HookStyle): HookCandidate | null {
  return preferenceOrder(candidates, style).find((c) => c.problems.length === 0) ?? null
}

export function whyChosen(
  candidates: HookCandidate[],
  chosen: HookCandidate,
  style: HookStyle,
): string {
  const order = preferenceOrder(candidates, style)
  const better = order.slice(0, order.indexOf(chosen))
  const tier = strategyTier(style, chosen.strategy)
  const fallback =
    tier === 1
      ? `No ${style} candidate passed the checks, so the runner-up ${chosen.strategy} was used.`
      : tier === 2
        ? `No ${style} or ${runnerUp(style)} candidate passed the checks, so the best other strategy was used.`
        : ''
  return [
    `Style asked: ${style}. Chosen: #${chosen.n} (${chosen.strategy}, reframe ${chosen.reframe ?? '-'}, plain ${chosen.plain ?? '-'}).`,
    ...(fallback ? [fallback] : []),
    ...(better.length > 0
      ? [
          '',
          'Better-ranked candidates that were rejected:',
          ...better.map(
            (c) =>
              `- #${c.n} (${c.strategy}, reframe ${c.reframe ?? '-'}, plain ${c.plain ?? '-'}) ${c.text}: ${c.problems.join('; ')}`,
          ),
        ]
      : ['', 'It was the first choice: no better-ranked candidate was rejected.']),
  ].join('\n')
}

/** Narration as the viewer hears it, for the fixed-hook prefix check. */
export function spokenForm(text: string): string {
  return plainNarration(text)
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export const HOOK_PROBLEM = /^hook: /

/** Problems when the script's opening scene does not start with the fixed hook or cite its facts. */
export function hookPrefixProblems(script: StudioScript, hook: HookChoice): string[] {
  const first = script.scenes[0]
  if (!first) return ['hook: the script has no opening scene to carry the fixed hook']
  const problems: string[] = []
  if (!spokenForm(first.text).startsWith(spokenForm(hook.chosen.text))) {
    problems.push(
      `hook: the opening scene (${first.id}) must start with the fixed hook, word for word: ${q(hook.chosen.text)}`,
    )
  }
  const cited = Array.isArray(first.facts) ? first.facts : []
  const missing = hook.chosen.uses.filter((id) => !cited.includes(id))
  if (missing.length > 0) {
    problems.push(
      `hook: the opening scene (${first.id}) must cite the hook's facts: ${missing.join(', ')}`,
    )
  }
  return problems
}

function dropSpokenWords(text: string, count: number): string {
  let left = count
  const out: string[] = []
  for (const chunk of text.split('/')) {
    if (left <= 0) {
      out.push(chunk.trim())
      continue
    }
    const plain = words(plainNarration(chunk))
    if (plain.length <= left) {
      left -= plain.length
      continue
    }
    const pose = /@\w+/.exec(chunk)?.[0]
    out.push(`${pose ? `${pose} ` : ''}${plain.slice(left).join(' ')}`)
    left = 0
  }
  return out.filter((c) => plainNarration(c)).join(' / ')
}

/**
 * Puts the fixed hook at the start of the opening scene: drops whatever the writer put before or in
 * place of it (the words up to where the hook appears, or as many sentences as the hook has), keeps
 * the rest of the scene and adds the hook's fact ids.
 */
export function repairHook(script: StudioScript, hook: HookChoice): StudioScript {
  const first = script.scenes[0]
  if (!first) return script
  const spoken = spokenForm(first.text)
  const target = spokenForm(hook.chosen.text)
  const at = spoken.indexOf(target)
  let drop: number
  if (at >= 0) {
    drop = words(spoken.slice(0, at)).length + words(target).length
  } else {
    const keepSentences = hookSentences(plainNarration(first.text)).slice(
      hookSentences(hook.chosen.text).length,
    )
    drop = words(plainNarration(first.text)).length - words(keepSentences.join(' ')).length
  }
  const rest = dropSpokenWords(first.text, drop)
  const pose = /@\w+/.exec(first.text)?.[0] ?? '@point'
  const hookChunks = hookSentences(hook.chosen.text).join(' / ')
  const text = rest ? `${pose} ${hookChunks} / ${rest}` : `${pose} ${hookChunks}`
  const facts = [...hook.chosen.uses, ...first.facts.filter((id) => !hook.chosen.uses.includes(id))]
  return { ...script, scenes: [{ ...first, text, facts }, ...script.scenes.slice(1)] }
}

export type HookOptions = {
  model?: string
  effort?: string
  style: HookStyle
  count: number
  /** The sample hook of an offline run, used when the sample does not fit this ledger. */
  cannedFixture?: HookChoice
}

export type HookRun = {
  hook: HookChoice
  chosen: HookCandidate
  candidates: HookCandidate[]
  attempts: number
  costUsd: number
  rejections: string[][]
  /** The canned fixture was used because no canned candidate fits the ledger. */
  cannedMiss: boolean
  canned: boolean
}

export async function runHook(
  deps: StageDeps,
  input: { plan: TeachingPlan; ledger: FactLedger; angle?: HookAngle },
  opts: HookOptions,
): Promise<HookRun> {
  const { plan, ledger, angle } = input
  const { prompts, llm } = deps
  const { model, effort, style, count } = opts
  const log = deps.log.child({ stage: 'studio.hook' })
  log.info(
    {
      model,
      effort,
      style,
      candidates: count,
      facts: ledger.facts.length,
      angleHook: Boolean(angle?.hook),
      angleSummary: Boolean(angle?.summary),
    },
    'hook start',
  )

  const system = hookSystemPrompt(prompts, style, count, storyStyleOf(plan.style))
  const baseUser = buildHookUser(prompts, plan, ledger, count, angle)
  const rejections: string[][] = []
  let costUsd = 0
  let user = baseUser
  let candidates: HookCandidate[] = []
  let cannedMiss = false
  let attempts = 0
  let calls = 0
  let cannedCalls = 0

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt
    deps.progress?.(Math.round(((attempt - 1) / MAX_ATTEMPTS) * 90), `model call ${attempt}`)
    const out = await llm({ system, user, label: 'studio.hook', model, effort })
    calls++
    if (out.canned) cannedCalls++
    costUsd += out.costUsd
    const parsed = parseHookAnswer(out.text)
    if (!parsed.candidates) {
      rejections.push([parsed.problem])
      log.warn({ attempt, canned: out.canned === true }, 'hook answer unreadable')
      if (out.canned) break
      user = retryPrompt(prompts, baseUser, [parsed.problem], count, style)
      continue
    }
    const batch = parsed.candidates.map((c) => ({
      ...c,
      n: candidates.length + c.n,
      problems: hookCandidateProblems(c, ledger, plan.counterweight),
    }))
    candidates = [...candidates, ...batch]
    const preferredOk = batch.some(
      (c) => c.problems.length === 0 && strategyTier(style, c.strategy) <= 1,
    )
    log.info(
      {
        attempt,
        canned: out.canned === true,
        candidates: batch.length,
        failing: batch.filter((c) => c.problems.length > 0).length,
        preferredOk,
      },
      'hook candidates checked',
    )
    if (preferredOk) break
    if (out.canned) {
      // the hand-written sample cites the canned ledger; a live ledger upstream can break it
      cannedMiss = !batch.some((c) => c.problems.length === 0)
      break
    }
    rejections.push(describeRejections(batch))
    user = retryPrompt(prompts, baseUser, describeRejections(batch), count, style)
  }
  let chosen = chooseHook(candidates, style)

  const canned = calls > 0 && cannedCalls === calls
  if (cannedMiss && opts.cannedFixture) {
    chosen = {
      n: 0,
      ...opts.cannedFixture.chosen,
      problems: hookCandidateProblems(opts.cannedFixture.chosen, ledger, plan.counterweight),
    }
    log.warn({ problems: chosen.problems.length }, 'canned hook does not fit this ledger')
  }
  if (!chosen) {
    const last = rejections[rejections.length - 1] ?? []
    throw new Error(
      `no hook candidate passed the checks after ${attempts} attempt${attempts === 1 ? '' : 's'}; adjust the style or the facts and run again. Problems: ${last.map((p) => clip(p, 400)).join(' | ')}`,
    )
  }

  const hook: HookChoice = {
    chosen: { text: chosen.text, strategy: chosen.strategy, uses: chosen.uses },
    candidates,
    style,
    ...(canned ? { canned: true } : {}),
  }
  log.info(
    {
      attempts,
      chosen: chosen.n,
      strategy: chosen.strategy,
      passed: candidates.filter((c) => c.problems.length === 0).length,
      costUsd: round(costUsd, 5),
    },
    'hook chosen',
  )
  return { hook, chosen, candidates, attempts, costUsd, rejections, cannedMiss, canned }
}
