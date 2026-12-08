import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ADMIN_ROUTES, INSTAGRAM_TABS } from '@/lib/admin/nav'
import { formatInZone } from '@/lib/time/zone'
import {
  approveSuggestionAction,
  rejectSuggestionAction,
  rollbackSuggestionAction,
} from '@/app/admin/learning-actions'
import { AdminTabs } from '@/components/admin/AdminTabs'
import { SubmitButton } from '@/components/admin/SubmitButton'
import {
  Empty,
  Flash,
  PageHeader,
  Section,
  Status,
  button,
  buttonPrimary,
} from '@/components/admin/ui'
import { assertAdmin } from '@/server/admin/guard'
import { learningReportView, type ReelLink, type SuggestionView } from '@/server/admin/learning'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const metadata = { title: 'Learning report' }
export const dynamic = 'force-dynamic'

type Props = {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

type Pattern = { claim: string; reelIds: string[] }
type Side = { median: number | null; n: number }
type BeforeAfterNote = {
  change: { promptName: string; baseVersion: number; appliedVersion: number }
  result: { status: 'too_early' | 'ready'; before: Side; after: Side; mixed: boolean } | null
} | null

const REASONS: Record<string, string> = {
  not_allowed: 'not a prompt it may change',
  placeholders: 'dropped a {{placeholder}}',
  length: 'changed the length by more than 30%',
  unchanged: 'same as the live text',
}

function ReelList({ reels }: { reels: ReelLink[] }) {
  if (reels.length === 0) return <Empty>None</Empty>
  return (
    <ol className="space-y-1 text-[13px]">
      {reels.map((r) => (
        <li key={r.postId ?? r.itemId} className="flex flex-wrap gap-x-2">
          <span className="tabular-nums text-muted">{r.views.toLocaleString()} views</span>
          <Link className="underline" href={r.href}>
            {r.title}
          </Link>
          <span className="text-faint">{r.kind}</span>
          {r.permalink ? (
            <a className="text-faint underline" href={r.permalink} target="_blank" rel="noreferrer">
              Instagram
            </a>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

function Diff({ s }: { s: SuggestionView }) {
  return (
    <pre className="max-h-[480px] overflow-auto rounded-md border border-line bg-surface p-3 text-[12px] leading-5">
      {s.diff.map((line, i) => (
        <div
          key={i}
          className={
            line.op === 'add'
              ? 'bg-emerald-500/10 text-emerald-300'
              : line.op === 'del'
                ? 'bg-rose-500/10 text-rose-300 line-through'
                : 'text-muted'
          }
        >
          {line.op === 'add' ? '+ ' : line.op === 'del' ? '- ' : '  '}
          {line.text || ' '}
        </div>
      ))}
    </pre>
  )
}

function Decision({ s, returnTo }: { s: SuggestionView; returnTo: string }) {
  if (s.status === 'pending') {
    return (
      <div className="flex gap-2">
        <form action={approveSuggestionAction}>
          <input type="hidden" name="id" value={s.id} />
          <input type="hidden" name="returnTo" value={returnTo} />
          <SubmitButton
            className={buttonPrimary}
            pendingLabel="Approving"
            confirm={`Make this the live ${s.promptName}? It applies to the next reel.`}
          >
            Approve
          </SubmitButton>
        </form>
        <form action={rejectSuggestionAction}>
          <input type="hidden" name="id" value={s.id} />
          <input type="hidden" name="returnTo" value={returnTo} />
          <SubmitButton className={button} pendingLabel="Rejecting">
            Reject
          </SubmitButton>
        </form>
      </div>
    )
  }
  if (s.status === 'approved' && s.rolledBackVersion === null) {
    return (
      <form action={rollbackSuggestionAction}>
        <input type="hidden" name="id" value={s.id} />
        <input type="hidden" name="returnTo" value={returnTo} />
        <SubmitButton
          className={button}
          pendingLabel="Rolling back"
          confirm={`Put the v${s.baseVersion} text of ${s.promptName} back live?`}
        >
          Roll back
        </SubmitButton>
      </form>
    )
  }
  return null
}

function BeforeAfterCard({ note }: { note: BeforeAfterNote }) {
  if (!note) return <Empty>No approved change yet.</Empty>
  const { change, result } = note
  const side = (s: Side | undefined) =>
    s && s.median !== null
      ? `${Math.round(s.median).toLocaleString()} (${s.n} reels)`
      : `- (${s?.n ?? 0} reels)`
  return (
    <div className="space-y-1 text-[13px]">
      <p>
        {change.promptName} v{change.baseVersion} → v{change.appliedVersion}
      </p>
      <p className="text-muted">
        Median views at 3 days: before {side(result?.before)}, after {side(result?.after)}
      </p>
      {result?.status !== 'ready' ? (
        <p className="text-faint">Too early: each side needs 8 reels with a 3-day count.</p>
      ) : null}
      {result?.mixed ? (
        <p className="text-amber-300">Mixed: other script prompts also changed in this period.</p>
      ) : null}
    </div>
  )
}

export default async function LearningReportPage({ params, searchParams }: Props) {
  await assertAdmin()
  const { id } = await params
  const sp = await searchParams
  const tz = await viewerTimeZone()
  const report = await learningReportView(getDb(), id)
  if (!report) notFound()
  routeLog('admin/instagram/learning/report').info(
    { reportId: id, suggestions: report.suggestions.length },
    'learning report viewed',
  )
  const returnTo = `${ADMIN_ROUTES.learning}/${id}`
  const patterns = (Array.isArray(report.patterns) ? report.patterns : []) as Pattern[]
  const dropped = (Array.isArray(report.dropped) ? report.dropped : []) as {
    promptName: string
    reason: string
  }[]

  return (
    <div>
      <Flash value={sp.flash} />
      <PageHeader
        title="Learning report"
        description={`${formatInZone(report.createdAt, tz)} · ${report.method} · ${report.reelCount} reels${report.skipped ? `, ${report.skipped} skipped` : ''} · $${report.costUsd.toFixed(2)}`}
        actions={
          <Link className={button} href={ADMIN_ROUTES.learning}>
            All reports
          </Link>
        }
      />
      <AdminTabs tabs={INSTAGRAM_TABS} label="Instagram sections" />
      <div className="mb-6 flex items-center gap-2 text-[13px]">
        <Status value={report.status} />
        {report.error ? <span className="text-faint">{report.error}</span> : null}
      </div>

      <Section title="What the top reels did differently">
        {patterns.length === 0 ? (
          <Empty>No patterns in this report.</Empty>
        ) : (
          <ol className="list-decimal space-y-2 pl-5 text-[13px]">
            {patterns.map((p, i) => (
              <li key={i}>
                {p.claim}
                <span className="text-faint"> ({p.reelIds.length} reels)</span>
              </li>
            ))}
          </ol>
        )}
      </Section>

      <div className="grid gap-6 md:grid-cols-2">
        <Section title="Top 5">
          <ReelList reels={report.reels.top} />
        </Section>
        <Section title="Bottom 5">
          <ReelList reels={report.reels.bottom} />
        </Section>
      </div>

      <Section title="Did the last change help?">
        <BeforeAfterCard note={report.beforeAfter as BeforeAfterNote} />
      </Section>

      <Section title="Suggested prompt changes">
        {report.suggestions.length === 0 ? (
          <Empty>No suggestions this time.</Empty>
        ) : (
          <div className="space-y-6">
            {report.suggestions.map((s) => (
              <div key={s.id} className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[13px]">
                    <span className="font-medium">{s.promptName}</span>
                    <span className="text-faint"> from v{s.baseVersion}</span>
                    {s.appliedVersion ? (
                      <span className="text-faint"> → live as v{s.appliedVersion}</span>
                    ) : null}
                    {s.rolledBackVersion ? (
                      <span className="text-faint"> (rolled back as v{s.rolledBackVersion})</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Status value={s.status} />
                    <Decision s={s} returnTo={returnTo} />
                  </div>
                </div>
                <p className="text-[13px] text-muted">{s.why}</p>
                <Diff s={s} />
              </div>
            ))}
          </div>
        )}
        {dropped.length > 0 ? (
          <p className="mt-3 text-[12px] text-faint">
            Dropped:{' '}
            {dropped.map((d) => `${d.promptName} (${REASONS[d.reason] ?? d.reason})`).join(', ')}
          </p>
        ) : null}
      </Section>
    </div>
  )
}
