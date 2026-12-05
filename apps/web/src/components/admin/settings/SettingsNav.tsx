import type { SettingsSection } from '@/lib/admin/settings-groups'

/** Anchor links to each section: a sticky column on desktop, a scrolling chip row on mobile. */
export function SettingsNav({ sections }: { sections: readonly SettingsSection[] }) {
  return (
    <nav
      aria-label="Settings sections"
      className="no-scrollbar -mx-4 mb-6 flex gap-1 overflow-x-auto px-4 lg:sticky lg:top-8 lg:mx-0 lg:mb-0 lg:flex-col lg:self-start lg:overflow-visible lg:px-0"
    >
      {sections.map((section) => (
        <a
          key={section.id}
          href={`#${section.id}`}
          className="whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] text-muted transition hover:bg-raised/60 hover:text-fg"
        >
          {section.title}
        </a>
      ))}
    </nav>
  )
}
