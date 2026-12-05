import { z } from 'zod'
import { plainNarration } from './text'

export const POSES = [
  'point',
  'one_up',
  'thumbs_up',
  'shrug',
  'both_thumbs',
  'head_hands',
  'stop',
  'think',
  'facepalm',
  'present',
  'fist',
  'point_viewer',
  'wave',
  'grimace',
  'glasses',
  'peace',
] as const

export const SCRIPT_LIMITS = { minScenes: 15, maxScenes: 19, minWords: 260, maxWords: 330 }
export type ScriptLimits = typeof SCRIPT_LIMITS

export const ScriptSchema = z.object({
  title: z.string(),
  chapters: z.array(z.string()).describe('5-7 short UPPERCASE chapter labels'),
  scenes: z.array(
    z.object({
      id: z.string().describe('lowercase [a-z][a-z0-9]*, one word'),
      theme: z.enum(['light', 'dark']),
      chapter: z.number().int().describe('0-based chapter index, -1 for intro and outro'),
      text: z.string().describe('narration with markup'),
    }),
  ),
  caption: z.string().describe('2-3 line Instagram caption with 3-5 hashtags'),
})
export type Script = z.infer<typeof ScriptSchema>

export function scriptProblems(s: Script, limits: ScriptLimits = SCRIPT_LIMITS): string[] {
  const p: string[] = []
  const n = s.scenes.length
  if (n < limits.minScenes || n > limits.maxScenes)
    p.push(`${n} scenes; need ${limits.minScenes}-${limits.maxScenes}`)
  const ids = s.scenes.map((x) => x.id)
  const bad = ids.filter((id) => !/^[a-z][a-z0-9]*$/.test(id))
  if (bad.length) p.push(`bad scene ids (lowercase letters/digits only): ${bad.join(', ')}`)
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (dup.length) p.push(`duplicate scene ids: ${dup.join(', ')}`)
  const words = s.scenes.reduce(
    (a, x) => a + plainNarration(x.text).split(' ').filter(Boolean).length,
    0,
  )
  if (words < limits.minWords || words > limits.maxWords)
    p.push(`${words} spoken words; need ${limits.minWords}-${limits.maxWords}`)
  const poses = s.scenes.flatMap((x) => [...x.text.matchAll(/@(\w+)/g)].map((m) => m[1]!))
  const unknown = [...new Set(poses.filter((x) => !(POSES as readonly string[]).includes(x)))]
  if (unknown.length) p.push(`unknown poses: ${unknown.join(', ')}`)
  const chapters = s.scenes.map((x) => x.chapter)
  if (chapters.some((c) => c < -1 || c >= s.chapters.length))
    p.push('a scene chapter index is out of range')
  if (s.scenes.some((x) => !plainNarration(x.text))) p.push('a scene has no narration')
  return p
}
