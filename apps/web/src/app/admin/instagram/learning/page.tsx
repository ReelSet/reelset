import Link from 'next/link'
import { ADMIN_ROUTES, INSTAGRAM_TABS } from '@/lib/admin/nav'
import { formatInZone } from '@/lib/time/zone'
import { requestLearningRunAction } from '@/app/admin/learning-actions'
import { AdminTabs } from '@/components/admin/AdminTabs'
import { SubmitButton } from '@/components/admin/SubmitButton'
import {
  Empty,
  Flash,
  PageHeader,
  Status,
  Table,
  Toolbar,
  button,
  td,
  th,
} from '@/components/admin/ui'
import { assertAdmin } from '@/server/admin/guard'
import { listLearningReports } from '@/server/admin/learning'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const metadata = { title: 'Learning' }
export const dynamic = 'force-dynamic'

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

export default async function LearningPage({ searchParams }: Props) {
  await assertAdmin()
  const sp = await searchParams
  const tz = await viewerTimeZone()
  const reports = await listLearningReports(getDb())
  routeLog('admin/instagram/learning').info({ reports: reports.length }, 'learning reports listed')

  return (
    <div>
      <Flash value={sp.flash} />
      <PageHeader
        title="Instagram"
        description="Every Monday the top and bottom craft reels by views are compared, and up to two prompt changes are suggested for you to approve."
      />
      <AdminTabs tabs={INSTAGRAM_TABS} label="Instagram sections" />
      <Toolbar
        hint="Reels posted 3 to 10 days before each run, made with the live script method. Nothing changes until you approve it."
        actions={
          <form action={requestLearningRunAction}>
            <input type="hidden" name="returnTo" value={ADMIN_ROUTES.learning} />
            <SubmitButton className={button} pendingLabel="Queueing">
              Run now
            </SubmitButton>
          </form>
        }
      />
      {reports.length === 0 ? (
        <Empty>No reports yet. The first one runs at the next hourly tick.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th className={th}>Run</th>
              <th className={th}>Method</th>
              <th className={th}>Reels</th>
              <th className={th}>Status</th>
              <th className={th}>Waiting for you</th>
              <th className={th}>Cost</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((r) => (
              <tr key={r.id}>
                <td className={td}>
                  <Link className="underline" href={`${ADMIN_ROUTES.learning}/${r.id}`}>
                    {formatInZone(r.createdAt, tz)}
                  </Link>
                </td>
                <td className={td}>{r.method}</td>
                <td className={td}>
                  {r.reelCount}
                  {r.skipped > 0 ? ` (${r.skipped} skipped)` : ''}
                </td>
                <td className={td}>
                  <Status value={r.status} />
                </td>
                <td className={td}>{r.pending > 0 ? `${r.pending} suggestion(s)` : '-'}</td>
                <td className={td}>${r.costUsd.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  )
}
