import { ItemLink } from '@/components/admin/drawer/DrawerLink'
import { Empty } from '@/components/admin/ui'
import { fmtDate, fmtBytes, fmtUsd } from '@/lib/admin/format'
import { TRACES_START_DATE, type TracePageData } from '@/lib/admin/run-trace'
import {
  PromptsSection,
  ResearchSection,
  ScriptSection,
  StepsSection,
  InputsSection,
  VoiceSection,
} from './Sections'
import { Chip, Chips, TimelineStep } from './primitives'
import { TraceActions } from './TraceActions'

const EMPTY_TEXT = {
  none: `No trace saved for this render, traces start from ${TRACES_START_DATE}.`,
  object_gone: 'The trace was recorded for this render, but the file is no longer in storage.',
  no_bucket: 'The trace store is not available in this environment.',
} as const

function Notice({ data }: { data: TracePageData }) {
  const { trace } = data
  if (trace.state === 'ok') return null
  if (trace.state === 'invalid') {
    return (
      <p
        role="alert"
        className="rounded-md border border-danger/30 bg-danger/5 p-3 text-xs text-danger"
      >
        The saved trace could not be shown: {trace.reason}. The prompts and script below still
        apply.
      </p>
    )
  }
  return <Empty>{trace.state === 'none' ? EMPTY_TEXT.none : EMPTY_TEXT[trace.reason]}</Empty>
}

function Fallbacks({ data }: { data: TracePageData }) {
  const { script } = data
  return (
    <section id="existing-script" className="space-y-2 border-t border-line pt-4">
      <h2 className="text-[11px] font-medium uppercase tracking-wider text-faint">
        Script saved on the item
      </h2>
      {script ? (
        <ol className="space-y-2 text-xs leading-relaxed">
          <li>
            <span className="text-faint">Hook </span>
            {script.hook}
          </li>
          {script.beats.map((beat, i) => (
            <li key={i}>
              <span className="text-faint">
                Beat {i + 1} · {beat.visualType}{' '}
              </span>
              {beat.text}
            </li>
          ))}
          <li>
            <span className="text-faint">Outro </span>
            {script.outro}
          </li>
        </ol>
      ) : (
        <p className="text-xs text-faint">No script is saved on the item for this reel.</p>
      )}
    </section>
  )
}

/** The run trace of one craft render as a vertical timeline, with the prompts it pinned. */
export function RunTraceView({ data, tz }: { data: TracePageData; tz: string }) {
  const { render, trace } = data
  const full = trace.state === 'ok' ? trace.trace : null
  const steps = full
    ? [
        { id: 'inputs', title: 'Inputs', body: <InputsSection trace={full} /> },
        { id: 'research', title: 'Research', body: <ResearchSection trace={full} /> },
        {
          id: 'steps',
          title: `Model steps · ${full.calls.length}`,
          body: <StepsSection trace={full} />,
        },
        { id: 'script', title: 'Script', body: <ScriptSection trace={full} /> },
        { id: 'voice', title: 'Voice', body: <VoiceSection trace={full} /> },
      ]
    : []
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <h2 className="text-base font-semibold leading-snug">
            <ItemLink id={render.itemId} title={render.itemTitle}>
              {render.itemTitle}
            </ItemLink>
          </h2>
          <Chips>
            <Chip>{render.status}</Chip>
            {render.profile ? <Chip>{render.profile}</Chip> : null}
            {render.kitVersion !== null ? <Chip>kit v{render.kitVersion}</Chip> : null}
            {render.promptSet ? <Chip>set {render.promptSet.slice(0, 8)}</Chip> : null}
            {render.totalUsd !== null ? <Chip>{fmtUsd(render.totalUsd)} craft</Chip> : null}
            {trace.state === 'ok' ? <Chip>{fmtBytes(trace.bytes)} trace</Chip> : null}
            {trace.state === 'ok' && trace.trace.truncated ? (
              <Chip tone="warn" title="Some long texts were cut to fit the size limit">
                truncated
              </Chip>
            ) : null}
          </Chips>
          <p className="text-xs text-faint">
            Rendered {fmtDate(render.finishedAt ?? render.createdAt, tz)}
          </p>
        </div>
        {trace.state === 'ok' ? <TraceActions renderId={render.id} /> : null}
      </header>
      <Notice data={data} />
      {steps.length > 0 ? (
        <>
          <nav aria-label="Trace sections" className="flex flex-wrap gap-1.5 text-xs">
            {[...steps.map((s) => s), { id: 'prompts', title: 'Prompts' }].map((s) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                className="rounded-full border border-line px-2.5 py-1 text-muted transition hover:bg-raised/60 hover:text-fg"
              >
                {s.title.replace(/ · \d+$/, '')}
              </a>
            ))}
          </nav>
          <ol className="relative ml-3 border-l border-line">
            {steps.map((s, i) => (
              <TimelineStep key={s.id} id={s.id} index={i + 1} title={s.title}>
                {s.body}
              </TimelineStep>
            ))}
          </ol>
        </>
      ) : (
        <Fallbacks data={data} />
      )}
      <section id="prompts" className="scroll-mt-4 space-y-2 border-t border-line pt-4">
        <h2 className="text-[11px] font-medium uppercase tracking-wider text-faint">
          Prompts · {data.prompts.length}
        </h2>
        <PromptsSection prompts={data.prompts} />
      </section>
    </div>
  )
}
