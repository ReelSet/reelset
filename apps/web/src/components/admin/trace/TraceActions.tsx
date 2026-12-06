'use client'

import { useState } from 'react'
import { traceApiPath } from '@/lib/admin/run-trace'
import { button } from '@/components/admin/primitives'

type CopyState = 'idle' | 'busy' | 'copied' | 'error'

const LABEL: Record<CopyState, string> = {
  idle: 'Copy JSON',
  busy: 'Copying',
  copied: 'Copied',
  error: 'Could not copy',
}

/** Copies the stored trace file or downloads it; both go through the admin-only, uncached API. */
export function TraceActions({ renderId }: { renderId: string }) {
  const [state, setState] = useState<CopyState>('idle')

  async function copy() {
    setState('busy')
    try {
      const res = await fetch(traceApiPath(renderId), {
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!res.ok) throw new Error(String(res.status))
      await navigator.clipboard.writeText(await res.text())
      setState('copied')
    } catch {
      setState('error')
    }
    setTimeout(() => setState('idle'), 2000)
  }

  return (
    <div className="flex items-center gap-1.5">
      <button type="button" className={button} onClick={copy} disabled={state === 'busy'}>
        {LABEL[state]}
      </button>
      <a className={button} href={`${traceApiPath(renderId)}?download=1`} download>
        Download JSON
      </a>
    </div>
  )
}
