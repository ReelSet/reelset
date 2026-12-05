import { z } from 'zod'

export const REEL_PIPELINE_IDS = ['classic', 'studio-craft'] as const
export type ReelPipelineId = (typeof REEL_PIPELINE_IDS)[number]

export type ReelPipelineDef = {
  id: ReelPipelineId
  label: string
  engine: 'skia' | 'craft'
}

export const REEL_PIPELINES: Record<ReelPipelineId, ReelPipelineDef> = {
  classic: { id: 'classic', label: 'Classic (Skia)', engine: 'skia' },
  'studio-craft': { id: 'studio-craft', label: 'Studio craft (Remotion)', engine: 'craft' },
}

export const DEFAULT_REEL_PIPELINE: ReelPipelineId = 'classic'

export const reelPipelineSchema = z.enum(REEL_PIPELINE_IDS)

export function parseReelPipeline(raw: unknown): ReelPipelineId {
  const parsed = reelPipelineSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`unknown reel pipeline: ${typeof raw === 'string' ? raw : typeof raw}`)
  }
  return parsed.data
}

export function isClassicPipeline(id: ReelPipelineId): boolean {
  return id === 'classic'
}
