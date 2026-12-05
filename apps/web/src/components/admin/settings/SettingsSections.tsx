import { SettingRows } from '@/components/admin/settings/SettingRows'
import { Disclosure } from '@/components/admin/ui'
import type { SettingsSection } from '@/lib/admin/settings-groups'

type SectionProps = {
  section: SettingsSection
  values: ReadonlyMap<string, unknown>
  returnTo: string
}

/** Title and one-sentence explanation on the left, the section's settings in a card on the right. */
export function SettingsSectionCard({ section, values, returnTo }: SectionProps) {
  return (
    <section
      id={section.id}
      className="grid scroll-mt-8 gap-4 pb-12 md:grid-cols-[14rem_minmax(0,1fr)] md:gap-10"
    >
      <header>
        <h2 className="text-sm font-semibold">{section.title}</h2>
        <p className="mt-1.5 text-xs leading-relaxed text-faint">{section.description}</p>
        {section.note ? <p className="mt-2 text-xs text-muted">{section.note}</p> : null}
      </header>
      <div className="min-w-0 rounded-lg border border-line bg-surface px-5">
        <SettingRows rows={section.rows} values={values} returnTo={returnTo} />
      </div>
    </section>
  )
}

/** A closed-by-default section for settings most people never need. */
export function CollapsedSection({ section, values, returnTo }: SectionProps) {
  const count = section.rows.flat().length
  return (
    <div id={section.id} className="scroll-mt-8">
      <Disclosure title={section.title} summary={`${count} settings`}>
        {section.note ? <p className="mb-1 text-xs text-muted">{section.note}</p> : null}
        <SettingRows rows={section.rows} values={values} returnTo={returnTo} />
      </Disclosure>
    </div>
  )
}
