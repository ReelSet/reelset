import { MaxTokensError, type Role } from '../craft/engine/llm'
import type { Stages, StageCtx, ScriptResult } from '../craft/engine/run'
import type { LlmFn, StageDeps } from '../pipeline/deps'
import { FactsGateError, newsDocuments, runFacts } from '../pipeline/facts'
import { reviewForProd } from '../pipeline/gate'
import { hookSentences, runHook } from '../pipeline/hook'
import { runBackground } from '../pipeline/background'
import { runPlan } from '../pipeline/plan'
import { runScript } from '../pipeline/script'
import { STUDIO_LIMITS, type FactLedger, type NewsEvidence } from '../pipeline/shared'
import { referenceLinksFor } from '../pipeline/speech'
import { runStory, storyDocuments, type ExplainFn, type StoryMethod } from '../pipeline/story'
import { canonicalSource, type ResearchClient } from './research'
import type { ResearchFn } from '../pipeline/deps'

const MAX_SUBTITLE = 100
const MIN_FACTS = 8
const HOOK_CANDIDATES = 8
const BACKGROUND = { maxPages: 8, dumpChars: 120_000 }
const EXPLAIN_BACKGROUND = { maxPages: 4, dumpChars: 20_000 }
const WRITER_LABELS = new Set([
  'studio.script',
  'studio.critic.rewrite',
  'studio.simple',
  'studio.complex.write',
  'studio.complex.retention',
  'studio.story.repair',
])

/** The functions the script stage drives, so a test can stand in for the model-heavy ones. */
export type ScriptPipeline = {
  runPlan: typeof runPlan
  runBackground: typeof runBackground
  runFacts: typeof runFacts
  runHook: typeof runHook
  runScript: typeof runScript
  reviewForProd: typeof reviewForProd
  runStory: typeof runStory
}

const REAL: ScriptPipeline = {
  runPlan,
  runBackground,
  runFacts,
  runHook,
  runScript,
  reviewForProd,
  runStory,
}

export class ScriptStageError extends Error {
  constructor(readonly code: 'no_evidence' | 'canned') {
    super(`the script stage stopped: ${code}`)
    this.name = 'ScriptStageError'
  }
}

/** The script and its rewrites are the writer's work; every other pipeline call is the planner's. */
export function roleFor(label: string): Extract<Role, 'planner' | 'writer'> {
  return WRITER_LABELS.has(label) ? 'writer' : 'planner'
}

/**
 * The pipeline's model call on the box: each request goes to the profile role of its label,
 * through the job's meter. Requests bring their own system text, so a client is kept per text.
 */
export function llmFnFor(ctx: StageCtx): LlmFn {
  const clients = new Map<string, ReturnType<StageCtx['makeLlm']>>()
  return async (req) => {
    const client = clients.get(req.system) ?? ctx.makeLlm(req.system)
    clients.set(req.system, client)
    const role = roleFor(req.label)
    try {
      const out = await client.callRole(role, req.user, { label: req.label })
      return { text: out.text, costUsd: out.usd }
    } catch (err) {
      // the script stage retries on this wording with a shorter-answer note
      if (err instanceof MaxTokensError) throw new Error(`${role} stopped at max_tokens`)
      throw err
    }
  }
}

const DOC_TEXT_MAX = 20_000

/** The concept research as the plan asked for it, with what came back, recorded in the trace. */
function tracedResearch(ctx: StageCtx, research: ResearchFn): ResearchFn {
  return async (req) => {
    try {
      const reply = await research(req)
      ctx.trace.addBackground({
        queries: req.queries,
        budget: req.budget,
        documents: (reply?.documents ?? []).map((d) => ({
          url: d.url,
          title: d.title,
          kind: null,
          chars: d.text.length,
          text: d.text.slice(0, DOC_TEXT_MAX),
        })),
        warnings: reply?.warnings ?? [],
        costUsd: reply?.costUsd ?? 0,
        ok: reply !== null,
      })
      return reply
    } catch (err) {
      ctx.trace.addBackground({
        queries: req.queries,
        budget: req.budget,
        documents: [],
        warnings: [err instanceof Error ? err.message.slice(0, 300) : 'research failed'],
        costUsd: 0,
        ok: false,
      })
      throw err
    }
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The ledger as plain lines: what the honesty lint reads to know which words are sourced. */
export function factsText(ledger: FactLedger): string {
  const section = (kind: 'news' | 'concept', heading: string) => [
    `## ${heading}`,
    ...ledger.facts
      .filter((f) => f.kind === kind)
      .flatMap((f) => [
        `- [${f.id}] ${oneLine(f.claim)}${f.counterweight ? ' (the counterweight)' : ''}`,
        `  Quote: ${JSON.stringify(f.quote)}`,
        `  Source: ${oneLine(f.sourceUrl)}`,
      ]),
  ]
  return [...section('news', 'News facts'), '', ...section('concept', 'Background facts')].join(
    '\n',
  )
}

function subtitleOf(hook: string): string {
  const first = hookSentences(hook)[0] ?? ''
  return first.length > MAX_SUBTITLE ? `${first.slice(0, MAX_SUBTITLE - 1).trimEnd()}…` : first
}

/** The result of a script that never got written: only the gate matters to the run. */
function gatedByFacts(rule: string, title: string): ScriptResult {
  return {
    script: { title, chapters: [], scenes: [], caption: '' },
    references: [],
    referenceLinks: [],
    urls: new Map(),
    facts: '',
    end: { name: title, subtitle: '' },
    gate: { ok: false, reasons: [`facts:${rule}`], warnings: [] },
  }
}

/** The simple and complex methods: every scraped page in, a cited story out. No plan, no critic gate. */
async function storyStage(
  ctx: StageCtx,
  p: ScriptPipeline,
  sdeps: StageDeps,
  method: StoryMethod,
  evidence: NewsEvidence,
  research: ResearchFn,
): Promise<ScriptResult> {
  const { job } = ctx
  const docs = storyDocuments(evidence, job)
  if (docs.length === 0) throw new ScriptStageError('no_evidence')
  const item = { itemId: job.itemId, canonicalUrl: job.canonicalUrl }
  const explain: ExplainFn = async (queries) => {
    const run = await p.runBackground(
      { research: tracedResearch(ctx, research), log: sdeps.log },
      { plan: { conceptQueries: queries }, item },
      EXPLAIN_BACKGROUND,
    )
    return run.background.documents
  }
  const run = await p.runStory(sdeps, {
    method,
    title: job.title,
    docs,
    ...(job.itemKind ? { kind: job.itemKind } : {}),
    ...(method === 'complex' ? { explain } : {}),
  })
  ctx.trace.setPlan({ method, ...run.notes })
  ctx.trace.setLedger(run.ledger)
  ctx.trace.setHook(run.hook, method)
  const { script, ledger } = run
  const referenceLinks = referenceLinksFor(script, ledger)
  const result: ScriptResult = {
    script,
    references: referenceLinks.map(({ host, title }) => ({ host, title })),
    referenceLinks,
    urls: new Map(ledger.documents.map((d) => [d.title.trim() || d.url, d.url])),
    facts: factsText(ledger),
    end: { name: script.title, subtitle: subtitleOf(run.hook) },
    gate: { ok: true, reasons: [], warnings: run.warnings },
  }
  sdeps.log.info(
    {
      method,
      docs: docs.length,
      scenes: script.scenes.length,
      facts: ledger.facts.length,
      attempts: run.attempts,
      warnings: run.warnings,
    },
    'script stage done',
  )
  return result
}

export type ScriptStageDeps = {
  research: Pick<ResearchClient, 'research' | 'evidence'>
  pipeline?: ScriptPipeline
}

/**
 * The profile's script method picks the path. `lesson`: research, plan, background, facts, hook,
 * script, then the prod critic and the truth gate; it never throws for a script that fails the
 * gate, it returns the gate's reasons. `simple` and `complex`: see storyStage.
 */
export function createScriptStage(deps: ScriptStageDeps): Stages['script'] {
  const p = deps.pipeline ?? REAL
  return async (ctx) => {
    const { job } = ctx
    const style = job.profile.script.style
    const method = job.profile.script.method ?? 'lesson'
    const log = ctx.log.child({ stage: 'script', method })
    const sdeps: StageDeps = { llm: llmFnFor(ctx), prompts: ctx.scriptPrompts, log }
    const aborted = () => {
      if (ctx.signal.aborted) throw new Error('the job was aborted')
    }
    const item = { itemId: job.itemId, title: job.title, canonicalUrl: job.canonicalUrl }

    const evidence = await deps.research.evidence({
      ...item,
      source: job.source,
      evidence: job.evidence,
      mentions: job.mentions,
    })
    if (!evidence) throw new ScriptStageError('no_evidence')
    ctx.trace.setEvidence(
      [
        { source: canonicalSource(job), url: job.canonicalUrl, title: job.title },
        ...(job.mentions ?? []).map((m) => ({
          source: m.source,
          url: m.url,
          title: m.title ?? null,
        })),
      ],
      evidence.chunks,
    )
    aborted()
    if (method !== 'lesson') {
      return storyStage(ctx, p, sdeps, method, evidence, deps.research.research)
    }

    const planned = await p.runPlan(sdeps, { item, evidence }, { style, requireText: true })
    aborted()
    const background = await p.runBackground(
      { research: tracedResearch(ctx, deps.research.research), log },
      { plan: planned.plan, item },
      BACKGROUND,
    )
    aborted()
    let facts: Awaited<ReturnType<ScriptPipeline['runFacts']>>
    try {
      facts = await p.runFacts(
        sdeps,
        {
          plan: planned.plan,
          newsDocs: newsDocuments(evidence),
          conceptDocs: background.background.documents,
        },
        { minFacts: MIN_FACTS, requireDocuments: true },
      )
    } catch (err) {
      if (!(err instanceof FactsGateError)) throw err
      log.warn({ rule: err.rule }, 'facts gate stopped the script stage')
      return gatedByFacts(err.rule, item.title)
    }
    if (facts.canned) throw new ScriptStageError('canned')
    ctx.trace.setPlan(facts.plan)
    ctx.trace.setLedger(facts.ledger)
    aborted()
    const hook = await p.runHook(
      sdeps,
      { plan: facts.plan, ledger: facts.ledger, angle: job.angle },
      { style: 'bold-claim', count: HOOK_CANDIDATES },
    )
    ctx.trace.setHook(hook.hook.chosen.text, hook.hook.chosen.strategy ?? null)
    aborted()
    const written = await p.runScript(
      sdeps,
      { plan: facts.plan, ledger: facts.ledger, hook: hook.hook },
      { limits: STUDIO_LIMITS, style },
    )
    aborted()
    const review = await p.reviewForProd(
      sdeps,
      { script: written.script, ledger: facts.ledger, plan: facts.plan, hook: hook.hook },
      { limits: STUDIO_LIMITS, warnings: facts.warnings },
    )

    const script = review.run.reviewed.script
    const ledger = facts.ledger
    const urls = new Map(ledger.documents.map((d) => [d.title.trim() || d.url, d.url]))
    const referenceLinks = referenceLinksFor(script, ledger)
    const result: ScriptResult = {
      script,
      references: referenceLinks.map(({ host, title }) => ({ host, title })),
      referenceLinks,
      urls,
      facts: factsText(ledger),
      end: { name: script.title, subtitle: subtitleOf(hook.hook.chosen.text) },
      gate: {
        ok: review.gate.ok,
        reasons: review.gate.reasons,
        warnings: review.gate.warnings,
      },
    }
    log.info(
      {
        scenes: script.scenes.length,
        facts: ledger.facts.length,
        gateOk: result.gate.ok,
        reasons: result.gate.reasons,
      },
      'script stage done',
    )
    return result
  }
}
