import { describe, expect, it } from 'vitest'
import { makeJob, row } from '../test/job-fixture'
import { parseJobPayload, scriptPromptSet, SAFE_ID } from './payload'

const ok = (raw: unknown) => {
  const out = parseJobPayload(raw)
  if (!out.ok) throw new Error(`expected a valid job: ${out.issues.join(', ')}`)
  return out.job
}
const issues = (raw: unknown) => {
  const out = parseJobPayload(raw)
  if (out.ok) throw new Error('expected an invalid job')
  return out.issues
}

describe('parseJobPayload', () => {
  it('accepts the full job', () => {
    const job = ok(makeJob())
    expect(job.jobId).toBe('job-1')
    expect(job.profileRef).toBe('craft-ds@1')
  })

  it('rejects unknown keys and bad shapes with paths only, never values', () => {
    const list = issues(makeJob({ extra: 'LEAK-ME-1234', title: 42 }))
    expect(list.join('\n')).toMatch(/title/)
    expect(list.join('\n')).not.toContain('LEAK-ME-1234')
  })

  it('is built on the shared contract: profileRef and scriptPrompts are required there', () => {
    const noRef = makeJob()
    delete noRef.profileRef
    expect(issues(noRef).join()).toMatch(/profileRef/)
    expect(issues(makeJob({ profileRef: 'craft-ds' })).join()).toMatch(/profileRef/)
    const noScript = makeJob()
    delete noScript.scriptPrompts
    expect(issues(noScript).join()).toMatch(/scriptPrompts/)
  })

  it('rejects a job id that is not a safe file name', () => {
    for (const bad of ['../x', 'a/b', '.hidden', 'a b', '']) {
      expect(issues(makeJob({ jobId: bad })).join()).toMatch(/jobId/)
    }
    expect(SAFE_ID.test('2026-12-05_item-9')).toBe(true)
  })

  it('rejects a model the profile needs but the job does not carry', () => {
    const job = makeJob()
    delete job.models['deepseek-flash']
    expect(issues(job).join()).toMatch(/model/)
  })

  it('rejects a kit version the box does not have', () => {
    const job = makeJob()
    job.profile.kit.version = 2
    expect(issues(job)).toContain('kit: version 2 is not supported')
  })

  it('rejects a missing craft prompt the author needs', () => {
    const job = makeJob()
    delete job.prompts.reelContext
    expect(issues(job)).toContain('prompts: reelContext is missing')
  })

  it('needs the reviewer prompt only when the profile reviews', () => {
    const job = makeJob()
    job.profile.roles.reviewer = job.profile.roles.writer
    job.profile.stages.review.rounds = 1
    expect(ok(job).profile.stages.review.rounds).toBe(1)
  })

  it('rejects a prompt whose text does not match its sha256', () => {
    const job = makeJob()
    job.prompts.system.content = 'something else'
    const list = issues(job)
    expect(list).toContain('prompts: system does not match its sha256')
    expect(list.join()).not.toContain('something else')
  })

  it('rejects script prompt rows that are missing or keyed by another name', () => {
    const job = makeJob()
    delete job.scriptPrompts['studio.plan.task']
    job.scriptPrompts['studio.plan.retry'] = row('studio.other')
    const list = issues(job)
    expect(list).toContain('scriptPrompts: studio.plan.task is missing')
    expect(list).toContain('scriptPrompts: studio.plan.retry has the name of another row')
  })
})

describe('scriptPromptSet', () => {
  it('maps row names to their text', () => {
    const job = ok(makeJob())
    const set = scriptPromptSet(job.scriptPrompts)
    expect(set['studio.plan.task']).toContain('studio.plan.task')
  })
})

describe('itemKind', () => {
  it('is optional and must be a known item kind', () => {
    expect(ok(makeJob()).itemKind).toBeUndefined()
    expect(ok(makeJob({ itemKind: 'repo' })).itemKind).toBe('repo')
    expect(issues(makeJob({ itemKind: 'foo' })).join()).toMatch(/itemKind/)
  })
})

