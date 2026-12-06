import { fmtMs, fmtUsd } from '@/lib/admin/format'
import { fmtTokens, type RunTrace, type TraceCall } from '@/lib/admin/run-trace'
import { Chip, Chips, Label, TextBlock } from './primitives'

function SystemBlock({
  call,
  system,
  firstUse,
}: {
  call: TraceCall
  system: string | null
  firstUse: number | null
}) {
  if (system === null) return <p className="text-xs text-faint">The system text was not kept.</p>
  if (firstUse !== null && firstUse !== call.seq) {
    return (
      <p className="rounded-md border border-line px-3 py-2 text-xs text-faint">
        System text: same as{' '}
        <a href={`#call-${firstUse}`} className="text-info hover:underline">
          step {firstUse}
        </a>
      </p>
    )
  }
  return <TextBlock label="System" text={system} />
}

/** One model call: what it was sent on the left, what came back on the right. */
export function CallCard({
  call,
  trace,
  firstUse,
}: {
  call: TraceCall
  trace: RunTrace
  firstUse: number | null
}) {
  const { usage } = call
  return (
    <article
      id={`call-${call.seq}`}
      className="scroll-mt-4 space-y-3 rounded-md border border-line bg-surface p-3"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-medium">
          <span className="mr-2 tabular-nums text-faint">#{call.seq}</span>
          {call.label ?? call.role}
        </p>
        <Chips>
          <Chip>{call.role}</Chip>
          <Chip title={call.apiModel ?? undefined}>{call.model}</Chip>
          <Chip title="input tokens, output tokens">
            {fmtTokens(usage.input)} in · {fmtTokens(usage.output)} out
          </Chip>
          {usage.cacheRead > 0 ? <Chip>{fmtTokens(usage.cacheRead)} cached</Chip> : null}
          <Chip>{fmtUsd(call.usd)}</Chip>
          <Chip>{fmtMs(Math.round(call.ms))}</Chip>
          {call.attempts > 1 ? <Chip tone="warn">{call.attempts} attempts</Chip> : null}
          {call.stop && call.stop !== 'end_turn' ? <Chip tone="warn">{call.stop}</Chip> : null}
        </Chips>
      </header>
      {call.prompts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
          <span>Prompts</span>
          {call.prompts.map((p) => (
            <a
              key={`${p.slot}:${p.name}@${p.version}`}
              href={`#prompt-${p.name}-${p.version}`}
              className="rounded border border-line px-1.5 py-0.5 font-mono text-muted hover:text-fg"
            >
              {p.name}@{p.version}
            </a>
          ))}
        </div>
      ) : null}
      {call.error ? (
        <p
          role="alert"
          className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger"
        >
          {call.error}
        </p>
      ) : null}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <Label>Prompt sent</Label>
          <SystemBlock
            call={call}
            system={trace.systems[call.systemSha] ?? null}
            firstUse={firstUse}
          />
          <TextBlock label="User message" text={call.user} />
        </div>
        <div className="min-w-0 space-y-2">
          <Label>Reply</Label>
          {call.reply !== null ? (
            <TextBlock label="Visible reply" text={call.reply} open={call.reply.length < 1500} />
          ) : (
            <p className="rounded-md border border-dashed border-line px-3 py-2 text-xs text-faint">
              No reply: the call failed.
            </p>
          )}
        </div>
      </div>
    </article>
  )
}
