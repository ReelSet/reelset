import { GroupShell } from '@/components/admin/GroupShell'
import { SETTINGS_TABS } from '@/lib/admin/nav'

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <GroupShell
      title="Settings"
      description="Essentials holds what you change day to day; everything else is under Advanced."
      tabs={SETTINGS_TABS}
    >
      {children}
    </GroupShell>
  )
}
