import { createLogger } from '@reelset/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const log = createLogger({ app: 'test', level: 'silent' })
const BASE = 'line one\nline two\nline three'
const PROPOSED = 'line one\nline two, open on a number\nline three'

const core = vi.hoisted(() => ({
  getLearningReport: vi.fn(),
  getStudioPrompt: vi.fn(),
  setSetting: vi.fn(),
  decideSuggestion: vi.fn(),
  rollbackSuggestion: vi.fn(),
}))

vi.mock('@reelset/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@reelset/core')>()),
  ...core,
}))

const learning = await import('./learning')
const db = {} as never

beforeEach(() => {
  vi.clearAllMocks()
})

describe('lineDiff', () => {
  it('marks added and removed lines and keeps the rest', () => {
    expect(learning.lineDiff(BASE, PROPOSED)).toEqual([
      { op: 'same', text: 'line one' },
      { op: 'del', text: 'line two' },
      { op: 'add', text: 'line two, open on a number' },
      { op: 'same', text: 'line three' },
    ])
  })

  it('handles an empty side', () => {
    expect(learning.lineDiff('', 'a')).toEqual([{ op: 'add', text: 'a' }])
  })
})

describe('learningReportView', () => {
  it('loads the base text only for the suggestion targets and diffs it', async () => {
    core.getLearningReport.mockResolvedValue({
      id: 'r1',
      reels: { top: [{ itemId: 'i1', title: 'A repo', kind: 'repo', views: 900 }], bottom: [] },
      suggestions: [
        { id: 's1', promptName: 'studio.complex.hooks.system', baseVersion: 2, content: PROPOSED },
      ],
    })
    core.getStudioPrompt.mockResolvedValue({ content: BASE })
    const view = await learning.learningReportView(db, 'r1')
    expect(core.getStudioPrompt).toHaveBeenCalledTimes(1)
    expect(core.getStudioPrompt).toHaveBeenCalledWith(db, 'studio.complex.hooks.system', 2)
    expect(view!.suggestions[0]!.diff).toContainEqual({
      op: 'add',
      text: 'line two, open on a number',
    })
    expect(view!.reels.top[0]!.href).toMatch(/^\/r\/a-repo-/)
  })

  it('is null for an unknown report', async () => {
    core.getLearningReport.mockResolvedValue(null)
    expect(await learning.learningReportView(db, 'nope')).toBeNull()
  })
})

describe('requestLearningRun', () => {
  it('sets the run flag for the next hourly tick', async () => {
    const out = await learning.requestLearningRun(db, log)
    expect(core.setSetting).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ key: 'learning_run_requested' }),
      true,
      expect.anything(),
    )
    expect(out.ok).toBe(true)
  })
})
