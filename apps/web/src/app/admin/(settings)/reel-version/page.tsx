import type { PipelinePause } from '@reelset/core'
import { resumePipelineAction } from './actions'
import { LiveVersionCard } from '@/components/admin/reel-version/LiveVersionCard'
import { VersionList } from '@/components/admin/reel-version/VersionList'
import { ModelsTable, PromptsTable } from '@/components/admin/craft/CraftTables'
import { SettingRows } from '@/components/admin/settings/SettingRows'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { button } from '@/components/admin/primitives'
import { Disclosure, Flash, Section, Toolbar } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { settingFields } from '@/lib/admin/settings-form'
import { formatInZone, zoneHint } from '@/lib/time/zone'
import { assertAdmin } from '@/server/admin/guard'
import { currentSettings } from '@/server/admin/queries'
import { reelVersionOverview } from '@/server/admin/reel-version'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const metadata = { title: 'Essentials' }

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

const LIMIT_FIELDS = ['dailyReelCap', 'studioDailySpendCapUsd'] as const

function PipelineStatus({ pause, tz }: { pause: PipelinePause | null; tz: string }) {
  if (!pause) {
    return (
      <p className="inline-flex items-center gap-2 text-[13px]">
        <span className="h-1.5 w-1.5 rounded-full bg-ok" />
        Running
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="inline-flex items-center gap-2 text-[13px] text-warn">
          <span className="h-1.5 w-1.5 rounded-full bg-warn" />
          Paused since {formatInZone(new Date(pause.since), tz, 'datetime')}
        </p>
        <p className="mt-1 break-words text-xs text-faint">
          {pause.reason}. It tries again by itself at{' '}
          {formatInZone(new Date(pause.until), tz, 'datetime')}.
        </p>
      </div>
      <form action={resumePipelineAction}>
        <input type="hidden" name="returnTo" value={ADMIN_ROUTES.reelVersion} />
        <SubmitButton className={button} pendingLabel="Resuming">
          Resume now
        </SubmitButton>
      </form>
    </div>
  )
}

export default async function EssentialsPage({ searchParams }: Props) {
  await assertAdmin()
  const tz = await viewerTimeZone()
  const sp = await searchParams
  const log = routeLog('admin/reel-version')
  const [{ overview, versions, today, liveEstimateUsd, pause }, values] = await Promise.all([
    reelVersionOverview(getDb(), log),
    currentSettings(getDb(), log),
  ])
  const { reelPipeline, craftProfileName, studioDailySpendCapUsd } = overview.settings
  const live = versions.find((v) => v.name === craftProfileName && v.status === 'active') ?? null
  const fields = settingFields()
  const limits = LIMIT_FIELDS.flatMap((name) => fields.filter((f) => f.name === name)).map((f) => [
    f,
  ])

  return (
    <div className="max-w-3xl">
      <Toolbar
        hint={`The few things you change day to day. Everything else is under Advanced. ${zoneHint(tz)}`}
      />
      <Flash value={sp.flash} />

      <LiveVersionCard
        pipeline={reelPipeline}
        profileName={craftProfileName}
        profile={live}
        today={today}
        dailyCapUsd={studioDailySpendCapUsd}
        estimateUsd={liveEstimateUsd}
      />

      <Section title="Daily limits">
        <div className="rounded-lg border border-line bg-surface px-5">
          <SettingRows rows={limits} values={values} returnTo={ADMIN_ROUTES.reelVersion} />
        </div>
      </Section>

      <Section title="Pipeline">
        <div className="rounded-lg border border-line bg-surface px-5 py-4">
          <PipelineStatus pause={pause} tz={tz} />
        </div>
      </Section>

      <Section title="Versions">
        <VersionList
          versions={versions}
          pipeline={reelPipeline}
          craftProfileName={craftProfileName}
          tz={tz}
        />
      </Section>

      <Disclosure title="Under the hood" summary="Models and prompts">
        <h3 className="mb-2 text-[13px] font-medium text-muted">Models</h3>
        <ModelsTable models={overview.models} tz={tz} />
        <h3 className="mb-2 mt-7 text-[13px] font-medium text-muted">Prompts</h3>
        <p className="mb-3 text-xs text-faint">
          Names, versions and hashes only. Prompt text is never shown here, and a new prompt version
          only comes from lab/scripts/craft-push.ts.
        </p>
        <PromptsTable prompts={overview.prompts} tz={tz} />
      </Disclosure>
    </div>
  )
}
