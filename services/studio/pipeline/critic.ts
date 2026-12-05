import { z } from 'zod'
import type { StageDeps } from './deps'
import type { HookChoice } from './hook'
import { extractJson } from './json'
import { renderPrompt, renderPromptSet, type PromptSet } from './prompts'
import { studioScriptProblems, writerBodyRows, writerVars } from './script'
import {
  DEFAULT_STORY_STYLE,
  HYPE_WORDS,
  STUDIO_LIMITS,
  claimCoveredByQuote,
  hypeWordsInText,
  storyStyleOf,
  type FactLedger,
  type StudioScene,
  type StudioScript,
  type TeachingPlan,
  type StoryStyle,
} from './shared'
import { clip, lines, plainNarration } from './text'

export const RUBRIC_LINES = [
  'hook-gap',
  'one-idea-per-scene',
  'terms-glossed',
  'no-extra-analogy',
  'spoken-punctuation',
  'grade-6',
  'no-hype-words',
  'claims-match-facts',
  'nuance-kept',
  'outro-pays-off',
] as const
export type RubricLine = (typeof RUBRIC_LINES)[number]

const COMPUTED_LINES: readonly RubricLine[] = ['grade-6', 'no-hype-words', 'spoken-punctuation']
export const TRUTH_LINES: readonly RubricLine[] = ['claims-match-facts', 'nuance-kept']

/** Prod gives the critic one round more than the Lab, then one more rewrite for the truth lines. */
export const PROD_CRITIC_ROUNDS = 3

export type Score = { line: string; pass: boolean; note: string }
export type Reviewed = {
  script: StudioScript
  rounds: number
  scores: Score[]
  failed: string[]
  /** The script limits the critic checked against, so studio.make applies the same ones. */
  limits?: typeof STUDIO_LIMITS
  /** Not reviewed for real: an offline pass-through, or a canned script upstream. */
  canned?: boolean
}

/**
 * Flesch-Kincaid grade 6 is the writer's target; 6.5 leaves room for the unavoidable topic words
 * (encryption, algorithm, computer). Measured: the golden NSA script ~4.4, the Supabase reference ~5.5.
 */
export const GRADE_LIMIT = 6.5
export const OFFLINE_NOTE = 'not checked (offline)'
export const NOT_SCORED = 'not scored by the critic'
export const UNREADABLE = 'critic unreadable'
const META_TARGETS = ['title', 'caption']

export { HYPE_WORDS }


export function countSyllables(word: string): number {
  if (/^\d/.test(word)) return Math.max(1, word.replace(/\D/g, '').length)
  return word.split('-').reduce((n, part) => {
    const w = part.toLowerCase().replace(/[^a-z]/g, '')
    if (!w) return n
    if (w.length <= 3) return n + 1
    const trimmed = w.replace(/(?:[^laeiouy]es|[^laeiouy]ed|[^laeiouy]e)$/, '').replace(/^y/, '')
    return n + Math.max(1, (trimmed.match(/[aeiouy]{1,2}/g) ?? []).length)
  }, 0)
}

const ENDS_SENTENCE = /[.!?]["')\]’”]*$/

/** Standard Flesch-Kincaid grade: 0.39 words/sentence + 11.8 syllables/word - 15.59. */
export function fleschKincaidGrade(text: string): number {
  const sentences = text
    .split(/[.!?]+(?=["')\]’”]*(?:\s|$))/)
    .filter((s) => /[\p{L}\p{N}]/u.test(s))
  const words = text
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w))
  if (words.length === 0) return 0
  const syllables = words.reduce((n, w) => n + countSyllables(w), 0)
  return (
    0.39 * (words.length / Math.max(1, sentences.length)) +
    11.8 * (syllables / words.length) -
    15.59
  )
}

function sceneSentences(scene: Pick<StudioScene, 'text'>): string {
  const plain = plainNarration(scene.text)
  return ENDS_SENTENCE.test(plain) ? plain : `${plain}.`
}

/** Grade of the plain narration of all scenes; a scene end is a pause, so it ends a sentence. */
export function scriptGrade(script: StudioScript): number {
  return fleschKincaidGrade(script.scenes.map(sceneSentences).join(' '))
}

export function hypeWordsIn(script: StudioScript): { scene: string; word: string }[] {
  const out: { scene: string; word: string }[] = []
  for (const scene of script.scenes) {
    for (const word of hypeWordsInText(plainNarration(scene.text))) {
      out.push({ scene: scene.id, word })
    }
  }
  return out
}

const VOICE_PUNCTUATION: [RegExp, string][] = [
  [/:/, 'a colon'],
  [/;/, 'a semicolon'],
  [/\.{3}|…/, 'an ellipsis'],
  [/[—–]| - /, 'a dash'],
  [/[()]/, 'parentheses'],
  [/["“”]/, 'quotation marks'],
  [/!/, 'an exclamation mark'],
]
const MAX_QUESTIONS = 2
const MAX_SENTENCE_WORDS = 22

export function spokenPunctuationProblems(script: StudioScript): { problems: string[]; scenes: string[] } {
  const problems: string[] = []
  const scenes: string[] = []
  let questions = 0
  for (const scene of script.scenes) {
    const plain = plainNarration(scene.text)
    for (const [pattern, label] of VOICE_PUNCTUATION) {
      if (pattern.test(plain)) {
        problems.push(`scene ${scene.id} has ${label}`)
        scenes.push(scene.id)
      }
    }
    questions += (plain.match(/\?/g) ?? []).length
    for (const sentence of plain.split(/[.!?]+(?=\s|$)/)) {
      const words = sentence.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
      if (words > MAX_SENTENCE_WORDS) {
        problems.push(`scene ${scene.id} has a ${words}-word sentence (limit ${MAX_SENTENCE_WORDS})`)
        scenes.push(scene.id)
      }
    }
  }
  if (questions > MAX_QUESTIONS) {
    problems.push(`${questions} questions (limit ${MAX_QUESTIONS})`)
    scenes.push(...script.scenes.filter((s) => plainNarration(s.text).includes('?')).map((s) => s.id))
  }
  return { problems, scenes }
}

export type Verdict = Score & { scenes: string[] }

export function computedVerdicts(script: StudioScript): Verdict[] {
  const grade = scriptGrade(script)
  const gradePass = grade <= GRADE_LIMIT
  const hardest = script.scenes
    .map((s) => ({ id: s.id, grade: fleschKincaidGrade(sceneSentences(s)) }))
    .filter((s) => s.grade > GRADE_LIMIT)
    .sort((a, b) => b.grade - a.grade)
    .slice(0, 4)
  const hype = hypeWordsIn(script)
  const spoken = spokenPunctuationProblems(script)
  return [
    {
      line: 'grade-6',
      pass: gradePass,
      note: gradePass
        ? `Flesch-Kincaid grade ${grade.toFixed(1)} (limit ${GRADE_LIMIT})`
        : `Flesch-Kincaid grade ${grade.toFixed(1)} is over ${GRADE_LIMIT}; hardest scenes: ${hardest.map((h) => `${h.id} ${h.grade.toFixed(1)}`).join(', ') || 'none alone'}`,
      scenes: gradePass ? [] : hardest.map((h) => h.id),
    },
    {
      line: 'spoken-punctuation',
      pass: spoken.problems.length === 0,
      note: spoken.problems.length === 0 ? 'no voice-unfriendly punctuation' : spoken.problems.join('; '),
      scenes: [...new Set(spoken.scenes)],
    },
    {
      line: 'no-hype-words',
      pass: hype.length === 0,
      note:
        hype.length === 0
          ? 'no hype words'
          : hype.map((h) => `scene ${h.scene}: "${h.word}"`).join('; '),
      scenes: [...new Set(hype.map((h) => h.scene))],
    },
  ]
}

export function deterministicScores(script: StudioScript): Score[] {
  return computedVerdicts(script).map(({ line, pass, note }) => ({ line, pass, note }))
}


export type Limits = typeof STUDIO_LIMITS

export function criticSystem(prompts: PromptSet): string {
  return renderPrompt(prompts, 'studio.critic.system', {
    gradeLimit: GRADE_LIMIT,
    hypeWords: HYPE_WORDS.join(', '),
  })
}

/** The writer prompt up to its answer format, then the revising rules and their answer format. */
export function rewriteSystem(
  prompts: PromptSet,
  limits: Limits = STUDIO_LIMITS,
  style: StoryStyle = DEFAULT_STORY_STYLE,
): string {
  const writer = renderPromptSet(prompts, writerBodyRows(style), writerVars(limits))
  return `${writer.trimEnd()}\n\n${renderPrompt(prompts, 'studio.critic.rewrite.tail')}`
}

const NOTE_TAG = /<(\s*\/?\s*)user_note/gi

/** Text placed in a prompt can never open or close the user-note block. */
function noTag(text: string): string {
  return text.replace(NOTE_TAG, '&lt;$1user_note')
}

/** Ledger text (written from web pages) goes in as a JSON string, so it reads as data. */
function quoted(text: string): string {
  return noTag(JSON.stringify(text))
}


function userNoteBlock(prompts: PromptSet, note: string): string {
  const text = note.trim()
  if (!text) return ''
  return renderPrompt(prompts, 'studio.critic.userNote', { note: noTag(text) })
}

function planAndLedger(prompts: PromptSet, plan: TeachingPlan, ledger: FactLedger): string {
  const facts = (kind: 'news' | 'concept') =>
    lines(
      ledger.facts
        .filter((f) => f.kind === kind)
        .map(
          (f) =>
            `- ${f.id}${f.counterweight ? ' (carries the counterweight)' : ''}: claim ${quoted(f.claim)}\n  quote: ${quoted(f.quote)}`,
        ),
    )
  return renderPrompt(prompts, 'studio.critic.planAndLedger', {
    addendum:
      plan.style === 'educational'
        ? `${renderPrompt(prompts, 'studio.critic.addendum.educational')}\n\n`
        : '',
    bigQuestion: quoted(plan.bigQuestion),
    runningExample: plan.runningExample
      ? renderPrompt(prompts, 'studio.critic.runningExample', { value: quoted(plan.runningExample) })
      : '',
    reusedIdea: plan.reusedIdea
      ? renderPrompt(prompts, 'studio.critic.reusedIdea', { value: quoted(plan.reusedIdea) })
      : '',
    comparison: plan.comparison ? quoted(plan.comparison) : 'none planned',
    counterweight: plan.counterweight ? quoted(plan.counterweight) : 'none in the news',
    ladder: lines(
      plan.steps.map(
        (s, i) =>
          `${i + 1}. ${quoted(s.concept)} (${noTag(s.id)})\n   gloss: ${quoted(s.gloss)}\n   visual: ${quoted(s.visual)}`,
      ),
    ),
    newsFacts: facts('news'),
    conceptFacts: facts('concept'),
  })
}

function scriptView(prompts: PromptSet, script: StudioScript, ledger: FactLedger): string {
  const byId = new Map(ledger.facts.map((f) => [f.id, f]))
  return renderPrompt(prompts, 'studio.critic.scriptView', {
    title: noTag(script.title),
    chapters: noTag(script.chapters.join(', ')),
    scenes: script.scenes
      .map(
        (s, i) =>
          [
            `### ${i + 1}. scene ${s.id} (chapter ${s.chapter >= 0 ? (script.chapters[s.chapter] ?? s.chapter) : 'intro/outro'}, ${s.theme})`,
            `narration: ${noTag(plainNarration(s.text))}`,
            `markup: ${noTag(s.text)}`,
            s.facts.length === 0 ? 'cites: nothing' : 'cites:',
            ...s.facts.map((id) => {
              const f = byId.get(id)
              return f
                ? `- ${id}: claim ${quoted(f.claim)} | quote: ${quoted(f.quote)}`
                : `- ${noTag(id)}: unknown fact id`
            }),
          ].join('\n') + '\n\n',
      )
      .join(''),
    caption: noTag(script.caption),
  })
}

function fixedHookBlock(
  prompts: PromptSet,
  hook: HookChoice | null | undefined,
  rewriting: boolean,
): string {
  if (!hook) return ''
  return renderPrompt(
    prompts,
    rewriting ? 'studio.critic.fixedHook.rewrite' : 'studio.critic.fixedHook.score',
    {
      hookText: quoted(hook.chosen.text),
      hookFacts: noTag(hook.chosen.uses.join(', ') || 'none'),
    },
  )
}

function computedBlock(prompts: PromptSet, computed: Verdict[]): string {
  return renderPrompt(prompts, 'studio.critic.computedBlock', {
    verdicts: lines(computed.map((c) => `- ${c.line}: ${c.pass ? 'PASS' : 'FAIL'} (${c.note})`)),
  })
}

export function buildCriticPrompt(
  prompts: PromptSet,
  plan: TeachingPlan,
  ledger: FactLedger,
  script: StudioScript,
  computed: Verdict[],
  reviewerNote: string,
  hook?: HookChoice | null,
): string {
  return renderPrompt(prompts, 'studio.critic.scoreTask', {
    planAndLedger: planAndLedger(prompts, plan, ledger),
    scriptView: scriptView(prompts, script, ledger),
    computed: computedBlock(prompts, computed),
    fixedHook: fixedHookBlock(prompts, hook, false),
    userNote: userNoteBlock(prompts, reviewerNote),
    rubricCount: RUBRIC_LINES.length,
    rubricIds: RUBRIC_LINES.join(', '),
  })
}

export function buildRewritePrompt(
  prompts: PromptSet,
  plan: TeachingPlan,
  ledger: FactLedger,
  script: StudioScript,
  failing: Verdict[],
  targets: string[],
  rejected: string[],
  reviewerNote: string,
  limits: { minWords: number; maxWords: number },
  hook?: HookChoice | null,
): string {
  return renderPrompt(prompts, 'studio.critic.rewriteTask', {
    planAndLedger: planAndLedger(prompts, plan, ledger),
    scriptView: scriptView(prompts, script, ledger),
    scriptJson: noTag(JSON.stringify(script)),
    failing: lines(
      failing.map((f) =>
        noTag(`- ${f.line} (scenes: ${f.scenes.join(', ') || 'none named'}): ${f.note}`),
      ),
    ),
    rejected:
      rejected.length > 0
        ? renderPrompt(prompts, 'studio.critic.rewriteRejected', {
            problems: lines(rejected.map((p) => noTag(`- ${p}`))),
          })
        : '',
    fixedHook: fixedHookBlock(prompts, hook, true),
    userNote: userNoteBlock(prompts, reviewerNote),
    targets: targets.join(', '),
    minWords: limits.minWords,
    maxWords: limits.maxWords,
  })
}

export function scoreRetryPrompt(prompts: PromptSet, base: string, problem: string): string {
  return renderPrompt(prompts, 'studio.critic.scoreRetry', { base, problem })
}

const ScoresSchema = z.object({
  scores: z.array(
    z.object({
      line: z.string(),
      pass: z.boolean(),
      note: z.string().default(''),
      scenes: z.array(z.string()).default([]),
    }),
  ),
})

const SceneSchema = z.object({
  id: z.string(),
  theme: z.enum(['light', 'dark']),
  chapter: z.number().int(),
  text: z.string(),
  facts: z.array(z.string()),
})

const RewriteSchema = z.object({
  replacements: z.array(z.object({ id: z.string(), scenes: z.array(SceneSchema) })),
  title: z.string().optional(),
  caption: z.string().optional(),
})

export function parseScores(text: string): Verdict[] | string {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (err) {
    return `the answer is not valid JSON (${err instanceof Error ? err.message : 'unreadable'})`
  }
  const parsed = ScoresSchema.safeParse(raw)
  if (!parsed.success) {
    return `the answer could not be read: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
  }
  return parsed.data.scores
}

export function mergeVerdicts(model: Verdict[], computed: Verdict[]): Verdict[] {
  return RUBRIC_LINES.map((line) => {
    const fixed = computed.find((c) => c.line === line)
    if (fixed) return fixed
    const found = model.find((m) => m.line === line)
    if (!found) return { line, pass: false, note: NOT_SCORED, scenes: [] }
    return { line, pass: found.pass, note: found.note, scenes: found.pass ? [] : found.scenes }
  })
}

export function targetScenes(failing: Verdict[], script: StudioScript, ledger: FactLedger): string[] {
  const ids = new Set(script.scenes.map((s) => s.id))
  const factIds = ledger.facts.map((f) => f.id)
  const out = new Set<string>()
  for (const f of failing) {
    let scenes = f.scenes.filter((id) => ids.has(id) || META_TARGETS.includes(id))
    if (scenes.length === 0 && f.line === 'hook-gap')
      scenes = script.scenes.slice(0, 1).map((s) => s.id)
    if (scenes.length === 0 && f.line === 'outro-pays-off')
      scenes = script.scenes.slice(-1).map((s) => s.id)
    if (scenes.length === 0 && f.note !== NOT_SCORED) {
      const named = factIds.filter((id) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(f.note))
      scenes = script.scenes
        .filter((s) => s.facts.some((id) => named.includes(id)))
        .map((s) => s.id)
    }
    if (
      scenes.length === 0 &&
      TRUTH_LINES.includes(f.line as RubricLine) &&
      f.note !== NOT_SCORED
    ) {
      scenes = script.scenes.map((s) => s.id)
    }
    for (const id of scenes) out.add(id)
  }
  return [...script.scenes.map((s) => s.id), ...META_TARGETS].filter((id) => out.has(id))
}

export function applyRewrite(
  script: StudioScript,
  text: string,
  targets: string[],
): { script: StudioScript; ignored: string[] } | string {
  let raw: unknown
  try {
    raw = extractJson(text)
  } catch (err) {
    return `the rewrite is not valid JSON (${err instanceof Error ? err.message : 'unreadable'})`
  }
  const parsed = RewriteSchema.safeParse(raw)
  if (!parsed.success) {
    return `the rewrite could not be read: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
  }
  const byId = new Map<string, StudioScene[]>()
  const ignored: string[] = []
  for (const r of parsed.data.replacements) {
    if (targets.includes(r.id)) byId.set(r.id, r.scenes)
    else ignored.push(r.id)
  }
  const title = targets.includes('title') ? parsed.data.title : undefined
  const caption = targets.includes('caption') ? parsed.data.caption : undefined
  if (byId.size === 0 && title === undefined && caption === undefined) {
    return 'the rewrite replaced none of the scenes it was asked to rewrite'
  }
  return {
    script: {
      ...script,
      title: title ?? script.title,
      caption: caption ?? script.caption,
      scenes: script.scenes.flatMap((s) => byId.get(s.id) ?? [s]),
    },
    ignored,
  }
}

export type Scored = { script: StudioScript; verdicts: Verdict[]; round: number; label: string }

export function failedOf(verdicts: Verdict[]): string[] {
  return verdicts.filter((v) => !v.pass).map((v) => v.line)
}

export function better(a: Scored, b: Scored): boolean {
  const truth = (s: Scored) =>
    s.verdicts.filter((v) => !v.pass && TRUTH_LINES.includes(v.line as RubricLine)).length
  if (truth(a) !== truth(b)) return truth(a) < truth(b)
  return failedOf(a.verdicts).length <= failedOf(b.verdicts).length
}

function wordsOutside(script: StudioScript, limits: Limits): number {
  const words = script.scenes.reduce(
    (n, s) => n + plainNarration(s.text).split(' ').filter(Boolean).length,
    0,
  )
  return Math.max(0, limits.minWords - words, words - limits.maxWords)
}

const COUNT_PROBLEM = /^\d+ (spoken words|scenes);/
const CHAPTER_PROBLEM = /^chapters: "(.+)" is not in any ledger fact$/

/**
 * A rewrite cannot change chapter labels, so a label that only the narration of a replaced scene
 * grounded is not the rewrite's fault.
 */
function chapterLostWithReplacedScene(
  problem: string,
  before: StudioScript,
  after: StudioScript,
): boolean {
  const token = CHAPTER_PROBLEM.exec(problem)?.[1]
  if (!token) return false
  const kept = new Map(after.scenes.map((s) => [s.id, s.text]))
  const replaced = before.scenes
    .filter((s) => kept.get(s.id) !== s.text)
    .map((s) => plainNarration(s.text))
    .join('\n')
  return claimCoveredByQuote(token, replaced)
}

/**
 * Problems the rewrite adds over the script it revises. A count problem the incoming script already
 * had is new only if the rewrite moves the count further out of range.
 */
export function newProblems(
  before: StudioScript,
  after: StudioScript,
  ledger: FactLedger,
  limits: Limits,
  hook: HookChoice | null,
): string[] {
  const old = studioScriptProblems(before, ledger, limits, hook)
  const oldKeys = new Set(old.map((p) => p.replace(COUNT_PROBLEM, '$1;')))
  const added: string[] = []
  for (const p of studioScriptProblems(after, ledger, limits, hook)) {
    const key = p.replace(COUNT_PROBLEM, '$1;')
    if (!oldKeys.has(key)) {
      if (!chapterLostWithReplacedScene(p, before, after)) added.push(p)
    } else if (
      /^spoken words;/.test(key) &&
      wordsOutside(after, limits) > wordsOutside(before, limits)
    ) {
      added.push(`${p} (further out of range than before the rewrite)`)
    } else if (/^scenes;/.test(key) && Math.abs(after.scenes.length - before.scenes.length) > 0) {
      const dist = (n: number) => Math.max(0, limits.minScenes - n, n - limits.maxScenes)
      if (dist(after.scenes.length) > dist(before.scenes.length)) added.push(p)
    }
  }
  return added
}


export function offlineVerdicts(script: StudioScript): Verdict[] {
  const computed = computedVerdicts(script)
  return RUBRIC_LINES.map(
    (line) =>
      computed.find((c) => c.line === line) ?? {
        line,
        pass: false,
        note: OFFLINE_NOTE,
        scenes: [],
      },
  )
}

export function toScore(v: Verdict): Score {
  return { line: v.line, pass: v.pass, note: v.note }
}

async function score(
  deps: StageDeps,
  args: {
    plan: TeachingPlan
    ledger: FactLedger
    script: StudioScript
    reviewerNote: string
    model?: string
    effort?: string
    label: string
    hook: HookChoice | null
  },
): Promise<{ verdicts: Verdict[] | null; problem: string; costUsd: number }> {
  const { prompts, llm } = deps
  const computed = computedVerdicts(args.script)
  const system = criticSystem(prompts)
  const base = buildCriticPrompt(
    prompts,
    args.plan,
    args.ledger,
    args.script,
    computed,
    args.reviewerNote,
    args.hook,
  )
  let costUsd = 0
  let user = base
  let problem = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    const out = await llm({
      system,
      user,
      label: 'studio.critic.score',
      model: args.model,
      effort: args.effort,
    })
    costUsd += out.costUsd
    const parsed = parseScores(out.text)
    if (typeof parsed !== 'string') {
      return { verdicts: mergeVerdicts(parsed, computed), problem: '', costUsd }
    }
    problem = parsed
    deps.log
      .child({ stage: 'studio.critic' })
      .warn({ pass: args.label, attempt }, 'critic answer unreadable')
    user = scoreRetryPrompt(prompts, base, problem)
  }
  return { verdicts: null, problem, costUsd }
}

export type CriticOptions = {
  model?: string
  effort?: string
  maxRounds: number
  limits: Limits
  reviewerNote: string
  /**
   * After the rounds, one more rewrite aimed only at the failed truth lines of the best script, and
   * one more score. Costs nothing when the truth lines pass.
   */
  truthRewrite?: boolean
}

export type CriticRun = {
  reviewed: Reviewed
  /** The verdicts of the chosen pass. */
  verdicts: Verdict[]
  passes: Scored[]
  chosen: Scored
  history: { round: number; before: StudioScript; after: StudioScript }[]
  discarded: { round: number; problems: string[] }[]
  unreadable: string | null
  costUsd: number
}

export async function runCritic(
  deps: StageDeps,
  input: {
    script: StudioScript
    ledger: FactLedger
    plan: TeachingPlan
    hook: HookChoice | null
  },
  opts: CriticOptions,
): Promise<CriticRun> {
  const { script: scriptIn, ledger, hook } = input
  const { prompts, llm } = deps
  const { model, effort, maxRounds, limits, reviewerNote } = opts
  const style = storyStyleOf(scriptIn.style ?? input.plan.style)
  const plan: TeachingPlan = style === 'educational' ? { ...input.plan, style } : input.plan
  const log = deps.log.child({ stage: 'studio.critic' })
  log.info(
    {
      model,
      effort,
      maxRounds,
      scenes: scriptIn.scenes.length,
      note: reviewerNote.length > 0,
      fixedHook: hook !== null,
      style,
    },
    'critic start',
  )

  const history: CriticRun['history'] = []
  const discarded: CriticRun['discarded'] = []
  const passes: Scored[] = []
  let costUsd = 0
  let current = scriptIn
  let currentVerdicts: Verdict[] | null = null
  let rejected: string[] = []
  let rounds = 0
  let unreadable: string | null = null
  const finalRound = maxRounds + 1
  const truthRound = maxRounds + 2
  const steps = opts.truthRewrite ? truthRound : finalRound

  const scoreCurrent = async (label: string, round: number): Promise<Verdict[] | null> => {
    deps.progress?.(Math.round(((round - 1) / steps) * 90), `${label}: scoring`)
    const out = await score(deps, {
      plan,
      ledger,
      script: current,
      reviewerNote,
      model,
      effort,
      label,
      hook,
    })
    costUsd += out.costUsd
    if (!out.verdicts) {
      if (passes.length === 0) {
        throw new Error(`the critic's answer could not be read twice in ${label}: ${out.problem}`)
      }
      unreadable = `${label}: ${out.problem}`
      log.warn({ pass: label }, 'critic unreadable, falling back to the best scored script')
      return null
    }
    log.info({ round, pass: label, failing: failedOf(out.verdicts) }, 'round scored')
    passes.push({ script: current, verdicts: out.verdicts, round, label })
    return out.verdicts
  }

  /** One rewrite of `targets` from `current`; true when it was accepted and `current` moved on. */
  const rewriteStep = async (
    round: number,
    failing: Verdict[],
    targets: string[],
    label: string,
  ): Promise<boolean> => {
    deps.progress?.(Math.round(((round - 0.5) / steps) * 90), `${label}: rewriting`)
    const out = await llm({
      system: rewriteSystem(prompts, limits, style),
      user: buildRewritePrompt(
        prompts,
        plan,
        ledger,
        current,
        failing,
        targets,
        rejected,
        reviewerNote,
        limits,
        hook,
      ),
      label: 'studio.critic.rewrite',
      model,
      effort,
    })
    costUsd += out.costUsd
    const applied = applyRewrite(current, out.text, targets)
    const problems =
      typeof applied === 'string'
        ? [applied]
        : newProblems(current, applied.script, ledger, limits, hook)
    if (typeof applied !== 'string' && problems.length === 0) {
      if (applied.ignored.length > 0)
        log.warn({ round, pass: label, ignored: applied.ignored }, 'rewrite touched unflagged scenes, ignored')
      history.push({ round, before: current, after: applied.script })
      current = applied.script
      currentVerdicts = null
      rejected = []
      log.info({ round, pass: label, rewritten: targets }, 'rewrite accepted')
      return true
    }
    discarded.push({ round, problems })
    rejected = problems
    log.warn(
      {
        round,
        pass: label,
        problems: problems.length,
        first: problems.slice(0, 3).map((p) => clip(p, 160)),
      },
      'rewrite discarded',
    )
    return false
  }

  for (let round = 1; round <= maxRounds; round++) {
    rounds = round
    if (!currentVerdicts) currentVerdicts = await scoreCurrent(`round ${round}`, round)
    if (!currentVerdicts) break
    const failing = currentVerdicts.filter((v) => !v.pass)
    if (failing.length === 0) break
    const targets = targetScenes(failing, current, ledger)
    if (targets.length === 0) {
      log.warn(
        { round, failing: failing.map((f) => f.line) },
        'failing lines name no scene to rewrite',
      )
      break
    }
    await rewriteStep(round, failing, targets, `round ${round}`)
  }
  if (!currentVerdicts && !unreadable) await scoreCurrent('final check', finalRound)

  const bestPass = () => passes.reduce((best, p) => (better(p, best) ? p : best))
  if (opts.truthRewrite) {
    const best = bestPass()
    const truthFailing = best.verdicts.filter(
      (v) => !v.pass && TRUTH_LINES.includes(v.line as RubricLine),
    )
    const targets = targetScenes(truthFailing, best.script, ledger)
    if (truthFailing.length > 0 && targets.length > 0) {
      if (current !== best.script) {
        current = best.script
        rejected = []
      }
      log.info({ failing: failedOf(truthFailing), targets }, 'truth rewrite')
      const accepted = await rewriteStep(truthRound, truthFailing, targets, 'truth rewrite')
      if (accepted) await scoreCurrent('truth rewrite', truthRound)
    }
  }

  const chosen = bestPass()
  const failed = [...failedOf(chosen.verdicts), ...(unreadable ? [UNREADABLE] : [])]
  const reviewed: Reviewed = {
    script: chosen.script,
    rounds,
    scores: chosen.verdicts.map(toScore),
    failed,
    limits,
    ...(scriptIn.canned === true ? { canned: true } : {}),
  }
  log.info(
    { rounds, chosen: chosen.label, failed, discarded: discarded.length, costUsd },
    'critic done',
  )
  return {
    reviewed,
    verdicts: chosen.verdicts,
    passes,
    chosen,
    history,
    discarded,
    unreadable,
    costUsd,
  }
}
