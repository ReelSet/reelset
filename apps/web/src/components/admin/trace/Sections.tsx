import { fmtMs, fmtUsd } from '@/lib/admin/format'
import {
  callsByStage,
  fmtTokens,
  traceTotals,
  type PromptView,
  type RunTrace,
} from '@/lib/admin/run-trace'
import { KV } from '@/components/admin/drawer/blocks'
import { CallCard } from './CallCard'
import { Chip, Chips, Label, SourceLink, TextBlock } from './primitives'

const dash = (value: string | null | undefined) => (value ? value : '-')

export function InputsSection({ trace }: { trace: RunTrace }) {
  const { inputs } = trace
  return (
    <>
      <dl className="space-y-1.5 rounded-md border border-line bg-surface p-3">
        <KV k="Title" v={inputs.title} />
        <KV k="Source" v={inputs.source} />
        <KV k="URL" v={<SourceLink url={inputs.canonicalUrl} />} />
        <KV k="Profile" v={inputs.profile} />
        <KV k="Kit" v={`v${inputs.kitVersion}`} />
        <KV k="Prompt set" v={inputs.promptSet.slice(0, 12)} />
        <KV k="Images / b-roll" v={`${inputs.images} / ${inputs.broll}`} />
      </dl>
      <div className="space-y-2">
        <Label>Models by role</Label>
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="w-full border-collapse text-xs">
            <tbody>
              {Object.entries(inputs.roles).map(([role, cfg]) => (
                <tr key={role} className="border-b border-line/60 last:border-b-0">
                  <td className="px-3 py-1.5 text-faint">{role}</td>
                  <td className="px-3 py-1.5">{cfg.model}</td>
                  <td className="px-3 py-1.5 text-muted">{dash(cfg.apiModel)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-muted">
                    max {fmtTokens(cfg.maxTokens)}
                    {cfg.effort ? ` · ${cfg.effort}` : ''}
                    {cfg.thinking ? ` · thinking ${cfg.thinking}` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {inputs.angle ? (
        <div className="space-y-2">
          <Label>Angle from ingest</Label>
          {inputs.angle.hook ? <TextBlock label="Hook" text={inputs.angle.hook} open /> : null}
          {inputs.angle.summary ? (
            <TextBlock label="TLDR" text={inputs.angle.summary} open />
          ) : null}
        </div>
      ) : null}
      {inputs.mentions.length > 0 ? (
        <div className="space-y-2">
          <Label>Other pages the item appeared on</Label>
          <ul className="space-y-1 text-xs">
            {inputs.mentions.map((m) => (
              <li key={m.url}>
                <span className="mr-2 text-faint">{m.source}</span>
                <SourceLink url={m.url} label={m.title ?? m.url} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {inputs.evidence ? (
        <div className="space-y-2">
          <Label>Item text sent to the box</Label>
          <TextBlock label="Evidence" text={inputs.evidence} />
        </div>
      ) : null}
    </>
  )
}

export function ResearchSection({ trace }: { trace: RunTrace }) {
  const { research, plan, hook } = trace
  const ledger = research.ledger
  return (
    <>
      <div className="space-y-2">
        <Label>Pages read for the item</Label>
        <ul className="space-y-1 text-xs">
          {research.evidence.requested.map((r) => (
            <li key={r.url}>
              <span className="mr-2 text-faint">{r.source}</span>
              <SourceLink url={r.url} label={r.title ?? r.url} />
            </li>
          ))}
        </ul>
        <div className="space-y-1.5">
          {research.evidence.chunks.map((c) => (
            <TextBlock
              key={c.id}
              label={`${c.label ?? c.source}${c.sourceUrl ? ` · ${hostOf(c.sourceUrl)}` : ''}`}
              text={c.text}
            />
          ))}
        </div>
      </div>
      {research.background.length > 0 ? (
        <div className="space-y-2">
          <Label>Background research</Label>
          {research.background.map((b, i) => (
            <div key={i} className="space-y-2 rounded-md border border-line bg-surface p-3">
              <Chips>
                {b.queries.map((q) => (
                  <Chip key={q} tone="info">
                    {q}
                  </Chip>
                ))}
                <Chip>{fmtUsd(b.costUsd)}</Chip>
                {!b.ok ? <Chip tone="danger">failed</Chip> : null}
                {b.warnings.map((w) => (
                  <Chip key={w} tone="warn">
                    {w}
                  </Chip>
                ))}
              </Chips>
              {b.documents.map((d) => (
                <TextBlock
                  key={d.url}
                  label={d.title || hostOf(d.url)}
                  text={d.chars > d.text.length ? `${d.text}\n[${d.chars} chars in all]` : d.text}
                />
              ))}
            </div>
          ))}
        </div>
      ) : null}
      {ledger ? (
        <div className="space-y-2">
          <Label>Fact ledger · {ledger.facts.length} facts</Label>
          <div className="overflow-x-auto rounded-md border border-line bg-surface">
            <table className="w-full border-collapse text-xs">
              <tbody>
                {ledger.facts.map((f) => (
                  <tr key={f.id} className="border-b border-line/60 align-top last:border-b-0">
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-faint">{f.id}</td>
                    <td className="px-3 py-2">
                      <p>{f.claim}</p>
                      <p className="mt-1 text-faint">“{f.quote}”</p>
                      <p className="mt-1">
                        <SourceLink url={f.sourceUrl} label={hostOf(f.sourceUrl)} />
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <Chips>
                        <Chip tone={f.kind === 'news' ? 'info' : 'plain'}>{f.kind}</Chip>
                        {f.counterweight ? <Chip tone="warn">counterweight</Chip> : null}
                      </Chips>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      {plan ? (
        <TextBlock label="Teaching plan" text={JSON.stringify(plan, null, 2)} preview={false} />
      ) : null}
      {hook ? (
        <TextBlock
          label={`Chosen hook${hook.strategy ? ` · ${hook.strategy}` : ''}`}
          text={hook.chosen}
          open
        />
      ) : null}
    </>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

export function StepsSection({ trace }: { trace: RunTrace }) {
  const firstUse = new Map<string, number>()
  for (const c of trace.calls) if (!firstUse.has(c.systemSha)) firstUse.set(c.systemSha, c.seq)
  const totals = traceTotals(trace.calls)
  return (
    <>
      <Chips>
        <Chip>{totals.calls} calls</Chip>
        <Chip>
          {fmtTokens(totals.input)} in · {fmtTokens(totals.output)} out
        </Chip>
        <Chip>{fmtUsd(totals.usd)}</Chip>
        <Chip>{fmtMs(Math.round(totals.ms))} on the model</Chip>
      </Chips>
      {callsByStage(trace.calls).map((group, i) => (
        <div key={`${group.stage}-${i}`} className="space-y-3">
          <Label>
            {group.stage} · {group.calls.length} {group.calls.length === 1 ? 'call' : 'calls'}
          </Label>
          {group.calls.map((call) => (
            <CallCard
              key={call.seq}
              call={call}
              trace={trace}
              firstUse={firstUse.get(call.systemSha) ?? null}
            />
          ))}
        </div>
      ))}
    </>
  )
}

export function ScriptSection({ trace }: { trace: RunTrace }) {
  const { script, gate, fallbacks } = trace
  if (!script) return <p className="text-xs text-faint">The run ended before a script was kept.</p>
  return (
    <>
      <Chips>
        {gate ? (
          <Chip tone={gate.ok ? 'ok' : 'danger'}>gate {gate.ok ? 'passed' : 'stopped it'}</Chip>
        ) : null}
        <Chip>{script.scenes.length} scenes</Chip>
        <Chip>
          {script.scenes.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0)} words
        </Chip>
        {fallbacks.length > 0 ? <Chip tone="warn">{fallbacks.length} fallback scenes</Chip> : null}
      </Chips>
      {gate && (gate.reasons.length > 0 || gate.warnings.length > 0) ? (
        <ul className="space-y-0.5 text-xs">
          {gate.reasons.map((r) => (
            <li key={r} className="text-danger">
              {r}
            </li>
          ))}
          {gate.warnings.map((w) => (
            <li key={w} className="text-warn">
              {w}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-[13px] font-medium">{script.title}</p>
      <ol className="space-y-2">
        {script.scenes.map((scene, i) => {
          const fallback = fallbacks.find((f) => f.sceneId === scene.id)
          return (
            <li key={scene.id} className="rounded-md border border-line bg-surface p-3">
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                <span className="tabular-nums text-xs text-faint">{i + 1}</span>
                <Chip>{scene.id}</Chip>
                {scene.theme ? <Chip>{scene.theme}</Chip> : null}
                {scene.chapter !== null && script.chapters[scene.chapter] ? (
                  <Chip>{script.chapters[scene.chapter]}</Chip>
                ) : null}
                {scene.facts.map((f) => (
                  <Chip key={f} tone="info">
                    {f}
                  </Chip>
                ))}
                {fallback ? (
                  <Chip tone="warn" title={fallback.reason}>
                    fallback
                  </Chip>
                ) : null}
              </div>
              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">
                {scene.text}
              </p>
            </li>
          )
        })}
      </ol>
      {script.caption ? <TextBlock label="Caption" text={script.caption} /> : null}
    </>
  )
}

export function VoiceSection({ trace }: { trace: RunTrace }) {
  const { voice } = trace
  if (!voice) return <p className="text-xs text-faint">The run ended before the voice was kept.</p>
  const seconds = (frames: number) => (frames / (voice.fps || 30)).toFixed(1)
  return (
    <>
      <Chips>
        <Chip tone="info">{voice.engine}</Chip>
        <Chip>{voice.voice}</Chip>
        <Chip>rate {voice.rate}</Chip>
        <Chip>{voice.audioSeconds.toFixed(1)} s of speech</Chip>
        <Chip>{seconds(voice.durationInFrames)} s reel</Chip>
        {voice.gpuUsd > 0 ? <Chip>{fmtUsd(voice.gpuUsd)} GPU</Chip> : null}
        {voice.fallbackUsed ? <Chip tone="warn">fell back to edge</Chip> : null}
      </Chips>
      {voice.attempts.map((a, i) => (
        <div key={i} className="space-y-3 rounded-md border border-line bg-surface p-3">
          <Chips>
            <span className="text-xs text-muted">
              Try {i + 1} · {a.engine}
            </span>
            <Chip tone={a.ok ? 'ok' : 'danger'}>{a.ok ? 'worked' : 'failed'}</Chip>
            <Chip>{a.voice}</Chip>
            <Chip>{fmtMs(Math.round(a.ms))}</Chip>
            {a.gpuUsd > 0 ? <Chip>{fmtUsd(a.gpuUsd)}</Chip> : null}
          </Chips>
          {a.error ? <p className="text-xs text-danger">{a.error}</p> : null}
          {a.takes ? (
            a.takes.map((take, t) => (
              <div key={t} className="space-y-1.5">
                <Label>
                  Take {t + 1} · {take.scenes.length}{' '}
                  {take.scenes.length === 1 ? 'scene' : 'scenes'} ·{' '}
                  {take.chars.toLocaleString('en-US')} chars
                </Label>
                <Segments segments={a.segments.filter((s) => take.scenes.includes(s.sceneId))} />
              </div>
            ))
          ) : (
            <div className="space-y-1.5">
              <Label>Segments, one request per scene</Label>
              <Segments segments={a.segments} />
            </div>
          )}
        </div>
      ))}
      {voice.clips.length > 0 ? (
        <div className="space-y-2">
          <Label>Clip spans on the reel</Label>
          <div className="overflow-x-auto rounded-md border border-line bg-surface">
            <table className="w-full border-collapse text-xs tabular-nums">
              <tbody>
                {voice.clips.map((c) => (
                  <tr key={c.sceneId} className="border-b border-line/60 last:border-b-0">
                    <td className="px-3 py-1.5 font-mono text-faint">{c.sceneId}</td>
                    <td className="px-3 py-1.5">
                      {seconds(c.from)} s to {seconds(c.from + c.durationInFrames)} s
                    </td>
                    <td className="px-3 py-1.5 text-right text-muted">
                      {c.durationInFrames} frames · {c.words} words
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </>
  )
}

function Segments({ segments }: { segments: { sceneId: string; text: string }[] }) {
  return (
    <ul className="space-y-1">
      {segments.map((s) => (
        <li key={s.sceneId} className="flex gap-3 text-xs leading-relaxed">
          <span className="w-16 shrink-0 truncate font-mono text-faint">{s.sceneId}</span>
          <span className="min-w-0 whitespace-pre-wrap break-words">{s.text}</span>
        </li>
      ))}
    </ul>
  )
}

const STATUS_CHIP = { ok: 'ok', mismatch: 'danger', missing: 'warn' } as const
const STATUS_LABEL = {
  ok: 'hash matches',
  mismatch: 'hash does not match',
  missing: 'row not found',
} as const

export function PromptsSection({ prompts }: { prompts: PromptView[] }) {
  if (prompts.length === 0) {
    return <p className="text-xs text-faint">This render recorded no prompt pins.</p>
  }
  const bad = prompts.filter((p) => p.status !== 'ok').length
  return (
    <div className="space-y-2">
      {bad > 0 ? (
        <p className="text-xs text-warn">
          {bad} of {prompts.length} prompts could not be confirmed against what the render recorded.
        </p>
      ) : (
        <p className="text-xs text-faint">
          All {prompts.length} prompts match the hashes the render recorded.
        </p>
      )}
      {prompts.map((p) => (
        <div
          key={`${p.slot}:${p.name}@${p.version}`}
          id={`prompt-${p.name}-${p.version}`}
          className="scroll-mt-4 space-y-1.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-xs">
              {p.name}@{p.version}
            </span>
            <Chip>{p.slot}</Chip>
            <Chip tone={STATUS_CHIP[p.status]}>{STATUS_LABEL[p.status]}</Chip>
            <span className="font-mono text-[11px] text-faint">{p.pinnedSha.slice(0, 10)}</span>
            {p.status === 'mismatch' && p.storedSha ? (
              <span className="font-mono text-[11px] text-danger">
                stored {p.storedSha.slice(0, 10)}
              </span>
            ) : null}
          </div>
          {p.content !== null ? (
            <TextBlock label="Prompt text" text={p.content} preview={false} />
          ) : null}
        </div>
      ))}
    </div>
  )
}
