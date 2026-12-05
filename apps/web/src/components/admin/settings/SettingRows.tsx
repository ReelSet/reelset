import { SettingForm } from '@/components/admin/settings/SettingForm'
import { isWideField, type SettingRow } from '@/lib/admin/settings-groups'
import type { SettingField } from '@/lib/admin/settings-form'

type RowProps = { row: SettingRow; values: ReadonlyMap<string, unknown>; returnTo: string }

const ROW = 'flex flex-col gap-3 py-5'
const INLINE_ROW = 'sm:flex-row sm:items-start sm:justify-between sm:gap-8'

function Description({ fields }: { fields: SettingRow }) {
  const [first] = fields
  if (!first) return null
  return (
    <div className="min-w-0 sm:max-w-xs">
      <p className="text-[13px] font-medium">{first.label}</p>
      {fields.map((f) =>
        f.hint ? (
          <p key={f.def.key} className="mt-1 text-xs leading-relaxed text-faint">
            {f.hint}
          </p>
        ) : null,
      )}
      <p className="mt-2 break-words font-mono text-[11px] text-faint/70">
        {fields.map((f) => f.def.key).join(' · ')}
      </p>
    </div>
  )
}

function Control({
  field,
  caption,
  values,
  returnTo,
}: { field: SettingField; caption?: string } & Omit<RowProps, 'row'>) {
  return (
    <div className="min-w-0 max-w-full">
      {caption ? <p className="mb-1 text-[11px] text-faint">{caption}</p> : null}
      <SettingForm field={field} value={values.get(field.def.key)} returnTo={returnTo} />
    </div>
  )
}

function SettingRowView({ row, values, returnTo }: RowProps) {
  const [only] = row
  if (!only) return null
  if (row.length === 1) {
    return (
      <div className={`${ROW} ${isWideField(only) ? '' : INLINE_ROW}`}>
        <Description fields={row} />
        <Control field={only} values={values} returnTo={returnTo} />
      </div>
    )
  }
  return (
    <div className={`${ROW} ${INLINE_ROW}`}>
      <Description fields={row} />
      <div className="flex flex-wrap gap-x-5 gap-y-3">
        {row.map((f) => (
          <Control
            key={f.def.key}
            field={f}
            caption={f.label}
            values={values}
            returnTo={returnTo}
          />
        ))}
      </div>
    </div>
  )
}

/** The rows of one section: a label, hint and raw key on the left, the save form on the right. */
export function SettingRows({
  rows,
  values,
  returnTo,
}: {
  rows: readonly SettingRow[]
  values: ReadonlyMap<string, unknown>
  returnTo: string
}) {
  return (
    <div className="divide-y divide-line/50">
      {rows.map((row) => (
        <SettingRowView
          key={row.map((f) => f.def.key).join('+')}
          row={row}
          values={values}
          returnTo={returnTo}
        />
      ))}
    </div>
  )
}
