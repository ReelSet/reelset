import { renderWithVersionAction } from '@/app/admin/craft-actions'
import type { RenderPipelineView, RenderVersionOption } from '@/lib/admin/drawer-types'
import { fmtUsd } from '@/lib/admin/format'
import { button, input } from '@/components/admin/primitives'
import { KV } from '@/components/admin/drawer/blocks'
import { SubmitButton } from '@/components/admin/SubmitButton'

const RENDERABLE = new Set(['embedded', 'voiced', 'rendered', 'failed'])

function Notes({ title, lines }: { title: string; lines: string[] }) {
  if (lines.length === 0) return null
  return (
    <div className="space-y-1 pt-1.5">
      <p className="text-xs text-faint">{title}</p>
      <ul className="space-y-0.5 text-xs">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </div>
  )
}

export function PipelineDetails({ view }: { view: RenderPipelineView }) {
  return (
    <>
      <KV k="Version" v={view.label} />
      {view.profile ? <KV k="Profile" v={view.profile} /> : null}
      {view.kitVersion !== null ? <KV k="Kit" v={`v${view.kitVersion}`} /> : null}
      {view.promptSet ? <KV k="Prompt set" v={view.promptSet.slice(0, 12)} /> : null}
      {view.totalUsd !== null ? <KV k="Craft cost" v={fmtUsd(view.totalUsd)} /> : null}
      {view.waiting ? (
        <KV k="Waiting" v={`${view.waiting.reason} until ${view.waiting.until}`} />
      ) : null}
      <Notes
        title="Craft attempts that did not ship"
        lines={view.attempts.map((a) => [`#${a.n} ${a.reason}`, ...a.reasons].join(': '))}
      />
      {view.fellBack ? <KV k="Fell back to classic" v={view.fellBack.reason} /> : null}
      <Notes title="Fallback reasons" lines={view.fellBack?.reasons ?? []} />
      <Notes
        title="Fallback scenes"
        lines={view.fallbacks.map((f) => `${f.sceneId}: ${f.reason}`)}
      />
      <Notes title="Gate and warnings" lines={[...view.gateReasons, ...view.warnings]} />
      {view.pexelsCredits.length > 0 ? (
        <div className="space-y-1 pt-1.5">
          <p className="text-xs text-faint">Pexels credits</p>
          <ul className="space-y-0.5 text-xs">
            {view.pexelsCredits.map((c, i) => (
              <li key={i}>
                <a
                  href={c.pageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-info hover:underline"
                >
                  Video: {c.creator} / Pexels
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  )
}

export function RenderWithVersion({
  itemId,
  status,
  options,
  returnTo,
}: {
  itemId: string
  status: string
  options: RenderVersionOption[]
  returnTo: string
}) {
  if (!RENDERABLE.has(status) || options.length === 0) return null
  return (
    <form action={renderWithVersionAction} className="flex items-center gap-1.5 pt-2">
      <input type="hidden" name="itemId" value={itemId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <select
        name="pipeline"
        aria-label="Render version"
        defaultValue={options[0]?.id}
        className={`${input} py-1 text-xs`}
      >
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      <SubmitButton
        className={button}
        pendingLabel="Queueing"
        confirm="Queue a render with this version? It goes ahead of the regular queue."
      >
        Render with version
      </SubmitButton>
    </form>
  )
}
