import { previewOf } from '@/lib/admin/run-trace'

const CHIP = 'rounded-full border border-line px-2 py-0.5 text-[11px] tabular-nums text-muted'

export type ChipTone = 'plain' | 'ok' | 'warn' | 'danger' | 'info'

const TONES: Record<ChipTone, string> = {
  plain: CHIP,
  ok: 'rounded-full border border-ok/30 bg-ok/5 px-2 py-0.5 text-[11px] text-ok',
  warn: 'rounded-full border border-warn/30 bg-warn/5 px-2 py-0.5 text-[11px] text-warn',
  danger: 'rounded-full border border-danger/30 bg-danger/5 px-2 py-0.5 text-[11px] text-danger',
  info: 'rounded-full border border-info/30 bg-info/5 px-2 py-0.5 text-[11px] text-info',
}

export function Chip({
  children,
  tone = 'plain',
  title,
}: {
  children: React.ReactNode
  tone?: ChipTone
  title?: string
}) {
  return (
    <span title={title} className={TONES[tone]}>
      {children}
    </span>
  )
}

export function Chips({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1.5">{children}</div>
}

/** A long text, closed by default: its first words show on the line, the whole thing opens below. */
export function TextBlock({
  label,
  text,
  open = false,
  preview = true,
}: {
  label: string
  text: string
  open?: boolean
  preview?: boolean
}) {
  return (
    <details open={open} className="group rounded-md border border-line bg-bg">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 text-xs text-muted transition hover:text-fg [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 truncate">
          <span className="text-faint">{label}</span>
          {preview ? <span className="ml-2 group-open:hidden">{previewOf(text, 120)}</span> : null}
        </span>
        <span className="flex shrink-0 items-center gap-2 tabular-nums text-faint">
          {text.length.toLocaleString('en-US')} chars
          <span aria-hidden className="transition group-open:rotate-90">
            ›
          </span>
        </span>
      </summary>
      <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words border-t border-line px-3 py-2.5 font-mono text-[11px] leading-relaxed text-fg/90">
        {text}
      </pre>
    </details>
  )
}

export function Label({ children }: { children: React.ReactNode }) {
  return <p className="text-[11px] font-medium uppercase tracking-wider text-faint">{children}</p>
}

/** One step of the vertical timeline: a numbered dot on the rail and a titled body. */
export function TimelineStep({
  id,
  index,
  title,
  aside,
  children,
}: {
  id: string
  index: number
  title: string
  aside?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <li id={id} className="relative scroll-mt-4 pb-10 pl-8 last:pb-0">
      <span
        aria-hidden
        className="absolute -left-px top-0 flex h-6 w-6 -translate-x-1/2 items-center justify-center rounded-full border border-line-strong bg-raised text-[11px] tabular-nums text-muted"
      >
        {index}
      </span>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[13px] font-medium">{title}</h2>
        {aside}
      </div>
      <div className="space-y-4">{children}</div>
    </li>
  )
}

export function SourceLink({ url, label }: { url: string; label?: string }) {
  const safe = /^https?:\/\//i.test(url)
  if (!safe) return <span className="break-all text-muted">{label ?? url}</span>
  return (
    <a href={url} target="_blank" rel="noreferrer" className="break-all text-info hover:underline">
      {label ?? url}
    </a>
  )
}
