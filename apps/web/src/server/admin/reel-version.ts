import {
  SETTINGS,
  craftProfileSchema,
  getSetting,
  setSetting,
  type Database,
  type Logger,
  type ReelPipelineId,
} from '@reelset/core'
import { sql } from 'kysely'
import {
  recipeSummary,
  versionLabel,
  type RecipeItem,
  describeRecipe,
} from '@/lib/admin/reel-version'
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
}

export type TodayStats = { reelsDone: number; spentUsd: number }

export type ReelVersionOverview = {
  overview: CraftOverview
  versions: VersionRow[]
  today: TodayStats
}

async function loadConfigs(db: Database): Promise<Map<string, unknown>> {
  const rows = await db.selectFrom('craft_profile').select(['name', 'version', 'config']).execute()
  return new Map(rows.map((r) => [versionLabel(r.name, r.version), r.config]))
}

function withRecipe(profile: CraftOverview['profiles'][number], configs: Map<string, unknown>) {
  const parsed = craftProfileSchema.safeParse(
    configs.get(versionLabel(profile.name, profile.version)),
  )
  if (!parsed.success) return { ...profile, summary: null, recipe: null }
  return { ...profile, summary: recipeSummary(parsed.data), recipe: describeRecipe(parsed.data) }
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
  const [overview, configs, spentUsd, reelsDone] = await Promise.all([
    craftOverview(db, log),
    loadConfigs(db),
    studioSpentTodayUsd(db),
    craftReelsDoneToday(db),
  ])
  return {
    overview,
    versions: overview.profiles.map((p) => withRecipe(p, configs)),
    today: { reelsDone, spentUsd },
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
