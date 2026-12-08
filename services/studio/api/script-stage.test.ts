import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { MaxTokensError } from '../craft/engine/llm'
import { RecordingMeter } from '../craft/engine/report'
import { TraceCollector } from '../craft/engine/trace'
import type { StageCtx } from '../craft/engine/run'
import { slotPrompts } from '../craft/engine/author'
import type { LlmRequest } from '../pipeline/deps'
import { FactsGateError } from '../pipeline/facts'
import { fixtureHook, fixtureLedger, fixturePlan, fixtureScript } from '../test/fixtures'
import { makeJob } from '../test/job-fixture'
import { parseJobPayload } from './payload'
import { createScriptStage, llmFnFor, roleFor, type ScriptPipeline } from './script-stage'

const log = pino({ level: 'silent' })

function ctxFor(over: Partial<StageCtx> = {}, makeLlm?: StageCtx['makeLlm']): StageCtx {
  const parsed = parseJobPayload(makeJob())
  if (!parsed.ok) throw new Error(parsed.issues.join())
  const job = parsed.job
  return {
    job,
    jobDir: '/srv/studio/jobs/job-1',
    assets: { root: '/a', audio: '/a/audio', media: '/a/media', broll: '/a/broll' },
    log,
    meter: new RecordingMeter(1, job.models),
    trace: new TraceCollector({ job }),
    makeLlm:
      makeLlm ??
      (() => ({
        callRole: async () => ({
          text: 'x',
          usd: 0.01,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          stop: 'end_turn',
          attempts: 1,
        }),
      })),
    slots: slotPrompts(job.prompts),
    scriptPrompts: { 'studio.plan.task': 'row text' },
    signal: new AbortController().signal,
    ...over,
  }
}

function pipeline(order: string[], over: Partial<ScriptPipeline> = {}): ScriptPipeline {
  const ledger = fixtureLedger()
  const plan = fixturePlan()
  const hook = fixtureHook()
  const script = fixtureScript()
  return {
    runPlan: vi.fn(async () => {
      order.push('plan')
      return { plan } as never
    }),
    runBackground: vi.fn(async () => {
      order.push('background')
      return {
        background: {
          documents: [{ url: 'https://nist.gov/a', title: 'NIST', text: 'text' }],
          queries: ['q'],
        },
        ran: true,
        warnings: [],
        costUsd: 0,
        jobId: 'r-1',
        itemId: 'item-1',
        budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 8, targetChars: 120000 },
      } as never
    }),
    runFacts: vi.fn(async () => {
      order.push('facts')
      return { canned: false, ledger, plan, warnings: ['counterweight-dropped'] } as never
    }),
    runHook: vi.fn(async () => {
      order.push('hook')
      return { hook } as never
    }),
    runScript: vi.fn(async () => {
      order.push('script')
      return { script } as never
    }),
    reviewForProd: vi.fn(async () => {
      order.push('review')
      return {
        run: { reviewed: { script, scores: [], failed: [], rounds: 3 } },
        gate: { ok: true, reasons: [], warnings: ['grade-6'], citationProblems: 0 },
      } as never
    }),
    runStory: vi.fn(async (_deps, input) => {
      order.push(`story:${input.method}`)
      return {
        method: input.method,
        script,
        ledger,
        hook: 'The opening line. And more.',
        attempts: 1,
        costUsd: 0.01,
        warnings: ['story-length'],
        notes: { angle: { name: 'a' } },
      }
    }),
    ...over,
  }
}

const research = (
  evidence: unknown = { chunks: [{ id: 'c', source: 'news', text: 't' }], promptChunkIds: ['c'] },
) => ({
  research: vi.fn(),
  evidence: vi.fn(async () => evidence as never),
})

describe('roleFor', () => {
  it('sends the script and its rewrites to the writer and the rest to the planner', () => {
    expect(roleFor('studio.script')).toBe('writer')
    expect(roleFor('studio.critic.rewrite')).toBe('writer')
    expect(roleFor('studio.plan')).toBe('planner')
    expect(roleFor('studio.facts')).toBe('planner')
    expect(roleFor('studio.hook')).toBe('planner')
    expect(roleFor('studio.critic.score')).toBe('planner')
  })

  it('sends the story writes to the writer and the steering steps to the planner', () => {
    expect(roleFor('studio.simple')).toBe('writer')
    expect(roleFor('studio.complex.write')).toBe('writer')
    expect(roleFor('studio.complex.retention')).toBe('writer')
    expect(roleFor('studio.story.repair')).toBe('writer')
    expect(roleFor('studio.complex.angles')).toBe('planner')
    expect(roleFor('studio.complex.hooks')).toBe('planner')
    expect(roleFor('studio.complex.factcheck')).toBe('planner')
  })
})

describe('llmFnFor', () => {
  it('calls the role of the label with the request text and the request system', async () => {
    const seen: [string, string, string][] = []
    const ctx = ctxFor({}, (system) => ({
      callRole: async (role, content) => {
        seen.push([system, role, String(content)])
        return {
          text: 'answer',
          usd: 0.02,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          stop: 'end_turn',
          attempts: 1,
        }
      },
    }))
    const llm = llmFnFor(ctx)
    const req: LlmRequest = { system: 'sys A', user: 'user text', label: 'studio.script' }
    expect(await llm(req)).toEqual({ text: 'answer', costUsd: 0.02 })
    await llm({ system: 'sys B', user: 'u2', label: 'studio.plan' })
    expect(seen).toEqual([
      ['sys A', 'writer', 'user text'],
      ['sys B', 'planner', 'u2'],
    ])
  })

  it('tells the client which pipeline step each call belongs to', async () => {
    const labels: (string | undefined)[] = []
    const llm = llmFnFor(
      ctxFor({}, () => ({
        callRole: async (_role, _content, meta) => {
          labels.push(meta?.label)
          return {
            text: 'a',
            usd: 0,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            stop: 'end_turn',
            attempts: 1,
          }
        },
      })),
    )
    await llm({ system: 's', user: '1', label: 'studio.plan' })
    await llm({ system: 's', user: '2', label: 'studio.facts' })
    expect(labels).toEqual(['studio.plan', 'studio.facts'])
  })

  it('reuses the client for the same system text', async () => {
    const make = vi.fn(() => ({
      callRole: async () => ({
        text: 'a',
        usd: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        stop: 'end_turn',
        attempts: 1,
      }),
    }))
    const llm = llmFnFor(ctxFor({}, make))
    await llm({ system: 's', user: '1', label: 'studio.plan' })
    await llm({ system: 's', user: '2', label: 'studio.facts' })
    expect(make).toHaveBeenCalledTimes(1)
  })

  it('words an output-limit stop the way the pipeline retries it', async () => {
    const llm = llmFnFor(
      ctxFor({}, () => ({
        callRole: async () => {
          throw new MaxTokensError('writer', 1000)
        },
      })),
    )
    await expect(llm({ system: 's', user: 'u', label: 'studio.script' })).rejects.toThrow(
      /max_tokens/,
    )
  })
})

describe('createScriptStage script methods', () => {
  const storyEvidence = {
    chunks: [
      { id: 'item-1:story', source: 'news', text: 'saved item text' },
      {
        id: 'c1',
        source: 'news',
        label: 'article',
        sourceUrl: 'https://news.example/a',
        text: '[article, news.example] A story (source: https://news.example/a)\nbody',
      },
    ],
    promptChunkIds: [],
  }

  function withMethod(method: 'simple' | 'complex' | 'lesson' | undefined): StageCtx {
    const ctx = ctxFor()
    if (method) ctx.job.profile.script.method = method
    else delete ctx.job.profile.script.method
    return ctx
  }

  it.each(['simple', 'complex'] as const)(
    'the %s method writes from the scraped sources and skips the lesson pipeline',
    async (method) => {
      const order: string[] = []
      const p = pipeline(order)
      const ctx = withMethod(method)
      const out = await createScriptStage({ research: research(storyEvidence), pipeline: p })(ctx)
      expect(order).toEqual([`story:${method}`])
      const input = vi.mocked(p.runStory).mock.calls[0]![1]
      expect(input.docs.map((d) => d.url)).toEqual([
        'https://example.com/post',
        'https://news.example/a',
      ])
      expect(out.gate).toEqual({ ok: true, reasons: [], warnings: ['story-length'] })
      expect(out.end.subtitle).toBe('The opening line.')
      expect(out.facts).toContain('## News facts')
      expect(ctx.trace.build().hook).toEqual({
        chosen: 'The opening line. And more.',
        strategy: method,
      })
      expect(ctx.trace.build().plan).toEqual({ method, angle: { name: 'a' } })
    },
  )

  it('gives only the complex method an explain step backed by background research', async () => {
    const p = pipeline([])
    await createScriptStage({ research: research(storyEvidence), pipeline: p })(
      withMethod('simple'),
    )
    expect(vi.mocked(p.runStory).mock.calls[0]![1].explain).toBeUndefined()

    const q = pipeline([])
    await createScriptStage({ research: research(storyEvidence), pipeline: q })(
      withMethod('complex'),
    )
    const explain = vi.mocked(q.runStory).mock.calls[0]![1].explain
    expect(explain).toBeTypeOf('function')
    const docs = await explain!(['what is a compiler'])
    const [, input, opts] = vi.mocked(q.runBackground).mock.calls[0]!
    expect(input.plan.conceptQueries).toEqual(['what is a compiler'])
    expect(opts).toEqual({ maxPages: 4, dumpChars: 20_000 })
    expect(docs).toEqual([{ url: 'https://nist.gov/a', title: 'NIST', text: 'text' }])
  })

  it('passes the job item kind to the story writer, and nothing when the job has none', async () => {
    const ctx = withMethod('complex')
    ctx.job.itemKind = 'discussion'
    const p = pipeline([])
    await createScriptStage({ research: research(storyEvidence), pipeline: p })(ctx)
    expect(vi.mocked(p.runStory).mock.calls[0]![1].kind).toBe('discussion')

    const q = pipeline([])
    await createScriptStage({ research: research(storyEvidence), pipeline: q })(
      withMethod('simple'),
    )
    expect('kind' in vi.mocked(q.runStory).mock.calls[0]![1]).toBe(false)
  })

  it('keeps the lesson pipeline when the profile names no method', async () => {
    const order: string[] = []
    await createScriptStage({ research: research(), pipeline: pipeline(order) })(
      withMethod(undefined),
    )
    expect(order).toEqual(['plan', 'background', 'facts', 'hook', 'script', 'review'])
  })

  it('stops with no_evidence when there is no source to write from', async () => {
    const p = pipeline([])
    await expect(
      createScriptStage({ research: research({ chunks: [], promptChunkIds: [] }), pipeline: p })(
        withMethod('simple'),
      ),
    ).rejects.toThrow(/no_evidence/)
  })
})

describe('createScriptStage', () => {
  it('runs research, plan, background, facts, hook, script and the reviewed gate in order', async () => {
    const order: string[] = []
    const p = pipeline(order)
    const out = await createScriptStage({ research: research(), pipeline: p })(ctxFor())
    expect(order).toEqual(['plan', 'background', 'facts', 'hook', 'script', 'review'])
    expect(out.gate).toEqual({ ok: true, reasons: [], warnings: ['grade-6'] })
    expect(vi.mocked(p.reviewForProd).mock.calls[0]![2]).toMatchObject({
      warnings: ['counterweight-dropped'],
    })
  })

  it('uses the profile style and passes the item to the plan', async () => {
    const order: string[] = []
    const p = pipeline(order)
    await createScriptStage({ research: research(), pipeline: p })(ctxFor())
    const planCall = vi.mocked(p.runPlan).mock.calls[0]!
    expect(planCall[1].item).toEqual({
      itemId: 'item-1',
      title: 'A post about post-quantum keys',
      canonicalUrl: 'https://example.com/post',
    })
    expect(planCall[2]).toMatchObject({ style: 'educational', requireText: true })
    expect(vi.mocked(p.runScript).mock.calls[0]![2]).toMatchObject({ style: 'educational' })
    expect(vi.mocked(p.runFacts).mock.calls[0]![2]).toMatchObject({ requireDocuments: true })
    // the prompts the pipeline reads are the job's script rows by name
    expect(vi.mocked(p.runPlan).mock.calls[0]![0].prompts).toEqual({
      'studio.plan.task': 'row text',
    })
  })

  it('returns the reviewed script, the references with their urls and the facts as lines', async () => {
    const out = await createScriptStage({ research: research(), pipeline: pipeline([]) })(ctxFor())
    expect(out.script.title).toBe(fixtureScript().title)
    expect(out.references.length).toBeGreaterThan(0)
    expect(out.urls.size).toBeGreaterThan(0)
    expect(out.facts).toContain('[n1]')
    expect(out.end.name).toBe(fixtureScript().title)
    expect(out.end.subtitle.length).toBeGreaterThan(0)
    expect(out.end.subtitle.length).toBeLessThanOrEqual(100)
  })

  it('puts the research, the ledger, the plan and the hook in the trace', async () => {
    const ctx = ctxFor()
    ctx.job = {
      ...ctx.job,
      mentions: [{ source: 'hn' as const, url: 'https://news.ycombinator.com/item?id=1' }],
    }
    const p = pipeline([], {
      runBackground: vi.fn(async (deps: { research: (r: unknown) => Promise<unknown> }) => {
        await deps.research({
          itemId: 'item-1',
          title: 'T',
          canonicalUrl: 'https://example.com/post',
          queries: ['what is a lattice'],
          budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 8, targetChars: 1000 },
        })
        return { background: { documents: [], queries: [] } } as never
      }) as never,
    })
    const stage = {
      evidence: research().evidence,
      research: vi.fn(async () => ({
        documents: [{ url: 'https://nist.gov/a', title: 'NIST', text: 'page text' }],
        warnings: ['slow'],
        costUsd: 0.01,
        jobId: 'r-1',
      })),
    }
    await createScriptStage({ research: stage as never, pipeline: p })(ctx)
    const built = ctx.trace.build()
    expect(built.research.evidence.requested.map((r) => r.url)).toEqual([
      'https://example.com/post',
      'https://news.ycombinator.com/item?id=1',
    ])
    expect(built.research.evidence.chunks.map((c) => c.id)).toEqual(['c'])
    expect(built.research.background).toEqual([
      {
        queries: ['what is a lattice'],
        budget: { maxUsd: 0.05, maxSearches: 1, maxPages: 8, targetChars: 1000 },
        documents: [
          { url: 'https://nist.gov/a', title: 'NIST', kind: null, chars: 9, text: 'page text' },
        ],
        warnings: ['slow'],
        costUsd: 0.01,
        ok: true,
      },
    ])
    expect(built.research.ledger?.facts.length).toBe(fixtureLedger().facts.length)
    expect(built.plan).toEqual(fixturePlan())
    expect(built.hook?.chosen).toBe(fixtureHook().chosen.text)
  })

  it('hands the job mentions to the research with the item', async () => {
    const stage = research()
    const ctx = ctxFor()
    const mentions = [{ source: 'hn' as const, url: 'https://news.ycombinator.com/item?id=1' }]
    ctx.job = { ...ctx.job, mentions }
    await createScriptStage({ research: stage, pipeline: pipeline([]) })(ctx)
    expect(stage.evidence).toHaveBeenCalledWith(expect.objectContaining({ mentions }))
  })

  it('hands the ingest angle to the hook stage, and nothing when the job has none', async () => {
    const angle = {
      hook: 'One developer burned 76 percent in a day.',
      summary: 'Limits drain out of sight.',
    }
    const withAngle = pipeline([])
    const ctx = ctxFor()
    ctx.job = { ...ctx.job, angle }
    await createScriptStage({ research: research(), pipeline: withAngle })(ctx)
    expect(vi.mocked(withAngle.runHook).mock.calls[0]![1]).toMatchObject({ angle })

    const without = pipeline([])
    await createScriptStage({ research: research(), pipeline: without })(ctxFor())
    expect(vi.mocked(without.runHook).mock.calls[0]![1].angle).toBeUndefined()
  })

  it('lists the references with the url, host and kind of each cited page', async () => {
    const out = await createScriptStage({ research: research(), pipeline: pipeline([]) })(ctxFor())
    expect(out.referenceLinks.length).toBe(out.references.length)
    expect(out.referenceLinks[0]).toEqual({
      host: 'canned.example',
      title: 'Canned sample: NSA advisory on post-quantum cryptography',
      url: 'https://canned.example/news/nsa-advisory',
      kind: 'news',
    })
    expect(out.referenceLinks.map((r) => r.kind)).toContain('concept')
    expect(out.referenceLinks.map(({ host, title }) => ({ host, title }))).toEqual(out.references)
  })

  it('keeps each url when two cited pages share a title', async () => {
    const ledger = fixtureLedger()
    ledger.documents = ledger.documents.map((d) => ({ ...d, title: 'Same title' }))
    const p = pipeline([], {
      runFacts: vi.fn(async () => ({
        canned: false,
        ledger,
        plan: fixturePlan(),
        warnings: [],
      })) as never,
    })
    const out = await createScriptStage({ research: research(), pipeline: p })(ctxFor())
    const urls = out.referenceLinks.map((r) => r.url)
    expect(new Set(urls).size).toBe(urls.length)
    expect(out.referenceLinks.every((r) => r.title === 'Same title')).toBe(true)
  })

  it('carries a failed gate with its reasons', async () => {
    const script = fixtureScript()
    const p = pipeline([], {
      reviewForProd: vi.fn(async () => ({
        run: { reviewed: { script, scores: [], failed: [], rounds: 3 } },
        gate: {
          ok: false,
          reasons: ['claims-match-facts', 'citations'],
          warnings: [],
          citationProblems: 2,
        },
      })) as never,
    })
    const out = await createScriptStage({ research: research(), pipeline: p })(ctxFor())
    expect(out.gate.ok).toBe(false)
    expect(out.gate.reasons).toEqual(['claims-match-facts', 'citations'])
  })

  it.each(['thin_ledger', 'no_concept_fact', 'counterweight_not_verified'] as const)(
    'gates the job with facts:%s when the facts gate refuses the ledger',
    async (rule) => {
      const order: string[] = []
      const p = pipeline(order, {
        runFacts: vi.fn(async () => {
          throw new FactsGateError(rule, 'counterweight not verified: SECRET-CLAIM-TEXT')
        }),
      })
      const out = await createScriptStage({ research: research(), pipeline: p })(ctxFor())
      expect(out.gate).toEqual({ ok: false, reasons: [`facts:${rule}`], warnings: [] })
      expect(JSON.stringify(out.gate)).not.toContain('SECRET-CLAIM-TEXT')
      expect(order).toEqual(['plan', 'background'])
      expect(p.runHook).not.toHaveBeenCalled()
    },
  )

  it('still throws on a facts failure that is not the gate', async () => {
    const p = pipeline([], {
      runFacts: vi.fn(async () => {
        throw new Error('the model fell over')
      }),
    })
    await expect(
      createScriptStage({ research: research(), pipeline: p })(ctxFor()),
    ).rejects.toThrow(/fell over/)
  })

  it('fails when there is nothing to plan from, and on canned answers', async () => {
    const stage = createScriptStage({ research: research(null), pipeline: pipeline([]) })
    await expect(stage(ctxFor())).rejects.toMatchObject({ code: 'no_evidence' })
    const canned = pipeline([], { runFacts: vi.fn(async () => ({ canned: true })) as never })
    await expect(
      createScriptStage({ research: research(), pipeline: canned })(ctxFor()),
    ).rejects.toMatchObject({ code: 'canned' })
  })

  it('stops at an abort between the model stages', async () => {
    const controller = new AbortController()
    const order: string[] = []
    const p = pipeline(order, {
      runPlan: vi.fn(async () => {
        order.push('plan')
        controller.abort()
        return { plan: fixturePlan() } as never
      }),
    })
    await expect(
      createScriptStage({ research: research(), pipeline: p })(
        ctxFor({ signal: controller.signal }),
      ),
    ).rejects.toThrow(/aborted/)
    expect(order).toEqual(['plan'])
  })
})
