import {
  CraftProfileError,
  SETTINGS,
  clearPipelinePause,
  craftProfileSchema,
  createCraftProfileDraft,
  getPipelinePause,
  getSetting,
  listLlmModels,
  resolveCraftProfile,
  setSetting,
  type CraftProfileConfig,
  type Database,
  type Logger,
  type PipelinePause,
  type ReelPipelineId,
  type ScriptMethod,
} from '@reelset/core'
import { sql } from 'kysely'
import {
  recipeSummary,
  versionLabel,
  type RecipeItem,
  describeRecipe,
} from '@/lib/admin/reel-version'
import {
  buildVersionConfig,
  builderInputSchema,
  estimateReelUsd,
  parseVersionLabel,
  scriptMethodOf,
  type BuilderModel,
  type TokenProfile,
} from '@/lib/admin/version-builder'
import type { CommandResult } from '@/server/admin/commands'
import {
  activateProfile,
  craftOverview,
  saveCraftSetting,
  type CraftOverview,
} from '@/server/admin/craft'

const CRAFT_PIPELINE = 'studio-craft' satisfies ReelPipelineId

export type VersionRow = CraftOverview['profiles'][number] & {
  summary: string | null
  recipe: RecipeItem[] | null
  perReelUsd: number | null
}

export type TodayStats = { reelsDone: number; spentUsd: number }

export type ReelVersionOverview = {
  overview: CraftOverview
  versions: VersionRow[]
  today: TodayStats
  /** Rough LLM cost of one reel under the live recipe, from last week's token use; null without data. */
  liveEstimateUsd: number | null
  pause: PipelinePause | null
}

async function loadConfigs(db: Database): Promise<Map<string, unknown>> {
  const rows = await db.selectFrom('craft_profile').select(['name', 'version', 'config']).execute()
  return new Map(rows.map((r) => [versionLabel(r.name, r.version), r.config]))
}

function withRecipe(profile: CraftOverview['profiles'][number], configs: Map<string, unknown>) {
  const parsed = craftProfileSchema.safeParse(
    configs.get(versionLabel(profile.name, profile.version)),
  )
  if (!parsed.success) return { ...profile, summary: null, recipe: null, perReelUsd: null }
  return {
    ...profile,
    summary: recipeSummary(parsed.data),
    recipe: describeRecipe(parsed.data),
    perReelUsd: parsed.data.budget.perReelUsd,
  }
}

// Same window and filter as the render worker's studioSpentTodayUsd, so the cap reads the same here.
async function studioSpentTodayUsd(db: Database): Promise<number> {
  const row = await db
    .selectFrom('spend_ledger')
    .select(sql<string>`coalesce(sum(cost_usd), 0)`.as('total'))
    .where('day', '=', sql<Date>`(now() at time zone 'utc')::date`)
    .where('category', '=', 'llm')
    .where(sql<boolean>`meta ->> 'pipeline' = ${CRAFT_PIPELINE}`)
    .executeTakeFirst()
  return Number(row?.total ?? 0)
}

async function craftReelsDoneToday(db: Database): Promise<number> {
  const row = await db
    .selectFrom('render')
    .select(sql<string>`count(*)`.as('total'))
    .where('pipeline', '=', CRAFT_PIPELINE)
    .where('status', '=', 'done')
    .where(
      'finished_at',
      '>=',
      sql<Date>`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`,
    )
    .executeTakeFirst()
  return Number(row?.total ?? 0)
}

/** Everything the Reel version tab shows: versions with plain-words recipes, plus today's craft numbers. */
export async function reelVersionOverview(db: Database, log: Logger): Promise<ReelVersionOverview> {
  const [overview, configs, spentUsd, reelsDone, tokens, models, pause] = await Promise.all([
    craftOverview(db, log),
    loadConfigs(db),
    studioSpentTodayUsd(db),
    craftReelsDoneToday(db),
    recentTokenProfile(db),
    builderModels(db),
    getPipelinePause(db, log),
  ])
  const { craftProfileName } = overview.settings
  const live = overview.profiles.find((p) => p.name === craftProfileName && p.status === 'active')
  const liveConfig = live
    ? craftProfileSchema.safeParse(configs.get(versionLabel(live.name, live.version)))
    : null
  return {
    overview,
    versions: overview.profiles.map((p) => withRecipe(p, configs)),
    today: { reelsDone, spentUsd },
    liveEstimateUsd: liveConfig?.success
      ? estimateReelUsd(liveConfig.data.roles, tokens, models)
      : null,
    pause,
  }
}

/** Activates a craft version and points new reels at it, so one click is enough from classic too. */
export async function activateReelVersion(
  db: Database,
  input: { name: unknown; version: unknown },
  log: Logger,
): Promise<CommandResult> {
  const l = log.child({ fn: 'activateReelVersion' })
  const activated = await activateProfile(db, input, l)
  if (!activated.ok) return activated

  const name = SETTINGS.craftProfileName.schema.parse(input.name)
  const [pipeline, profile] = await Promise.all([
    getSetting(db, SETTINGS.reelPipeline, l),
    getSetting(db, SETTINGS.craftProfileName, l),
  ])
  if (profile !== name) await setSetting(db, SETTINGS.craftProfileName, name, l)
  if (pipeline !== CRAFT_PIPELINE) await setSetting(db, SETTINGS.reelPipeline, CRAFT_PIPELINE, l)
  l.info({ profile: name }, 'reel version is live')
  return { ok: true, message: `${versionLabel(name, Number(input.version))} is live for new reels` }
}

const TOKEN_WINDOW_DAYS = 7

type TokenRow = {
  role: string | null
  input: string
  output: string
  cache_read: string
  cache_write: string
  reels: string
}

/** Average tokens per craft reel and role over the last week; estimated bookings carry no tokens. */
export async function recentTokenProfile(db: Database): Promise<TokenProfile> {
  const { rows } = await sql<TokenRow>`
    with recent as (
      select meta from spend_ledger
      where category = 'llm'
        and day >= (now() at time zone 'utc')::date - ${TOKEN_WINDOW_DAYS}::int
        and meta ->> 'pipeline' = ${CRAFT_PIPELINE}
        and meta ? 'inputTokens'
        and meta ? 'renderKey'
    )
    select meta ->> 'role' as role,
      coalesce(sum((meta ->> 'inputTokens')::numeric), 0) as input,
      coalesce(sum((meta ->> 'outputTokens')::numeric), 0) as output,
      coalesce(sum((meta ->> 'cacheReadTokens')::numeric), 0) as cache_read,
      coalesce(sum((meta ->> 'cacheWriteTokens')::numeric), 0) as cache_write,
      (select count(distinct meta ->> 'renderKey') from recent) as reels
    from recent
    group by meta ->> 'role'`.execute(db)
  const reels = Number(rows[0]?.reels ?? 0)
  const perRole: TokenProfile['perRole'] = {}
  if (reels === 0) return { reels, perRole }
  for (const r of rows) {
    if (!r.role) continue
    perRole[r.role] = {
      input: Number(r.input) / reels,
      output: Number(r.output) / reels,
      cacheRead: Number(r.cache_read) / reels,
      cacheWrite: Number(r.cache_write) / reels,
    }
  }
  return { reels, perRole }
}

async function builderModels(db: Database): Promise<Map<string, BuilderModel>> {
  const rows = await listLlmModels(db)
  return new Map(
    rows
      .filter((m) => m.enabled)
      .map((m) => [
        m.id,
        { id: m.id, price: m.price, direct: m.baseUrl === null, maxOutput: m.maxOutput },
      ]),
  )
}

export type BuilderBase = {
  label: string
  status: string
  roles: CraftProfileConfig['roles']
  scriptMethod: ScriptMethod
  voiceEngine: CraftProfileConfig['voice']['engine']
  perReelUsd: number
}

export type BuilderData = {
  bases: BuilderBase[]
  liveLabel: string | null
  models: BuilderModel[]
  tokens: TokenProfile
  dailyCapUsd: number
}

/** What the New version form needs: versions to start from, enabled models, recent token use. */
export async function versionBuilderData(db: Database, log: Logger): Promise<BuilderData> {
  const l = log.child({ fn: 'versionBuilderData' })
  const [rows, models, tokens, cap, profileName, pipeline] = await Promise.all([
    db
      .selectFrom('craft_profile')
      .select(['name', 'version', 'status', 'config'])
      .orderBy('name')
      .orderBy('version', 'desc')
      .execute(),
    builderModels(db),
    recentTokenProfile(db),
    getSetting(db, SETTINGS.studioDailySpendCapUsd, l),
    getSetting(db, SETTINGS.craftProfileName, l),
    getSetting(db, SETTINGS.reelPipeline, l),
  ])
  const bases = rows.flatMap((r): BuilderBase[] => {
    const parsed = craftProfileSchema.safeParse(r.config)
    if (!parsed.success) return []
    return [
      {
        label: versionLabel(r.name, r.version),
        status: r.status,
        roles: parsed.data.roles,
        scriptMethod: scriptMethodOf(parsed.data),
        voiceEngine: parsed.data.voice.engine,
        perReelUsd: parsed.data.budget.perReelUsd,
      },
    ]
  })
  const live = rows.find((r) => r.status === 'active' && r.name === profileName)
  l.info({ bases: bases.length, models: models.size, reels: tokens.reels }, 'builder data read')
  return {
    bases,
    liveLabel: live && pipeline === CRAFT_PIPELINE ? versionLabel(live.name, live.version) : null,
    models: [...models.values()],
    tokens,
    dailyCapUsd: cap,
  }
}

/** Saves the chosen recipe as the next version of the base's name, then activates it if asked. */
export async function createReelVersion(
  db: Database,
  raw: Record<string, unknown>,
  log: Logger,
): Promise<CommandResult> {
  const parsed = builderInputSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? 'Invalid version' }
  }
  const input = parsed.data
  const l = log.child({ fn: 'createReelVersion', base: input.base })
  const { name, version } = parseVersionLabel(input.base)
  const row = await db
    .selectFrom('craft_profile')
    .select('config')
    .where('name', '=', name)
    .where('version', '=', version)
    .executeTakeFirst()
  if (!row) return { ok: false, message: `${input.base} was not found` }
  const base = craftProfileSchema.safeParse(row.config)
  if (!base.success) return { ok: false, message: `${input.base} settings could not be read` }

  let config: CraftProfileConfig
  try {
    config = buildVersionConfig(base.data, input, await builderModels(db))
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Invalid version' }
  }
  const draft = await createCraftProfileDraft(db, name, config, l)
  const label = versionLabel(name, draft.version)
  l.info(
    {
      profile: label,
      script: input.script,
      writer: input.writer,
      helpers: input.helpers,
      voice: input.voice,
      perReelUsd: input.perReelUsd,
      then: input.then,
    },
    'reel version created',
  )

  if (input.then === 'activate') {
    const res = await activateReelVersion(db, { name, version: draft.version }, l)
    return res.ok
      ? { ok: true, message: `${label} is live for new reels` }
      : { ok: false, message: `${label} saved as a draft, not live: ${res.message}` }
  }
  try {
    await resolveCraftProfile(db, name, l, { version: draft.version })
  } catch (err) {
    if (err instanceof CraftProfileError) {
      return {
        ok: false,
        message: `${label} saved as a draft, but it cannot go live: ${err.message}`,
      }
    }
    throw err
  }
  return { ok: true, message: `${label} saved as a draft` }
}

/** Lifts a pause the pipeline set itself after a quota or billing error; the next run probes again. */
export async function resumePipeline(db: Database, log: Logger): Promise<CommandResult> {
  const cleared = await clearPipelinePause(db, log.child({ fn: 'resumePipeline' }))
  return cleared
    ? { ok: true, message: 'Pipeline resumed; the next run tries the paused stages again' }
    : { ok: true, message: 'The pipeline was not paused' }
}

/** Rollback switch: new reels use the old pipeline until a craft version is activated again. */
export async function switchToClassic(
  db: Database,
  input: { confirmed: boolean },
  log: Logger,
): Promise<CommandResult> {
  if (!input.confirmed) {
    return { ok: false, message: 'Tick the box to confirm the switch to Classic' }
  }
  const res = await saveCraftSetting(db, { name: 'reelPipeline', raw: 'classic' }, log)
  return res.ok ? { ok: true, message: 'New reels now use the Classic pipeline' } : res
}
