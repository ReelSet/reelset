import type { ReelPipelineId } from '@reelset/core'
import Link from 'next/link'
import { buttonPrimary } from '@/components/admin/primitives'
import { fmtUsd } from '@/lib/admin/format'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { PIPELINE_LABELS, budgetUsage, fmtMoney, versionLabel } from '@/lib/admin/reel-version'
import { reelsPerDay } from '@/lib/admin/version-builder'
import type { TodayStats, VersionRow } from '@/server/admin/reel-version'

type Props = {
  pipeline: ReelPipelineId
  profileName: string
  profile: VersionRow | null
  today: TodayStats
  dailyCapUsd: number
  estimateUsd: number | null
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[11px] text-faint">{label}</p>
      <div className="mt-1 text-[13px] tabular-nums">{children}</div>
    </div>
  )
}

function BudgetBar({ spent, cap }: { spent: number; cap: number }) {
  const usage = budgetUsage(spent, cap)
  return (
    <div
      role="progressbar"
      aria-label="Craft budget used today"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={usage.pct}
      className="mt-1.5 h-1 w-full max-w-48 overflow-hidden rounded-full bg-raised"
    >
      <div
        className={`h-full rounded-full ${usage.over ? 'bg-warn' : 'bg-accent'}`}
        style={{ width: `${usage.pct}%` }}
      />
    </div>
  )
}

function Recipe({ profile }: { profile: VersionRow }) {
  if (!profile.recipe) {
    return (
      <p className="mt-5 text-xs text-warn">
        This version&apos;s settings could not be read, so its recipe is not shown.
      </p>
    )
  }
  return (
    <dl className="mt-6 grid gap-x-10 gap-y-4 sm:grid-cols-2">
      {profile.recipe.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="text-[11px] text-faint">{item.label}</dt>
          <dd className="mt-0.5 break-words text-[13px]">{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

function TodayStrip({
  today,
  dailyCapUsd,
  profile,
  estimateUsd,
}: {
  today: TodayStats
  dailyCapUsd: number
  profile: VersionRow | null
  estimateUsd: number | null
}) {
  const perDay =
    profile?.perReelUsd != null ? reelsPerDay(dailyCapUsd, profile.perReelUsd, estimateUsd) : null
  return (
    <div className="mt-6 flex flex-wrap gap-x-10 gap-y-4 border-t border-line/60 pt-5">
      <Stat label="Cost per reel (last week)">
        {estimateUsd === null ? 'not enough data' : `≈ ${fmtMoney(estimateUsd)}`}
      </Stat>
      {perDay !== null ? <Stat label="Fits in the daily budget">about {perDay} a day</Stat> : null}
      <Stat label="Craft reels made today (UTC)">{today.reelsDone}</Stat>
      <Stat label="Craft spend today">
        <span>
          {fmtUsd(today.spentUsd)} <span className="text-faint">of {fmtMoney(dailyCapUsd)}</span>
        </span>
        <BudgetBar spent={today.spentUsd} cap={dailyCapUsd} />
      </Stat>
    </div>
  )
}

/** The version new reels use right now: what it is, where it runs, its recipe in plain words, today's numbers. */
export function LiveVersionCard({
  pipeline,
  profileName,
  profile,
  today,
  dailyCapUsd,
  estimateUsd,
}: Props) {
  const { name, runsOn } = PIPELINE_LABELS[pipeline]
  const craft = pipeline === 'studio-craft'
  const label = profile ? versionLabel(profile.name, profile.version) : profileName
  return (
    <section className="mb-10 rounded-lg border border-line bg-surface p-6">
      <div className="flex flex-wrap items-center gap-2.5">
        <p className="text-[11px] font-medium uppercase tracking-wider text-faint">Live version</p>
        <span className="inline-flex items-center gap-1.5 text-xs text-ok">
          <span className="h-1.5 w-1.5 rounded-full bg-ok" />
          Live
        </span>
        <Link href={`${ADMIN_ROUTES.reelVersion}/new`} className={`${buttonPrimary} ml-auto`}>
          New version
        </Link>
      </div>
      <h2 className="mt-2 text-lg font-semibold tracking-tight">
        {craft ? `${name} · ${label}` : name}
      </h2>
      <p className="mt-1 text-xs text-faint">
        Runs on {runsOn}. New reels use it; reels already made keep the version they were made with.
      </p>
      {craft && !profile ? (
        <p className="mt-5 text-xs text-warn">
          {profileName} has no active version, so new craft reels wait. Activate one below.
        </p>
      ) : null}
      {craft && profile ? <Recipe profile={profile} /> : null}
      {craft ? (
        <TodayStrip
          today={today}
          dailyCapUsd={dailyCapUsd}
          profile={profile}
          estimateUsd={estimateUsd}
        />
      ) : null}
    </section>
  )
}
