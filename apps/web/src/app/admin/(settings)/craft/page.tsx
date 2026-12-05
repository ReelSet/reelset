import { saveSettingAction } from '@/app/admin/actions'
import { ModelsTable, ProfilesTable, PromptsTable } from '@/components/admin/craft/CraftTables'
import { SettingValueInput } from '@/components/admin/SettingValueInput'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { Flash, Section, Table, Toolbar, buttonPrimary, td, th } from '@/components/admin/ui'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { formatSettingInput, settingFields } from '@/lib/admin/settings-form'
import { zoneHint } from '@/lib/time/zone'
import { CRAFT_SETTING_NAMES, craftOverview, type CraftSettingName } from '@/server/admin/craft'
import { assertAdmin } from '@/server/admin/guard'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'
import { viewerTimeZone } from '@/server/timezone'

export const metadata = { title: 'Craft' }

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

export default async function CraftPage({ searchParams }: Props) {
  await assertAdmin()
  const tz = await viewerTimeZone()
  const sp = await searchParams
  const overview = await craftOverview(getDb(), routeLog('admin/craft'))
  const fields = settingFields().filter((f) =>
    (CRAFT_SETTING_NAMES as readonly string[]).includes(f.name),
  )

  return (
    <div>
      <Toolbar
        hint={`Which reel version new items get, and the recipe, models and prompts behind the craft version. Changes apply to the next job; nothing is re-rendered. ${zoneHint(tz)}`}
      />
      <Flash value={sp.flash} />

      <Section title="Settings">
        <Table>
          <thead>
            <tr>
              <th className={th}>Key</th>
              <th className={th}>Value</th>
              <th className={th}>Notes</th>
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr key={field.def.key}>
                <td className={`${td} font-mono`}>{field.def.key}</td>
                <td className={td}>
                  <form action={saveSettingAction} className="flex items-start gap-2">
                    <input type="hidden" name="name" value={field.name} />
                    <input type="hidden" name="returnTo" value={ADMIN_ROUTES.craft} />
                    <SettingValueInput
                      field={field}
                      text={formatSettingInput(
                        field.kind,
                        overview.settings[field.name as CraftSettingName],
                      )}
                    />
                    <SubmitButton className={buttonPrimary} pendingLabel="Saving">
                      Save
                    </SubmitButton>
                  </form>
                </td>
                <td className={`${td} text-faint`}>{field.hint}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Section>

      <Section title="Profiles">
        <ProfilesTable profiles={overview.profiles} tz={tz} />
      </Section>

      <Section title="Models">
        <ModelsTable models={overview.models} tz={tz} />
      </Section>

      <Section title="Prompts">
        <p className="mb-3 text-xs text-faint">
          Read-only: names, versions and hashes. Prompt text is never shown here, and a new version
          only comes from lab/scripts/craft-push.ts.
        </p>
        <PromptsTable prompts={overview.prompts} tz={tz} />
      </Section>
    </div>
  )
}
