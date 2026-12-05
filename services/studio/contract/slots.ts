// No imports: the render worker bundles this file, so it must stay free of zod.
export const PROMPT_SLOTS = [
  'system',
  'guide',
  'examples',
  'planTask',
  'sceneTask',
  'fixTask',
  'reviewTask',
  'imageCaptionTask',
] as const
export const OPTIONAL_PROMPT_SLOTS = [
  'reelContext',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
] as const
export type PromptSlot = (typeof PROMPT_SLOTS)[number] | (typeof OPTIONAL_PROMPT_SLOTS)[number]

/** What the author stage reads; the profile pins all of them. */
export const AUTHOR_PROMPT_SLOTS = [
  'system',
  'guide',
  'examples',
  'reelContext',
  'planTask',
  'sceneTask',
  'fixTask',
  'planFeedbackInvalid',
  'planFeedbackNotJson',
] as const satisfies readonly PromptSlot[]
