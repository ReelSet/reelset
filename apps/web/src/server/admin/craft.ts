import {
  CraftProfileError,
  ItemStatus,
  REEL_PIPELINES,
  REEL_PIPELINE_IDS,
  SETTINGS,
  activateCraftProfile,
  errorFields,
  getSetting,
  listCraftProfiles,
  listLlmModels,
  listStudioPrompts,
  reelPipelineSchema,
  resolveCraftProfile,
  setLlmModelEnabled,
  setSetting,
  StaleTransitionError,
  transitionItem,
  type Database,
  type Logger,
  type ModelPrice,
  type ReelPipelineId,
  type SettingDef,
} from '@reelset/core'
import { z } from 'zod'
import type { RenderPipelineView, RenderVersionOption } from '@/lib/admin/drawer-types'
import { RENDER_RETRY_STAGE } from '@/lib/admin/retry'
import { parseSettingInput, settingFields } from '@/lib/admin/settings-form'
import type { CommandResult } from '@/server/admin/commands'
import type { RenderQueue } from '@/server/admin/render-queue'

export const CRAFT_SETTING_NAMES = [
  'reelPipeline',
  'craftProfileName',
  'studioDailySpendCapUsd',
] as const
export type CraftSettingName = (typeof CRAFT_SETTING_NAMES)[number]

// A typo guard, not a policy: the daily cap value itself is the owner's call.
export const STUDIO_DAILY_CAP_MAX_USD = 100

export const RENDERABLE_STATUSES = ['embedded', 'voiced', 'rendered'] as const
// A failed item can be rendered again when it failed at the render stage (it has a render row).
export const RERENDERABLE_FAILED_STATUS = 'failed'

const profileNameSchema = SETTINGS.craftProfileName.schema
const versionSchema = z.number().int().min(1)

export function isCraftSettingName(name: unknown): name is CraftSettingName {
  return (CRAFT_SETTING_NAMES as readonly unknown[]).includes(name)
}

function refusal(label: string, err: CraftProfileError): CommandResult {
  return { ok: false, message: `${label}: ${err.message}` }
}

/** Resolves a profile; a broken one comes back as a refusal with the named reason. */
async function resolveOrRefuse(
  db: Database,
  name: string,
  label: string,
  log: Logger,
  opts?: { version: number },
): Promise<CommandResult | null> {
  try {
    if (opts) await resolveCraftProfile(db, name, log, opts)
    else await resolveCraftProfile(db, name, log)
    return null
  } catch (err) {
    if (err instanceof CraftProfileError) return refusal(label, err)
    throw err
  }
}

export async function saveCraftSetting(
  db: Database,
  input: { name: unknown; raw: unknown },
  log: Logger,
): Promise<CommandResult> {
  if (!isCraftSettingName(input.name)) return { ok: false, message: 'Unknown craft setting' }
  const field = settingFields().find((f) => f.name === input.name)
  if (!field) return { ok: false, message: 'Unknown craft setting' }
  const key = field.def.key
  const l = log.child({ fn: 'saveCraftSetting', key })

  const parsed = parseSettingInput(field, input.raw)
  if (!parsed.ok) {
    l.info({ error: parsed.error }, 'craft setting rejected')
    return { ok: false, message: `${key}: ${parsed.error}` }
  }

  if (input.name === 'studioDailySpendCapUsd') {
    const cap = parsed.value as number
    if (cap > STUDIO_DAILY_CAP_MAX_USD) {
      return { ok: false, message: `${key}: at most $${STUDIO_DAILY_CAP_MAX_USD} a day` }
    }
  }

  if (input.name === 'reelPipeline' && parsed.value !== 'classic') {
    const name = await getSetting(db, SETTINGS.craftProfileName, l)
    const bad = await resolveOrRefuse(db, name, `${key} not changed, profile ${name}`, l)
    if (bad) {
      l.warn({ pipeline: parsed.value, profile: name }, 'pipeline switch refused')
      return bad
    }
  }

  if (input.name === 'craftProfileName') {
    const name = parsed.value as string
    const bad = await resolveOrRefuse(db, name, `${key} not changed, profile ${name}`, l)
    if (bad) {
      l.warn({ profile: name }, 'profile name change refused')
      return bad
    }
  }

  await setSetting(db, field.def as SettingDef<unknown>, parsed.value, l)
  l.info({ value: parsed.value }, 'craft setting saved')
  return { ok: true, message: `${key} saved` }
}

const VERSION_ERROR = 'Invalid profile version'

export async function activateProfile(
  db: Database,
  input: { name: unknown; version: unknown },
  log: Logger,
): Promise<CommandResult> {
  const name = profileNameSchema.safeParse(input.name)
  const version = versionSchema.safeParse(input.version)
  if (!name.success || !version.success) return { ok: false, message: VERSION_ERROR }
  const label = `${name.data}@${version.data}`
  const l = log.child({ fn: 'activateProfile', profile: label })

  const bad = await resolveOrRefuse(db, name.data, `${label} not activated`, l, {
    version: version.data,
  })
  if (bad) {
    l.warn({ message: bad.message }, 'profile activation refused')
    return bad
  }
  try {
    const res = await activateCraftProfile(db, name.data, version.data, l)
    return {
      ok: true,
      message: res.activated ? `${label} is now active` : `${label} is already active`,
    }
  } catch (err) {
    if (err instanceof CraftProfileError) return refusal(`${label} not activated`, err)
    throw err
  }
}

/** Activates the newest archived version below the active one, validated like any activation. */
export async function rollbackProfile(
  db: Database,
  input: { name: unknown },
  log: Logger,
): Promise<CommandResult> {
  const name = profileNameSchema.safeParse(input.name)
  if (!name.success) return { ok: false, message: 'Invalid profile name' }
  const l = log.child({ fn: 'rollbackProfile', profile: name.data })
  const versions = await listCraftProfiles(db, name.data)
  const active = versions.find((v) => v.status === 'active')
  if (!active) return { ok: false, message: `${name.data} has no active version to roll back` }
  const previous = previousArchived(versions, active.version)
  if (previous === null) {
    return { ok: false, message: `${name.data}@${active.version} has no earlier archived version` }
  }
  l.info({ from: active.version, to: previous }, 'profile rollback requested')
  const res = await activateProfile(db, { name: name.data, version: previous }, l)
  return res.ok ? { ok: true, message: `Rolled back to ${name.data}@${previous}` } : res
}

function previousArchived(
  versions: readonly { version: number; status: string }[],
  activeVersion: number,
): number | null {
  const older = versions
    .filter((v) => v.status === 'archived' && v.version < activeVersion)
    .map((v) => v.version)
  return older.length ? Math.max(...older) : null
}

export async function setModelEnabled(
  db: Database,
  input: { id: unknown; enabled: boolean },
  log: Logger,
): Promise<CommandResult> {
  const id = z.string().min(1).max(64).safeParse(input.id)
  if (!id.success) return { ok: false, message: 'Invalid model id' }
  const l = log.child({ fn: 'setModelEnabled', model: id.data })
  const changed = await setLlmModelEnabled(db, id.data, input.enabled, l)
  if (!changed) return { ok: false, message: 'Model not found' }
  if (input.enabled) return { ok: true, message: `${id.data} enabled` }
  const users = await activeProfilesUsing(db, id.data)
  if (users.length === 0) return { ok: true, message: `${id.data} disabled` }
  l.warn({ profiles: users }, 'disabled a model used by active profiles')
  return {
    ok: true,
    message: `${id.data} disabled; ${users.join(', ')} cannot resolve, so craft reels wait (nothing renders as classic) until it is enabled`,
  }
}

async function activeProfilesUsing(db: Database, modelId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('craft_profile')
    .select(['name', 'version', 'config'])
    .where('status', '=', 'active')
    .execute()
  return rows
    .filter((row) => {
      const roles = (row.config as { roles?: Record<string, { model?: unknown }> } | null)?.roles
      return Object.values(roles ?? {}).some((r) => r?.model === modelId)
    })
    .map((row) => `${row.name}@${row.version}`)
}

/**
 * Moves an item that failed at the render stage back to embedded and marks it as queued, so the
 * explicit message sent next is the only one that renders it (the reconciler skips queued items).
 */
async function reopenFailedItem(
  db: Database,
  itemId: string,
  pipeline: ReelPipelineId,
  log: Logger,
): Promise<CommandResult | null> {
  const render = await db
    .selectFrom('render')
    .select('id')
    .where('item_id', '=', itemId)
    .limit(1)
    .executeTakeFirst()
  if (!render) {
    return {
      ok: false,
      message: 'Item failed before it reached rendering; retry it from its stage',
    }
  }
  try {
    await db.transaction().execute(async (trx) => {
      await transitionItem(
        trx,
        {
          itemId,
          from: ItemStatus.failed,
          to: RENDER_RETRY_STAGE,
          meta: { adminRender: true, pipeline },
        },
        log,
      )
      await trx
        .updateTable('item')
        .set({ queued_at: new Date(), attempts: 0 })
        .where('id', '=', itemId)
        .execute()
    })
  } catch (err) {
    if (err instanceof StaleTransitionError) {
      return { ok: false, message: 'Item is no longer in failed status' }
    }
    throw err
  }
  return null
}

export async function renderWithVersion(
  db: Database,
  enqueue: RenderQueue | null,
  input: { itemId: string; pipeline: unknown },
  log: Logger,
): Promise<CommandResult> {
  const pipeline = reelPipelineSchema.safeParse(input.pipeline)
  if (!pipeline.success) return { ok: false, message: 'Unknown render version' }
  const id: ReelPipelineId = pipeline.data
  const l = log.child({ fn: 'renderWithVersion', itemId: input.itemId, pipeline: id })

  const item = await db
    .selectFrom('item')
    .select(['id', 'status'])
    .where('id', '=', input.itemId)
    .executeTakeFirst()
  if (!item) return { ok: false, message: 'Item not found' }
  const failed = item.status === RERENDERABLE_FAILED_STATUS
  if (!failed && !(RENDERABLE_STATUSES as readonly string[]).includes(item.status)) {
    return {
      ok: false,
      message: `Item is ${item.status}; only ${RENDERABLE_STATUSES.join(', ')} items can be rendered`,
    }
  }

  if (id !== 'classic') {
    const name = await getSetting(db, SETTINGS.craftProfileName, l)
    const bad = await resolveOrRefuse(db, name, `Not queued, profile ${name}`, l)
    if (bad) {
      l.warn({ profile: name }, 'render with version refused')
      return bad
    }
  }
  if (!enqueue) {
    return { ok: false, message: 'Render queue is not configured (RENDER_JOBS binding)' }
  }
  if (failed) {
    const refused = await reopenFailedItem(db, input.itemId, id, l)
    if (refused) return refused
  }
  try {
    await enqueue({ itemId: input.itemId, pipeline: id, priority: true })
  } catch (err) {
    l.error(errorFields(err), 'render enqueue failed')
    if (failed) {
      await db
        .updateTable('item')
        .set({ queued_at: null })
        .where('id', '=', input.itemId)
        .where('status', '=', ItemStatus.embedded)
        .execute()
      return {
        ok: false,
        message:
          'Could not reach the render queue; the item is back in embedded and the reconciler will queue it',
      }
    }
    return { ok: false, message: 'Could not reach the render queue' }
  }
  l.info({ reopened: failed }, 'render queued by admin')
  return {
    ok: true,
    message: `Queued a ${REEL_PIPELINES[id].label} render${failed ? '; the failed item moved back to embedded' : ''}`,
  }
}

export function renderVersionOptions(): RenderVersionOption[] {
  return REEL_PIPELINE_IDS.map((id) => ({ id, label: REEL_PIPELINES[id].label }))
}

export type CraftOverview = {
  settings: {
    reelPipeline: ReelPipelineId
    craftProfileName: string
    studioDailySpendCapUsd: number
  }
  pipelines: { id: ReelPipelineId; label: string; engine: string }[]
  profiles: {
    name: string
    version: number
    status: string
    createdAt: string
    activatedAt: string | null
    rollbackTo: number | null
  }[]
  models: {
    id: string
    provider: string
    apiModel: string
    price: ModelPrice
    vision: boolean
    maxOutput: number
    enabled: boolean
    updatedAt: string
  }[]
  prompts: { name: string; version: number; kind: string; sha256: string; createdAt: string }[]
}

/** Names, versions, hashes, prices and dates only: no prompt text, no key names. */
export async function craftOverview(db: Database, log: Logger): Promise<CraftOverview> {
  const l = log.child({ fn: 'craftOverview' })
  const [reelPipeline, craftProfileName, studioDailySpendCapUsd, profiles, models, prompts] =
    await Promise.all([
      getSetting(db, SETTINGS.reelPipeline, l),
      getSetting(db, SETTINGS.craftProfileName, l),
      getSetting(db, SETTINGS.studioDailySpendCapUsd, l),
      listCraftProfiles(db),
      listLlmModels(db),
      listStudioPrompts(db),
    ])
  const activeByName = new Map(
    profiles.filter((p) => p.status === 'active').map((p) => [p.name, p]),
  )
  return {
    settings: { reelPipeline, craftProfileName, studioDailySpendCapUsd },
    pipelines: REEL_PIPELINE_IDS.map((id) => ({
      id,
      label: REEL_PIPELINES[id].label,
      engine: REEL_PIPELINES[id].engine,
    })),
    profiles: profiles.map((p) => ({
      name: p.name,
      version: p.version,
      status: p.status,
      createdAt: p.createdAt.toISOString(),
      activatedAt: p.activatedAt ? p.activatedAt.toISOString() : null,
      rollbackTo:
        activeByName.get(p.name)?.version === p.version
          ? previousArchived(
              profiles.filter((v) => v.name === p.name),
              p.version,
            )
          : null,
    })),
    models: models.map((m) => ({
      id: m.id,
      provider: m.provider,
      apiModel: m.apiModel,
      price: m.price,
      vision: m.vision,
      maxOutput: m.maxOutput,
      enabled: m.enabled,
      updatedAt: m.updatedAt.toISOString(),
    })),
    prompts: prompts.map((p) => ({
      name: p.name,
      version: p.version,
      kind: p.kind,
      sha256: p.sha256,
      createdAt: p.createdAt.toISOString(),
    })),
  }
}

const text = z.string().transform((v) => v.slice(0, 300))
const attemptSchema = z.object({
  n: z.number().int().min(1),
  reason: text,
  reasons: z.array(text).catch([]).default([]),
})

const metaSchema = z.object({
  profile: z.string().max(130).nullable().catch(null),
  promptSet: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .catch(null),
  kitVersion: z.number().int().positive().nullable().catch(null),
  costUsd: z.number().min(0).nullable().catch(null),
  fallback: z
    .object({ reason: text, reasons: z.array(text).catch([]).default([]) })
    .nullable()
    .catch(null),
  attempts: z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((list) =>
      list.flatMap((entry) => {
        const parsed = attemptSchema.safeParse(entry)
        return parsed.success ? [parsed.data] : []
      }),
    ),
  waiting: z
    .object({ reason: text, until: z.string().max(40) })
    .nullable()
    .catch(null),
  fellBackFrom: z.string().max(60).nullable().catch(null),
  reason: text.nullable().catch(null),
  fallbacks: z
    .array(z.object({ sceneId: text, reason: text }))
    .catch([])
    .default([]),
  gateReasons: z.array(text).catch([]).default([]),
  warnings: z.array(text).catch([]).default([]),
  pexelsCredits: z
    .array(z.object({ creator: text, creatorUrl: z.string(), pageUrl: z.string() }))
    .catch([])
    .default([]),
})

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

function fellBack(parsed: z.infer<typeof metaSchema>): RenderPipelineView['fellBack'] {
  if (parsed.fallback) return { reason: parsed.fallback.reason, reasons: parsed.fallback.reasons }
  if (parsed.fellBackFrom && parsed.reason) return { reason: parsed.reason, reasons: [] }
  return null
}

/** Whitelist projection of render.pipeline_meta: unknown keys (and anything prompt-like) never pass. */
export function toRenderPipelineView(pipeline: string | null, meta: unknown): RenderPipelineView {
  const id = pipeline ?? 'classic'
  const label = Object.hasOwn(REEL_PIPELINES, id) ? REEL_PIPELINES[id as ReelPipelineId].label : id
  const parsed = metaSchema.parse(meta && typeof meta === 'object' ? meta : {})
  return {
    pipeline: id,
    label,
    profile: parsed.profile ?? null,
    promptSet: parsed.promptSet ?? null,
    kitVersion: parsed.kitVersion ?? null,
    totalUsd: parsed.costUsd ?? null,
    fellBack: fellBack(parsed),
    attempts: parsed.attempts,
    waiting: parsed.waiting,
    fallbacks: parsed.fallbacks,
    gateReasons: parsed.gateReasons,
    warnings: parsed.warnings,
    pexelsCredits: parsed.pexelsCredits.filter((c) => isHttps(c.creatorUrl) && isHttps(c.pageUrl)),
  }
}
