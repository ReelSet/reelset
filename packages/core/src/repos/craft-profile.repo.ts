import { sql } from 'kysely'
import type { Database } from '../db/client'
import {
  CRAFT_OPTIONAL_PROMPT_SLOTS,
  CRAFT_PROMPT_SLOTS,
  CRAFT_SLOT_KINDS,
  CRAFT_SUPPORTED_KIT_VERSIONS,
  CRAFT_VISION_ROLES,
  craftProfileSchema,
  parsePromptPin,
  promptSetHash,
  type CraftProfileConfig,
  type CraftRole,
  type PromptSlot,
  type ResolvedModel,
  type ResolvedPrompt,
  type ResolvedPrompts,
} from '../domain/craft-profile'
import { sha256Hex } from '../domain/hash'
import type { Logger } from '../lib/logger'
import { getLlmModels } from './llm-model.repo'
import { ScriptPromptCorruptError, resolveScriptPrompts } from './studio-prompt.repo'

export type CraftProfileFailure =
  | 'profile_missing'
  | 'profile_invalid'
  | 'kit_unsupported'
  | 'model_missing'
  | 'model_disabled'
  | 'model_not_vision'
  | 'prompt_missing'
  | 'prompt_corrupt'
  | 'prompt_kind_mismatch'

/** Messages carry names, versions and zod paths only; never prompt text or config values. */
export class CraftProfileError extends Error {
  constructor(
    readonly reason: CraftProfileFailure,
    detail: string,
  ) {
    super(`craft profile ${reason}: ${detail}`)
    this.name = 'CraftProfileError'
  }
}

export type ResolvedCraftProfile = {
  name: string
  version: number
  profile: CraftProfileConfig
  models: Record<string, ResolvedModel>
  prompts: ResolvedPrompts
  /** The script pipeline's rows (latest `studio.*` versions) by name. */
  scriptPrompts: Record<string, ResolvedPrompt>
  /** Covers the pinned craft prompts and the script rows. */
  promptSetHash: string
}

export type CraftProfileStatus = 'draft' | 'active' | 'archived'

export type CraftProfileMeta = {
  id: string
  name: string
  version: number
  status: CraftProfileStatus
  createdAt: Date
  activatedAt: Date | null
}

export type ResolveOptions = { version?: number }

export async function resolveCraftProfile(
  db: Database,
  name: string,
  log?: Logger,
  opts: ResolveOptions = {},
): Promise<ResolvedCraftProfile> {
  const l = log?.child({ profile: name })
  try {
    const out = await resolve(db, name, opts)
    l?.info(
      {
        profile: `${out.name}@${out.version}`,
        promptSet: out.promptSetHash,
        models: Object.keys(out.models),
      },
      'craft profile resolved',
    )
    return out
  } catch (err) {
    if (err instanceof CraftProfileError) {
      l?.warn({ reason: err.reason, detail: err.message }, 'craft profile did not resolve')
    }
    throw err
  }
}

async function resolve(
  db: Database,
  name: string,
  opts: ResolveOptions,
): Promise<ResolvedCraftProfile> {
  let query = db.selectFrom('craft_profile').select(['id', 'name', 'version', 'status', 'config'])
  query = query.where('name', '=', name)
  query =
    opts.version === undefined
      ? query.where('status', '=', 'active')
      : query.where('version', '=', opts.version)
  const row = await query.executeTakeFirst()
  if (!row) {
    throw new CraftProfileError(
      'profile_missing',
      opts.version === undefined ? `${name} has no active version` : `${name}@${opts.version}`,
    )
  }
  const label = `${row.name}@${row.version}`

  const parsed = craftProfileSchema.safeParse(row.config)
  if (!parsed.success) {
    const paths = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.code}`)
    throw new CraftProfileError('profile_invalid', `${label}: ${paths.slice(0, 5).join('; ')}`)
  }
  const profile = parsed.data

  if (!CRAFT_SUPPORTED_KIT_VERSIONS.includes(profile.kit.version)) {
    throw new CraftProfileError('kit_unsupported', `${label} needs kit ${profile.kit.version}`)
  }

  const roles = Object.entries(profile.roles) as [CraftRole, { model: string }][]
  const modelRows = await getLlmModels(db, [...new Set(roles.map(([, r]) => r.model))])
  const byId = new Map(modelRows.map((m) => [m.id, m]))
  const models: Record<string, ResolvedModel> = {}
  for (const [role, cfg] of roles) {
    const model = byId.get(cfg.model)
    if (!model) throw new CraftProfileError('model_missing', `${cfg.model} for role ${role}`)
    if (!model.enabled)
      throw new CraftProfileError('model_disabled', `${model.id} for role ${role}`)
    if (CRAFT_VISION_ROLES.includes(role) && !model.vision) {
      throw new CraftProfileError('model_not_vision', `${model.id} cannot serve role ${role}`)
    }
    const { enabled: _enabled, updatedAt: _updatedAt, ...card } = model
    models[model.id] = card
  }

  const pinned: PromptSlot[] = [
    ...CRAFT_PROMPT_SLOTS,
    ...CRAFT_OPTIONAL_PROMPT_SLOTS.filter((slot) => profile.prompts[slot] !== undefined),
  ]
  const pins = pinned.map((slot) => ({
    slot,
    ...parsePromptPin(profile.prompts[slot] as string),
  }))
  const promptRows = await db
    .selectFrom('studio_prompt')
    .select(['name', 'version', 'kind', 'content', 'sha256'])
    .where((eb) =>
      eb.or(pins.map((p) => eb.and([eb('name', '=', p.name), eb('version', '=', p.version)]))),
    )
    .execute()
  const prompts: Partial<Record<PromptSlot, ResolvedPrompt>> = {}
  for (const pin of pins) {
    const pinLabel = `${pin.slot} ${pin.name}@${pin.version}`
    const found = promptRows.find((r) => r.name === pin.name && r.version === pin.version)
    if (!found) throw new CraftProfileError('prompt_missing', pinLabel)
    if (found.kind !== CRAFT_SLOT_KINDS[pin.slot]) {
      throw new CraftProfileError('prompt_kind_mismatch', `${pinLabel} is ${found.kind}`)
    }
    if ((await sha256Hex(found.content)) !== found.sha256) {
      throw new CraftProfileError('prompt_corrupt', pinLabel)
    }
    prompts[pin.slot] = {
      name: found.name,
      version: found.version,
      sha256: found.sha256,
      content: found.content,
    }
  }

  let scriptPrompts: Record<string, ResolvedPrompt>
  try {
    scriptPrompts = await resolveScriptPrompts(db)
  } catch (err) {
    if (err instanceof ScriptPromptCorruptError) {
      throw new CraftProfileError('prompt_corrupt', err.label)
    }
    throw err
  }

  return {
    name: row.name,
    version: row.version,
    profile,
    models,
    prompts: prompts as ResolvedPrompts,
    scriptPrompts,
    promptSetHash: await promptSetHash({ ...prompts, ...scriptPrompts } as Record<
      string,
      ResolvedPrompt
    >),
  }
}

export async function createCraftProfileDraft(
  db: Database,
  name: string,
  config: CraftProfileConfig,
  log: Logger,
): Promise<{ id: string; name: string; version: number }> {
  const valid = craftProfileSchema.parse(config)
  const next = sql<number>`coalesce((select max(version) from craft_profile where name = ${name}), 0) + 1`
  const row = await db
    .insertInto('craft_profile')
    .values({ name, version: next, status: 'draft', config: JSON.stringify(valid) })
    .returning(['id', 'version'])
    .executeTakeFirstOrThrow()
  log.info({ profile: `${name}@${row.version}` }, 'craft profile draft created')
  return { id: row.id, name, version: row.version }
}

/** Archives the active version and activates this one together, so a name never has two active. */
export async function activateCraftProfile(
  db: Database,
  name: string,
  version: number,
  log: Logger,
): Promise<{ activated: boolean; archivedVersions: number[] }> {
  const result = await db.transaction().execute(async (trx) => {
    const target = await trx
      .selectFrom('craft_profile')
      .select(['id', 'status'])
      .where('name', '=', name)
      .where('version', '=', version)
      .forUpdate()
      .executeTakeFirst()
    if (!target) throw new CraftProfileError('profile_missing', `${name}@${version}`)
    if (target.status === 'active') return { activated: false, archivedVersions: [] }

    const archived = await trx
      .updateTable('craft_profile')
      .set({ status: 'archived' })
      .where('name', '=', name)
      .where('status', '=', 'active')
      .returning('version')
      .execute()
    await trx
      .updateTable('craft_profile')
      .set({ status: 'active', activated_at: sql`now()` })
      .where('id', '=', target.id)
      .execute()
    return { activated: true, archivedVersions: archived.map((r) => r.version) }
  })
  log.info(
    { profile: `${name}@${version}`, ...result },
    result.activated ? 'craft profile activated' : 'craft profile already active',
  )
  return result
}

export async function listCraftProfiles(db: Database, name?: string): Promise<CraftProfileMeta[]> {
  let query = db
    .selectFrom('craft_profile')
    .select(['id', 'name', 'version', 'status', 'created_at', 'activated_at'])
  if (name !== undefined) query = query.where('name', '=', name)
  const rows = await query.orderBy('name').orderBy('version', 'desc').execute()
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    version: r.version,
    status: r.status as CraftProfileStatus,
    createdAt: r.created_at as Date,
    activatedAt: (r.activated_at as Date | null) ?? null,
  }))
}
