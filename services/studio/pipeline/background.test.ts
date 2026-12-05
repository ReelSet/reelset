import { describe, expect, it, vi } from 'vitest'
import { fakeDeps } from '../test/fake-deps'
import { fixturePlan } from '../test/fixtures'
import { cleanQueries, runBackground, topicTitle } from './background'
import type { ResearchReply, ResearchRequest } from './deps'

const plan = fixturePlan()
const reply = (over: Partial<ResearchReply> = {}): ResearchReply => ({
  documents: [{ url: 'https://nist.gov/a', title: 'A page', text: 'Body text of the page.' }],
  warnings: [],
  costUsd: 0.012,
  jobId: 'job-9',
  ...over,
})

function setup(result: ResearchReply | null) {
  const requests: ResearchRequest[] = []
  const research = vi.fn(async (req: ResearchRequest) => {
    requests.push(req)
    return result
  })
  const { deps, lines } = fakeDeps()
  return { requests, research, log: deps.log, lines }
}

describe('cleanQueries', () => {
  it('trims, dedupes case-insensitively, caps the count and the length', () => {
    const many = Array.from({ length: 12 }, (_, i) => `query number ${i}`)
    expect(cleanQueries(['  a   b ', 'A B', 'c'])).toEqual(['a b', 'c'])
    expect(cleanQueries(many)).toHaveLength(8)
    expect(cleanQueries(['x'.repeat(300)])[0]).toHaveLength(200)
  })

  it('throws for a missing or empty list', () => {
    expect(() => cleanQueries(undefined)).toThrow(/no conceptQueries list/)
    expect(() => cleanQueries(['', 5])).toThrow(/no conceptQueries to research/)
  })
})

describe('topicTitle', () => {
  it('is the distinct concept words of the queries, 200 characters at most', () => {
    expect(topicTitle(['how a lock works', 'lock and key explained'])).toBe('lock works explained')
    expect(topicTitle(['word '.repeat(300)]).length).toBeLessThanOrEqual(200)
  })
})

describe('runBackground', () => {
  it('sends the cleaned queries, the concept title and a clamped budget through the research function', async () => {
    const { requests, research, log } = setup(reply())
    const out = await runBackground(
      { research, log },
      { plan, item: { itemId: 'item-1', canonicalUrl: 'https://example.com/n' } },
      { maxPages: 99, dumpChars: 5 },
    )
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      itemId: 'item-1',
      canonicalUrl: 'https://example.com/n',
      queries: cleanQueries(plan.conceptQueries),
      budget: { maxUsd: 0.05, maxPages: 20, targetChars: 10000 },
    })
    expect(requests[0]!.budget.maxSearches).toBe(requests[0]!.queries.length)
    expect(requests[0]!.title).toBe(topicTitle(requests[0]!.queries))
    expect(out.ran).toBe(true)
    expect(out.background.documents).toEqual([
      { url: 'https://nist.gov/a', title: 'A page', text: 'Body text of the page.' },
    ])
    expect(out.costUsd).toBe(0.012)
    expect(out.jobId).toBe('job-9')
  })

  it('makes a stable item id and a placeholder url when there is no item', async () => {
    const first = setup(reply())
    const second = setup(reply())
    await runBackground({ research: first.research, log: first.log }, { plan }, { maxPages: 8, dumpChars: 120000 })
    await runBackground({ research: second.research, log: second.log }, { plan }, { maxPages: 8, dumpChars: 120000 })
    expect(first.requests[0]!.itemId).toMatch(/^studio-[0-9a-f]{12}$/)
    expect(first.requests[0]!.itemId).toBe(second.requests[0]!.itemId)
    expect(first.requests[0]!.canonicalUrl).toBe('https://studio.invalid/background')
  })

  it('returns no documents and ran false when the research function declines', async () => {
    const { research, log } = setup(null)
    const out = await runBackground({ research, log }, { plan }, { maxPages: 8, dumpChars: 120000 })
    expect(out.ran).toBe(false)
    expect(out.background.documents).toEqual([])
    expect(out.background.queries).toEqual(cleanQueries(plan.conceptQueries))
    expect(out.costUsd).toBe(0)
  })

  it('warns when no document comes back and keeps the service warnings', async () => {
    const { research, log } = setup(reply({ documents: [], warnings: ['one page failed'] }))
    const out = await runBackground({ research, log }, { plan }, { maxPages: 8, dumpChars: 120000 })
    expect(out.warnings).toEqual([
      'one page failed',
      'no documents came back, so the fact stage will have no concept facts to verify',
    ])
  })

  it('lets a research error through', async () => {
    const research = vi.fn(async () => {
      throw new Error('research service answered 503')
    })
    const { log } = setup(null)
    await expect(
      runBackground({ research, log }, { plan }, { maxPages: 8, dumpChars: 120000 }),
    ).rejects.toThrow('503')
  })

  it('logs counts and ids, not page text', async () => {
    const { research, log, lines } = setup(reply())
    await runBackground({ research, log }, { plan, item: { itemId: 'item-1' } }, { maxPages: 8, dumpChars: 120000 })
    expect(lines.find((l) => l.msg === 'background done')?.obj).toMatchObject({
      jobId: 'job-1',
      researchJobId: 'job-9',
      itemId: 'item-1',
      documents: 1,
    })
    expect(JSON.stringify(lines)).not.toContain('Body text of the page')
  })
})
