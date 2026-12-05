import Link from 'next/link'
import { CollapsedSection, SettingsSectionCard } from '@/components/admin/settings/SettingsSections'
import { SettingsNav } from '@/components/admin/settings/SettingsNav'
import { Flash, Toolbar } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { settingFields } from '@/lib/admin/settings-form'
import { groupSettingFields } from '@/lib/admin/settings-groups'
import { assertAdmin } from '@/server/admin/guard'
import { currentSettings } from '@/server/admin/queries'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'

export const metadata = { title: 'Advanced settings' }

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

export default async function SettingsPage({ searchParams }: Props) {
  await assertAdmin()
  const sp = await searchParams
  const values = await currentSettings(getDb(), routeLog('admin/settings'))
  const sections = groupSettingFields(settingFields())
  const open = sections.filter((section) => !section.collapsed)
  const collapsed = sections.filter((section) => section.collapsed)
  const props = { values, returnTo: ADMIN_ROUTES.settings }

  return (
    <div>
      <Toolbar hint="Settings you rarely need. Each one saves on its own and applies on the next run." />
      <p className="mb-8 flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
        <span className="text-faint">Also in Advanced:</span>
        <Link href={ADMIN_ROUTES.gateSettings} className="underline underline-offset-2">
          Gate rules
        </Link>
        <Link href={ADMIN_ROUTES.director} className="underline underline-offset-2">
          Classic director
        </Link>
      </p>
      <Flash value={sp.flash} />
      <div className="lg:grid lg:grid-cols-[10.5rem_minmax(0,1fr)] lg:gap-10">
        <SettingsNav sections={open} />
        <div className="min-w-0">
          {open.map((section) => (
            <SettingsSectionCard key={section.id} section={section} {...props} />
          ))}
          {collapsed.map((section) => (
            <CollapsedSection key={section.id} section={section} {...props} />
          ))}
        </div>
      </div>
    </div>
  )
}
