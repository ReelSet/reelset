import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  callsByStage,
  issuePaths,
  previewOf,
  promptPinsOf,
  runTraceSchema,
  traceApiPath,
  traceTotals,
  type TraceCall,
} from './run-trace'

const call = (seq: number, stage: string, usd = 0.01): TraceCall => ({
  seq,
  stage,
  role: 'planner',
  label: null,
  model: 'm',
  apiModel: null,
  systemSha: 'x',
  user: 'u',
  reply: 'r',
  error: null,
  prompts: [],
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
  usd,
  ms: 100,
  attempts: 1,
  stop: 'end_turn',
  at: 't',
})

describe('callsByStage', () => {
  it('groups neighbouring calls of one stage and keeps the order', () => {
    const groups = callsByStage([
      call(1, 'script'),
      call(2, 'script'),
      call(3, 'author'),
      call(4, 'script'),
    ])
    expect(groups.map((g) => [g.stage, g.calls.map((c) => c.seq)])).toEqual([
      ['script', [1, 2]],
      ['author', [3]],
      ['script', [4]],
    ])
  })
})

describe('traceTotals', () => {
  it('adds up calls, cost, tokens and time', () => {
    expect(traceTotals([call(1, 's', 0.5), call(2, 's', 0.25)])).toEqual({
      calls: 2,
      usd: 0.75,
      input: 20,
      output: 10,
      ms: 200,
    })
  })
})

describe('promptPinsOf', () => {
  it('keeps well-formed pins and drops the rest', () => {
    expect(
      promptPinsOf({
        prompts: [
          { slot: 's', name: 'n', version: 1, sha256: 'h' },
          { slot: 's', name: 'n' },
          'junk',
        ],
      }),
    ).toEqual([{ slot: 's', name: 'n', version: 1, sha256: 'h' }])
    expect(promptPinsOf(null)).toEqual([])
    expect(promptPinsOf({ prompts: 'x' })).toEqual([])
  })
})

describe('helpers', () => {
  it('clips a preview to one line', () => {
    expect(previewOf('a\n\n  b   c', 100)).toBe('a b c')
    expect(previewOf('x'.repeat(50), 10)).toHaveLength(10)
  })

  it('names the paths of schema problems and never the values', () => {
    const result = runTraceSchema.safeParse({ v: 1, jobId: 'SECRET-VALUE' })
    expect(result.success).toBe(false)
    if (!result.success) {
      const text = issuePaths(result.error)
      expect(text).toContain('itemId')
      expect(text).not.toContain('SECRET-VALUE')
    }
    expect(issuePaths(new z.ZodError([]))).toBe('')
  })

  it('points the API at the render id', () => {
    expect(traceApiPath('abc')).toBe('/api/admin/trace/abc')
  })
})
