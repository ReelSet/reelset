import pino from 'pino'
import { vi } from 'vitest'
import type { LlmReply, LlmRequest, StageDeps } from '../pipeline/deps'
import { fakePromptSet } from './fake-prompts'

export const reply = (value: unknown, costUsd = 0.01): LlmReply => ({
  text: typeof value === 'string' ? value : JSON.stringify(value),
  costUsd,
})

/** Deps with a scripted model: the last reply repeats. Records every request. */
export function fakeDeps(replies: (LlmReply | Error)[] = [], overrides: Partial<StageDeps> = {}) {
  const calls: LlmRequest[] = []
  const lines: { level: string; msg: string; obj: Record<string, unknown> }[] = []
  const stream = {
    write(chunk: string) {
      const { level, msg, ...obj } = JSON.parse(chunk) as Record<string, unknown>
      lines.push({ level: pino.levels.labels[Number(level)] ?? String(level), msg: String(msg), obj })
    },
  }
  const log = pino({ level: 'debug', base: { jobId: 'job-1' } }, stream)
  const deps: StageDeps = {
    llm: async (req) => {
      calls.push(req)
      const next = replies[Math.min(calls.length - 1, replies.length - 1)]
      if (!next) throw new Error('no scripted reply')
      if (next instanceof Error) throw next
      return next
    },
    prompts: fakePromptSet(),
    log,
    progress: vi.fn(),
    ...overrides,
  }
  return { deps, calls, lines }
}
