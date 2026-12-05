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

export const metadata = { title: 'General settings' }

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
      <Toolbar hint="Runtime knobs read by ingest, render and the web app. Each setting saves on its own and applies on the next run." />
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
