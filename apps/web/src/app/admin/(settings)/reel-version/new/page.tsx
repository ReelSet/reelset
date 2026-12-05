import Link from 'next/link'
import { VersionBuilderForm } from '@/components/admin/reel-version/VersionBuilderForm'
import { Toolbar } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { assertAdmin } from '@/server/admin/guard'
import { versionBuilderData } from '@/server/admin/reel-version'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'

export const metadata = { title: 'New reel version' }

export default async function NewReelVersionPage() {
  await assertAdmin()
  const data = await versionBuilderData(getDb(), routeLog('admin/reel-version/new'))
  return (
    <div>
      <Toolbar
        hint={
          <>
            Make the next version by changing a few choices. Prompts stay as they are.{' '}
            <Link href={ADMIN_ROUTES.reelVersion} className="underline underline-offset-2">
              Back to Essentials
            </Link>
          </>
        }
      />
      <VersionBuilderForm data={data} />
    </div>
  )
}
