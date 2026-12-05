import { GroupShell } from '@/components/admin/GroupShell'
import { SETTINGS_TABS } from '@/lib/admin/nav'

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <GroupShell
      title="Settings"
      description="Which reel version is live, and the knobs behind it."
      tabs={SETTINGS_TABS}
    >
      {children}
    </GroupShell>
  )
}
