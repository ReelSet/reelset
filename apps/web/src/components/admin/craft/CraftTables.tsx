import {
  activateProfileAction,
  rollbackProfileAction,
  setModelEnabledAction,
} from '@/app/admin/craft-actions'
import { SubmitButton } from '@/components/admin/SubmitButton'
import { Empty, Status, Table, button, td, th } from '@/components/admin/ui'
import { fmtDate } from '@/lib/admin/format'
import { ADMIN_ROUTES } from '@/lib/admin/nav'
import type { CraftOverview } from '@/server/admin/craft'

const usd = (n: number) => `$${n}`

function Hidden({ values }: { values: Record<string, string> }) {
  return (
    <>
      {Object.entries(values).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <input type="hidden" name="returnTo" value={ADMIN_ROUTES.craft} />
    </>
  )
}

export function ProfilesTable({
  profiles,
  tz,
}: {
  profiles: CraftOverview['profiles']
  tz: string
}) {
  if (profiles.length === 0) {
    return <Empty>No profiles yet. Push a draft with lab/scripts/craft-push.ts.</Empty>
  }
  return (
    <Table>
      <thead>
        <tr>
          <th className={th}>Profile</th>
          <th className={th}>Status</th>
          <th className={th}>Created</th>
          <th className={th}>Activated</th>
          <th className={th} />
        </tr>
      </thead>
      <tbody>
        {profiles.map((p) => (
          <tr key={`${p.name}@${p.version}`}>
            <td className={`${td} font-mono`}>
              {p.name}@{p.version}
            </td>
            <td className={td}>
              <Status value={p.status} />
            </td>
            <td className={`${td} text-muted`}>{fmtDate(p.createdAt, tz)}</td>
            <td className={`${td} text-muted`}>
              {p.activatedAt ? fmtDate(p.activatedAt, tz) : '-'}
            </td>
            <td className={td}>
              <div className="flex gap-1.5">
                {p.status !== 'active' ? (
                  <form action={activateProfileAction}>
                    <Hidden values={{ name: p.name, version: String(p.version) }} />
                    <SubmitButton
                      className={button}
                      pendingLabel="Checking"
                      confirm={`Activate ${p.name}@${p.version}? New craft renders use it from the next job.`}
                    >
                      Activate
                    </SubmitButton>
                  </form>
                ) : null}
                {p.rollbackTo !== null ? (
                  <form action={rollbackProfileAction}>
                    <Hidden values={{ name: p.name }} />
                    <SubmitButton
                      className={button}
                      pendingLabel="Rolling back"
                      confirm={`Roll ${p.name} back to version ${p.rollbackTo}?`}
                    >
                      Roll back to {p.rollbackTo}
                    </SubmitButton>
                  </form>
                ) : null}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

export function ModelsTable({ models, tz }: { models: CraftOverview['models']; tz: string }) {
  if (models.length === 0) return <Empty>No models yet. lab/profiles/models.json lists them.</Empty>
  return (
    <Table>
      <thead>
        <tr>
          <th className={th}>Model</th>
          <th className={th}>API model</th>
          <th className={th}>In / out per MTok</th>
          <th className={th}>Cache r / w</th>
          <th className={th}>Peak</th>
          <th className={th}>Vision</th>
          <th className={th}>Max out</th>
          <th className={th}>Updated</th>
          <th className={th} />
        </tr>
      </thead>
      <tbody>
        {models.map((m) => (
          <tr key={m.id} className={m.enabled ? '' : 'opacity-60'}>
            <td className={`${td} font-mono`}>{m.id}</td>
            <td className={`${td} font-mono text-muted`}>{m.apiModel}</td>
            <td className={`${td} tabular-nums`}>
              {usd(m.price.input)} / {usd(m.price.output)}
            </td>
            <td className={`${td} tabular-nums text-muted`}>
              {usd(m.price.cacheRead)} / {usd(m.price.cacheWrite)}
            </td>
            <td className={`${td} text-muted`}>
              {m.price.peak ? `x${m.price.peak.factor} ${m.price.peak.utcHours.length}h UTC` : '-'}
            </td>
            <td className={td}>{m.vision ? 'yes' : 'no'}</td>
            <td className={`${td} tabular-nums text-muted`}>{m.maxOutput}</td>
            <td className={`${td} text-muted`}>{fmtDate(m.updatedAt, tz)}</td>
            <td className={td}>
              <form action={setModelEnabledAction}>
                <Hidden values={{ id: m.id, enabled: String(!m.enabled) }} />
                <SubmitButton className={button} pendingLabel="Saving">
                  {m.enabled ? 'Disable' : 'Enable'}
                </SubmitButton>
              </form>
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

export function PromptsTable({ prompts, tz }: { prompts: CraftOverview['prompts']; tz: string }) {
  if (prompts.length === 0) return <Empty>No prompts yet. Push them with craft-push.</Empty>
  return (
    <Table>
      <thead>
        <tr>
          <th className={th}>Name</th>
          <th className={th}>Version</th>
          <th className={th}>Kind</th>
          <th className={th}>sha256</th>
          <th className={th}>Added</th>
        </tr>
      </thead>
      <tbody>
        {prompts.map((p) => (
          <tr key={`${p.name}@${p.version}`}>
            <td className={`${td} font-mono`}>{p.name}</td>
            <td className={`${td} tabular-nums`}>{p.version}</td>
            <td className={`${td} text-muted`}>{p.kind}</td>
            <td className={`${td} font-mono text-xs text-muted`} title={p.sha256}>
              {p.sha256.slice(0, 12)}
            </td>
            <td className={`${td} text-muted`}>{fmtDate(p.createdAt, tz)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}
