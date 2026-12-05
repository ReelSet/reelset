import { planLine } from './plan'
import type { AuthorReel, PlannedScene, PromptVars, Word } from './types'

/** One line per sentence: "start word | start word | ...". */
export function wordClock(words: Word[]): string {
  const lines: string[] = []
  let line: string[] = []
  for (const [w, start] of words) {
    line.push(`${start.toFixed(2)} ${w}`)
    if (/[.?!]$/.test(w)) {
      lines.push(line.join(' | '))
      line = []
    }
  }
  if (line.length) lines.push(line.join(' | '))
  return lines.join('\n')
}

/** The reelContext row's variables: facts about this reel as plain data lines. */
export function reelContextVars(reel: AuthorReel): PromptVars {
  const images = reel.images
    .map((i) =>
      `- img('${i.key}'): ${i.kind}, ${i.w}x${i.h}, focus ${JSON.stringify(i.focus ?? [0.5, 0.5])}. ${i.about ?? ''}`.trimEnd(),
    )
    .join('\n')
  const clips = reel.clips
    .map((c) => `- ${c.key}: ${c.about} (${c.seconds} s, graded '${c.grade}')`)
    .join('\n')
  return {
    title: reel.title,
    sourceLabel: reel.sourceLabel,
    endCardAt: reel.endCardAt,
    wordClock: wordClock(reel.words),
    facts: reel.facts,
    images: images || '(none)',
    clips: clips || '(none)',
  }
}

export function sceneVars(s: PlannedScene, plan: PlannedScene[], words: Word[]): PromptVars {
  const i = plan.findIndex((p) => p.id === s.id)
  const spoken = words
    .filter(([, start]) => start >= s.t0 - 0.05 && start < s.t1)
    .map(([w, start]) => `${start.toFixed(2)} ${w}`)
  return {
    plan: plan.map(planLine).join('\n'),
    id: s.id,
    t0: s.t0.toFixed(2),
    t1: s.t1.toFixed(2),
    t0Exact: String(s.t0),
    t1Exact: String(s.t1),
    tone: s.tone,
    exitClause: s.exit ? ", exit 'up'" : '',
    exitProp: s.exit ? " exit: 'up'," : '',
    clipClause: s.clip ? `, b-roll ${s.clip}` : ', no b-roll',
    prevScene: i > 0 ? planLine(plan[i - 1]!) : 'none, this is the first scene',
    nextScene: i < plan.length - 1 ? planLine(plan[i + 1]!) : 'the end card',
    words: spoken.join(' | '),
  }
}
