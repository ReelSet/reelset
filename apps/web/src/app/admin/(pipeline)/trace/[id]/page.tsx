import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { RunTraceView } from '@/components/admin/trace/RunTraceView'
import { Toolbar } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { assertAdmin } from '@/server/admin/guard'
import { loadTracePage } from '@/server/admin/run-trace'
import { cfEnv } from '@/server/cf'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Run trace' }

type Props = { params: Promise<{ id: string }> }

const idSchema = z.guid()

export default async function RunTracePage({ params }: Props) {
  await assertAdmin()
  const id = idSchema.safeParse((await params).id)
  if (!id.success) notFound()
  const data = await loadTracePage(getDb(), cfEnv()?.TRACES, id.data, routeLog('admin/trace'))
  if (!data) notFound()
  const tz = await viewerTimeZone()
  return (
    <div>
      <Toolbar
        hint={
          <Link href={ADMIN_ROUTES.renders} className="text-info hover:underline">
            Back to renders
          </Link>
        }
      />
      <RunTraceView data={data} tz={tz} />
    </div>
  )
}
