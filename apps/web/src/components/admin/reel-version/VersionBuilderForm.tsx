'use client'

import { useActionState, useMemo, useState } from 'react'
import { createReelVersionAction } from '@/app/admin/(settings)/reel-version/actions'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { button, buttonPrimary, input } from '@/components/admin/primitives'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import { fmtMoney } from '@/lib/admin/reel-version'
import type { ScriptMethod } from '@reelset/core'
import {
  QWEN_VOICE_USD,
  SCRIPT_METHOD_LABELS,
  chooseRoles,
  defaultScriptMethod,
  estimateReelUsd,
  modelHint,
  modelName,
  reelsPerDay,
  suggestedPerReelUsd,
  type BuilderModel,
} from '@/lib/admin/version-builder'
import type { BuilderData } from '@/server/admin/reel-version'

type Helpers = 'same' | 'keep'
type Voice = 'qwen' | 'edge'

function Choice({
  name,
  value,
  checked,
  onChange,
  title,
  detail,
}: {
  name: string
  value: string
  checked: boolean
  onChange: () => void
  title: string
  detail?: string | null
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-3 rounded-lg border px-4 py-3 transition ${
        checked ? 'border-accent bg-accent/5' : 'border-line hover:border-line-strong'
      }`}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={onChange}
        className="mt-0.5 accent-accent"
      />
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{title}</span>
        {detail ? <span className="mt-0.5 block text-xs text-faint">{detail}</span> : null}
      </span>
    </label>
  )
}

function Step({
  title,
  hint,
  children,
}: {
  title: string
  hint: string
  children: React.ReactNode
}) {
  return (
    <fieldset className="grid gap-3 border-t border-line/60 py-6 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-8">
      <legend className="contents">
        <span className="block">
          <span className="block text-sm font-semibold">{title}</span>
          <span className="mt-1 block text-xs leading-relaxed text-faint">{hint}</span>
        </span>
      </legend>
      <div className="grid gap-2">{children}</div>
    </fieldset>
  )
}

const money = (usd: number | null) => (usd === null ? 'unknown' : `≈ ${fmtMoney(usd)}`)

/** Pick the script models, voice and per-reel budget for the next version; cost updates as you choose. */
export function VersionBuilderForm({ data }: { data: BuilderData }) {
  const [state, formAction] = useActionState(createReelVersionAction, null)
  const models = useMemo(
    () => new Map<string, BuilderModel>(data.models.map((m) => [m.id, m])),
    [data.models],
  )
  const [baseLabel, setBaseLabel] = useState(data.liveLabel ?? data.bases[0]?.label ?? '')
  const base = data.bases.find((b) => b.label === baseLabel) ?? data.bases[0]
  const [script, setScript] = useState<ScriptMethod>(
    defaultScriptMethod(base?.scriptMethod ?? 'lesson'),
  )
  const [writer, setWriter] = useState(base?.roles.writer.model ?? data.models[0]?.id ?? '')
  const [helpers, setHelpers] = useState<Helpers>('same')
  const [voice, setVoice] = useState<Voice>(base?.voiceEngine ?? 'qwen')
  const [budgetTyped, setBudgetTyped] = useState<string | null>(null)

  if (!base) return <p className="text-xs text-warn">There is no version to start from yet.</p>

  const estimateFor = (writerId: string, helpersChoice: Helpers): number | null => {
    try {
      const roles = chooseRoles(base.roles, { writer: writerId, helpers: helpersChoice }, models)
      return estimateReelUsd(roles, data.tokens, models)
    } catch {
      return null
    }
  }
  const estimate = estimateFor(writer, helpers)
  const suggested = suggestedPerReelUsd(estimate)
  const perReel = budgetTyped === null ? suggested : Number(budgetTyped)
  const perDay = perReel > 0 ? reelsPerDay(data.dailyCapUsd, perReel, estimate) : 0
  const keptModel = base.roles.planner.model
  const writerModels = data.models.filter((m) => modelHint(m.id) !== null || m.id === writer)

  return (
    <form action={formAction} className="max-w-3xl">
      <input type="hidden" name="returnTo" value={ADMIN_ROUTES.reelVersion} />
      <input type="hidden" name="perReelUsd" value={String(perReel)} />

      <Step
        title="Start from"
        hint="The new version copies everything from this one, then applies your choices below."
      >
        <select
          name="base"
          value={baseLabel}
          onChange={(e) => {
            setBaseLabel(e.target.value)
            setBudgetTyped(null)
            const next = data.bases.find((b) => b.label === e.target.value)
            if (next) setScript(defaultScriptMethod(next.scriptMethod))
          }}
          className={`${input} max-w-xs`}
        >
          {data.bases.map((b) => (
            <option key={b.label} value={b.label}>
              {b.label}
              {b.label === data.liveLabel ? ' (live)' : b.status === 'draft' ? ' (draft)' : ''}
            </option>
          ))}
        </select>
      </Step>

      <Step
        title="Script"
        hint="How the story gets written from the scraped pages. Switch any time with a new version."
      >
        {(['simple', 'complex', 'lesson'] as const).map((m) => (
          <Choice
            key={m}
            name="script"
            value={m}
            checked={script === m}
            onChange={() => setScript(m)}
            title={SCRIPT_METHOD_LABELS[m].name}
            detail={SCRIPT_METHOD_LABELS[m].hint}
          />
        ))}
      </Step>

      <Step
        title="Script writer"
        hint="Writes the narration, so it decides how the reel sounds. Cost is per reel."
      >
        {writerModels.map((m) => (
          <Choice
            key={m.id}
            name="writer"
            value={m.id}
            checked={writer === m.id}
            onChange={() => {
              setWriter(m.id)
              setBudgetTyped(null)
            }}
            title={modelName(m.id)}
            detail={[modelHint(m.id), `${money(estimateFor(m.id, helpers))} a reel`]
              .filter(Boolean)
              .join(' · ')}
          />
        ))}
      </Step>

      <Step
        title="Planner and fixer"
        hint="Plan the scenes and repair any that fail checks. They use far fewer words than the writer."
      >
        <Choice
          name="helpers"
          value="same"
          checked={helpers === 'same'}
          onChange={() => {
            setHelpers('same')
            setBudgetTyped(null)
          }}
          title="Same as the writer"
          detail={`${money(estimateFor(writer, 'same'))} a reel`}
        />
        <Choice
          name="helpers"
          value="keep"
          checked={helpers === 'keep'}
          onChange={() => {
            setHelpers('keep')
            setBudgetTyped(null)
          }}
          title={`Keep ${modelName(keptModel)}`}
          detail={`Cheaper · ${money(estimateFor(writer, 'keep'))} a reel`}
        />
      </Step>

      <Step title="Voice" hint="Who reads the script out loud.">
        <Choice
          name="voice"
          value="qwen"
          checked={voice === 'qwen'}
          onChange={() => setVoice('qwen')}
          title="Qwen genz"
          detail={`Natural, energetic · about ${fmtMoney(QWEN_VOICE_USD)} a reel in GPU · falls back to Edge`}
        />
        <Choice
          name="voice"
          value="edge"
          checked={voice === 'edge'}
          onChange={() => setVoice('edge')}
          title="Edge"
          detail="Free, flatter delivery"
        />
      </Step>

      <Step
        title="Max spend per reel"
        hint="The box stops a reel that costs more, and holds this much of the daily budget before each reel starts."
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[13px] text-muted">$</span>
          <input
            type="number"
            min={0.05}
            max={10}
            step={0.05}
            value={budgetTyped ?? suggested.toFixed(2)}
            onChange={(e) => setBudgetTyped(e.target.value)}
            className={`${input} w-28 tabular-nums`}
            aria-label="Max spend per reel in USD"
          />
          {budgetTyped !== null ? (
            <button type="button" className={button} onClick={() => setBudgetTyped(null)}>
              Use suggested {fmtMoney(suggested)}
            </button>
          ) : (
            <span className="text-xs text-faint">Suggested: about twice the expected cost</span>
          )}
        </div>
      </Step>

      <div className="sticky bottom-4 mt-2 rounded-lg border border-line bg-surface p-5 shadow-lg">
        <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
          <p className="text-[13px]">
            <span className="text-faint">Cost per reel </span>
            <span className="font-semibold tabular-nums">{money(estimate)}</span>
          </p>
          <p className="text-[13px]">
            <span className="text-faint">
              Fits in your {fmtMoney(data.dailyCapUsd)} daily budget{' '}
            </span>
            <span className="font-semibold tabular-nums">
              about {perDay} reel{perDay === 1 ? '' : 's'} a day
            </span>
          </p>
        </div>
        <p className="mt-1.5 text-xs text-faint">
          {data.tokens.reels > 0
            ? `Estimated from the words the last ${data.tokens.reels} craft reels used. A different model can write more or less, so the real cost may differ.`
            : 'No craft reels in the last week to estimate from.'}
          {perDay <= 1 ? ' Raise the daily budget on the Essentials tab to make more.' : ''}
        </p>
        {state && !state.ok ? <p className="mt-3 text-xs text-danger">{state.message}</p> : null}
        <div className="mt-4 flex flex-wrap gap-2">
          <SubmitButton
            className={buttonPrimary}
            pendingLabel="Saving"
            confirm="Make this the live version? New reels use it from the next job. You can switch back in one click."
            formAction={(fd) => {
              fd.set('then', 'activate')
              return formAction(fd)
            }}
          >
            Save and make live
          </SubmitButton>
          <SubmitButton
            className={button}
            pendingLabel="Saving"
            formAction={(fd) => {
              fd.set('then', 'draft')
              return formAction(fd)
            }}
          >
            Save as draft
          </SubmitButton>
        </div>
      </div>
    </form>
  )
}
