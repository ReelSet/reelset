import type { ReelPipelineId } from '@reelset/core'
import { cfEnv, type QueueProducer } from '@/server/cf'

export type RenderJobMessage = { itemId: string; pipeline: ReelPipelineId; priority: true }
export type RenderQueue = (message: RenderJobMessage) => Promise<void>

/** Admin pushes to `render-jobs` through the Worker's queue producer binding; null without it. */
export function renderQueueFrom(binding: QueueProducer | undefined): RenderQueue | null {
  if (!binding) return null
  return (message) => binding.send(message, { contentType: 'json' })
}

export function renderQueue(): RenderQueue | null {
  return renderQueueFrom(cfEnv()?.RENDER_JOBS)
}
