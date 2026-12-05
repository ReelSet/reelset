import { LiveVersionCard } from '@/components/admin/reel-version/LiveVersionCard'
import { VersionList } from '@/components/admin/reel-version/VersionList'
import { ModelsTable, PromptsTable } from '@/components/admin/craft/CraftTables'
import { SettingRows } from '@/components/admin/settings/SettingRows'
import { Disclosure, Flash, Section, Toolbar } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { settingFields } from '@/lib/admin/settings-form'
import { zoneHint } from '@/lib/time/zone'
import { assertAdmin } from '@/server/admin/guard'
import { reelVersionOverview } from '@/server/admin/reel-version'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const metadata = { title: 'Reel version' }

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

export default async function ReelVersionPage({ searchParams }: Props) {
  await assertAdmin()
  const tz = await viewerTimeZone()
  const sp = await searchParams
  const { overview, versions, today } = await reelVersionOverview(
    getDb(),
    routeLog('admin/reel-version'),
  )
  const { reelPipeline, craftProfileName, studioDailySpendCapUsd } = overview.settings
  const live = versions.find((v) => v.name === craftProfileName && v.status === 'active') ?? null
  const budgetField = settingFields().find((f) => f.name === 'studioDailySpendCapUsd')

  return (
    <div className="max-w-3xl">
      <Toolbar
        hint={`Which version makes new reels, and the recipe behind it. A change applies to the next job; nothing already made is re-rendered. ${zoneHint(tz)}`}
      />
      <Flash value={sp.flash} />

      <LiveVersionCard
        pipeline={reelPipeline}
        profileName={craftProfileName}
        profile={live}
        today={today}
        dailyCapUsd={studioDailySpendCapUsd}
      />

      <Section title="Versions">
        <VersionList
          versions={versions}
          pipeline={reelPipeline}
          craftProfileName={craftProfileName}
          tz={tz}
        />
      </Section>

      {budgetField ? (
        <Section title="Budget">
          <div className="rounded-lg border border-line bg-surface px-5">
            <SettingRows
              rows={[[budgetField]]}
              values={new Map([[budgetField.def.key, studioDailySpendCapUsd]])}
              returnTo={ADMIN_ROUTES.reelVersion}
            />
          </div>
        </Section>
      ) : null}

      <Disclosure title="Under the hood" summary="Models and prompts">
        <h3 className="mb-2 text-[13px] font-medium text-muted">Models</h3>
        <ModelsTable models={overview.models} tz={tz} />
        <h3 className="mb-2 mt-7 text-[13px] font-medium text-muted">Prompts</h3>
        <p className="mb-3 text-xs text-faint">
          Names, versions and hashes only. Prompt text is never shown here, and a new version only
          comes from lab/scripts/craft-push.ts.
        </p>
        <PromptsTable prompts={overview.prompts} tz={tz} />
      </Disclosure>
    </div>
  )
}
