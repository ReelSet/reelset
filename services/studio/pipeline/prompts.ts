/** Prompt rows by name. The text is data: it comes from the database or the Lab, never from code. */
export type PromptSet = Readonly<Record<string, string>>

export class MissingPromptError extends Error {
  constructor(readonly promptName: string) {
    super(`missing prompt: ${promptName}`)
    this.name = 'MissingPromptError'
  }
}

export class MissingPromptVarError extends Error {
  constructor(
    readonly promptName: string,
    readonly variable: string,
  ) {
    super(`prompt ${promptName} needs the variable ${variable}`)
    this.name = 'MissingPromptVarError'
  }
}

export type PromptVars = Readonly<Record<string, string | number>>

/** Every row the script pipeline reads and the variables each one takes. */
export const PROMPT_CATALOG = {
  'studio.plan.opening.news': [],
  'studio.plan.opening.educational': [],
  'studio.plan.body.news': [],
  'studio.plan.body.educational': [],
  'studio.plan.tail': [],
  'studio.plan.task': ['storyTitle', 'newsBlocks'],
  'studio.plan.retry': ['user', 'problems', 'evidence'],
  'studio.plan.nuanceProblem': [],

  'studio.facts.system': ['maxCandidates'],
  'studio.facts.task': ['planBlock', 'documents'],
  'studio.facts.retry': ['user'],

  'studio.hook.system': [
    'n',
    'style',
    'mix',
    'rank',
    'acronyms',
    'hypeWords',
    'addendum',
    'strategies',
  ],
  'studio.hook.addendum.educational': [],
  'studio.hook.mix.rest': ['count'],
  'studio.hook.rank.boldClaim': [],
  'studio.hook.rank.contradiction': [],
  'studio.hook.rank.auto': [],
  'studio.hook.task': ['n', 'bigQuestion', 'counterweight', 'names', 'ledgerClaims'],
  'studio.hook.names': ['names'],
  'studio.hook.angle': ['hook', 'summary'],
  'studio.hook.retry.auto': ['user', 'rejected', 'n'],
  'studio.hook.retry.styled': ['user', 'rejected', 'n', 'style', 'runnerUp'],

  'studio.script.head.news': ['seconds'],
  'studio.script.head.educational': ['seconds', 'target'],
  'studio.script.facts': [],
  'studio.script.beforeAfter.news': [],
  'studio.script.beforeAfter.educational': [],
  'studio.script.shape.news': [],
  'studio.script.shape.educational': ['target', 'seconds'],
  'studio.script.citations': [],
  'studio.script.markup': [
    'minScenes',
    'maxScenes',
    'minWords',
    'maxWords',
    'target',
    'seconds',
    'poses',
  ],
  'studio.script.example': [],
  'studio.script.output': [],
  'studio.script.task': [
    'bigQuestion',
    'runningExample',
    'reusedIdea',
    'comparison',
    'counterweight',
    'ladder',
    'newsFacts',
    'conceptFacts',
    'fixedHook',
  ],
  'studio.script.runningExample': ['value'],
  'studio.script.reusedIdea': ['value'],
  'studio.script.fixedHook': ['hookText', 'hookFactIds'],
  'studio.script.retry': ['user', 'problems', 'previous'],
  'studio.script.compactNote': [],

  'studio.critic.system': ['gradeLimit', 'hypeWords'],
  'studio.critic.addendum.educational': [],
  'studio.critic.rewrite.tail': [],
  'studio.critic.scoreTask': [
    'planAndLedger',
    'scriptView',
    'computed',
    'fixedHook',
    'userNote',
    'rubricCount',
    'rubricIds',
  ],
  'studio.critic.rewriteTask': [
    'planAndLedger',
    'scriptView',
    'scriptJson',
    'failing',
    'rejected',
    'fixedHook',
    'userNote',
    'targets',
    'minWords',
    'maxWords',
  ],
  'studio.critic.planAndLedger': [
    'addendum',
    'bigQuestion',
    'runningExample',
    'reusedIdea',
    'comparison',
    'counterweight',
    'ladder',
    'newsFacts',
    'conceptFacts',
  ],
  'studio.critic.runningExample': ['value'],
  'studio.critic.reusedIdea': ['value'],
  'studio.critic.scriptView': ['title', 'chapters', 'scenes', 'caption'],
  'studio.critic.fixedHook.score': ['hookText', 'hookFacts'],
  'studio.critic.fixedHook.rewrite': ['hookText', 'hookFacts'],
  'studio.critic.userNote': ['note'],
  'studio.critic.computedBlock': ['verdicts'],
  'studio.critic.rewriteRejected': ['problems'],
  'studio.critic.scoreRetry': ['base', 'problem'],

  'studio.story.format': ['minScenes', 'maxScenes', 'minWords', 'maxWords', 'seconds', 'poses'],
  'studio.story.source': ['n', 'title', 'url', 'text'],
  'studio.story.repair': ['task', 'previous', 'problems'],

  'studio.simple.system': [],
  'studio.simple.task': ['title', 'sources'],

  'studio.complex.angles.system': [],
  'studio.complex.angles.task': ['title', 'sources'],
  'studio.complex.hooks.system': [],
  'studio.complex.hooks.task': ['angle', 'sources'],
  'studio.complex.write.system': [],
  'studio.complex.write.task': ['hook', 'angle', 'sources'],
  'studio.complex.retention.system': [],
  'studio.complex.retention.task': ['script', 'sources'],
  'studio.complex.factcheck.system': [],
  'studio.complex.factcheck.task': ['script', 'sources'],
} as const satisfies Record<string, readonly string[]>

export type PromptName = keyof typeof PROMPT_CATALOG

export const ITEM_KINDS = ['repo', 'video', 'article', 'discussion'] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

/** One short guidance block per item kind, composed into the write step when its row exists. */
export const KIND_PROMPT_NAMES = {
  repo: 'studio.kind.repo',
  video: 'studio.kind.video',
  article: 'studio.kind.article',
  discussion: 'studio.kind.discussion',
} as const satisfies Record<ItemKind, string>

/** Known rows that a job may lack: never reported missing, never required by the payload check. */
export const OPTIONAL_PROMPT_CATALOG: Record<string, readonly string[]> = Object.fromEntries(
  Object.values(KIND_PROMPT_NAMES).map((name) => [name, []]),
)

const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g

export function renderPrompt(prompts: PromptSet, name: string, vars: PromptVars = {}): string {
  const text = Object.hasOwn(prompts, name) ? prompts[name] : undefined
  if (typeof text !== 'string') throw new MissingPromptError(name)
  return text.replace(PLACEHOLDER, (_all, key: string) => {
    const value = Object.hasOwn(vars, key) ? vars[key] : undefined
    if (value === undefined) throw new MissingPromptVarError(name, key)
    return String(value)
  })
}

/** The rows in order, joined as they are: the separators are part of the rows. */
export function renderPromptSet(
  prompts: PromptSet,
  names: readonly string[],
  vars: PromptVars = {},
): string {
  return names.map((name) => renderPrompt(prompts, name, vars)).join('')
}

export type PromptSetReport = {
  missing: string[]
  unknown: string[]
  badVars: { name: string; variable: string }[]
}

/** Compares a set with the catalog. Names and variables only, never text. */
export function checkPromptSet(prompts: PromptSet): PromptSetReport {
  const known = new Map<string, readonly string[]>([
    ...Object.entries(PROMPT_CATALOG),
    ...Object.entries(OPTIONAL_PROMPT_CATALOG),
  ])
  const missing = Object.keys(PROMPT_CATALOG).filter((name) => !Object.hasOwn(prompts, name))
  const unknown = Object.keys(prompts).filter((name) => !known.has(name))
  const badVars: PromptSetReport['badVars'] = []
  for (const [name, declared] of known) {
    const text = Object.hasOwn(prompts, name) ? prompts[name] : undefined
    if (typeof text !== 'string') continue
    const used = new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1] ?? ''))
    for (const variable of used) {
      if (!declared.includes(variable)) badVars.push({ name, variable })
    }
  }
  return { missing, unknown, badVars }
}
