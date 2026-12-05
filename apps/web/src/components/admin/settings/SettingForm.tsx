import { saveSettingAction } from '@/app/admin/actions'
import { SettingValueInput } from '@/components/admin/SettingValueInput'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { buttonPrimary } from '@/components/admin/ui'
import { formatSettingInput, type SettingField } from '@/lib/admin/settings-form'

/** One setting saved on its own: the control plus a Save that returns to `returnTo` with a toast. */
export function SettingForm({
  field,
  value,
  returnTo,
}: {
  field: SettingField
  value: unknown
  returnTo: string
}) {
  return (
    <form action={saveSettingAction} className="flex max-w-full flex-wrap items-start gap-2">
      <input type="hidden" name="name" value={field.name} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <SettingValueInput field={field} text={formatSettingInput(field.kind, value)} />
      <SubmitButton className={buttonPrimary} pendingLabel="Saving">
        Save
      </SubmitButton>
    </form>
  )
}
