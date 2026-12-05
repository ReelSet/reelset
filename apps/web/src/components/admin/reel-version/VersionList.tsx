import {
  activateReelVersionAction,
  switchToClassicAction,
} from '@/app/admin/(settings)/reel-version/actions'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { button } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { versionLabel } from '@/lib/admin/reel-version'
import { formatInZone } from '@/lib/time/zone'
import type { VersionRow } from '@/server/admin/reel-version'
import type { ReelPipelineId } from '@reelset/core'

type Props = {
  versions: readonly VersionRow[]
  pipeline: ReelPipelineId
  craftProfileName: string
  tz: string
}

const BADGE = 'rounded-full border px-2 py-0.5 text-[11px]'

function Badge({ tone, children }: { tone: 'live' | 'quiet'; children: React.ReactNode }) {
  const color = tone === 'live' ? 'border-ok/40 text-ok' : 'border-line text-faint'
  return <span className={`${BADGE} ${color}`}>{children}</span>
}

function isLive(version: VersionRow, pipeline: ReelPipelineId, profileName: string): boolean {
  return pipeline === 'studio-craft' && version.status === 'active' && version.name === profileName
}

function versionBadge(version: VersionRow, live: boolean) {
  if (live) return <Badge tone="live">Active</Badge>
  if (version.status === 'active') return <Badge tone="quiet">Not live</Badge>
  if (version.status === 'draft') return <Badge tone="quiet">Draft</Badge>
  return null
}

function ActivateForm({ version, live }: { version: VersionRow; live: boolean }) {
  if (live) return null
  const label = versionLabel(version.name, version.version)
  const wasActive = version.status === 'active'
  return (
    <form action={activateReelVersionAction}>
      <input type="hidden" name="name" value={version.name} />
      <input type="hidden" name="version" value={String(version.version)} />
      <input type="hidden" name="returnTo" value={ADMIN_ROUTES.reelVersion} />
      <SubmitButton
        className={button}
        pendingLabel="Checking"
        confirm={`Make ${label} the live version? New reels use it from the next job.`}
      >
        {wasActive ? 'Make live' : 'Activate'}
      </SubmitButton>
    </form>
  )
}

function Row({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      {children}
    </li>
  )
}

function VersionRowView({ version, live, tz }: { version: VersionRow; live: boolean; tz: string }) {
  return (
    <Row>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[13px] font-medium">
            {versionLabel(version.name, version.version)}
          </span>
          {versionBadge(version, live)}
        </div>
        {version.summary ? <p className="mt-1 text-xs text-muted">{version.summary}</p> : null}
        <p className="mt-1 text-xs text-faint">
          Created {formatInZone(version.createdAt, tz, 'datetime')}
          {version.activatedAt
            ? ` · activated ${formatInZone(version.activatedAt, tz, 'datetime')}`
            : ''}
        </p>
      </div>
      <ActivateForm version={version} live={live} />
    </Row>
  )
}

function ClassicRow({ live }: { live: boolean }) {
  return (
    <Row>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium">Classic (rollback)</span>
          {live ? <Badge tone="live">Active</Badge> : null}
        </div>
        <p className="mt-1 text-xs text-faint">
          The original pipeline on the original render box. Only for rolling back; it has no recipe
          to tune here.
        </p>
      </div>
      {live ? (
        <p className="text-xs text-faint">Activate a craft version to leave it.</p>
      ) : (
        <form action={switchToClassicAction} className="flex flex-col gap-2 sm:items-end">
          <input type="hidden" name="returnTo" value={ADMIN_ROUTES.reelVersion} />
          <label className="flex items-start gap-2 text-xs text-muted">
            <input type="checkbox" name="confirm" value="yes" required className="mt-0.5" />I
            understand new reels will use the old pipeline
          </label>
          <SubmitButton className={button} pendingLabel="Switching">
            Switch to Classic
          </SubmitButton>
        </form>
      )}
    </Row>
  )
}

/** Version history: one row per craft version plus the Classic rollback, newest first. */
export function VersionList({ versions, pipeline, craftProfileName, tz }: Props) {
  return (
    <ul className="divide-y divide-line/50 rounded-lg border border-line bg-surface">
      {versions.length === 0 ? (
        <li className="px-5 py-6 text-xs text-faint">
          No craft versions yet. Push a draft with lab/scripts/craft-push.ts.
        </li>
      ) : null}
      {versions.map((version) => (
        <VersionRowView
          key={versionLabel(version.name, version.version)}
          version={version}
          live={isLive(version, pipeline, craftProfileName)}
          tz={tz}
        />
      ))}
      <ClassicRow live={pipeline === 'classic'} />
    </ul>
  )
}
