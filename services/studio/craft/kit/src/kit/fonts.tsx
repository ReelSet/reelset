import { useEffect, useState, type ReactNode } from 'react'
import { continueRender, delayRender, staticFile } from 'remotion'
import { FONT_FACES } from './font-faces'

export type Fam = 'BrikX' | 'BrikB' | 'MonoM' | 'MonoB' | 'SerifI' | 'Geist' | 'Inter'

export const STACK: Record<Fam, string> = {
  BrikX: 'BrikX, Geist, sans-serif',
  BrikB: 'BrikB, Geist, sans-serif',
  MonoM: 'MonoM, monospace',
  MonoB: 'MonoB, monospace',
  SerifI: 'SerifI, serif',
  Geist: 'Geist, sans-serif',
  Inter: 'Inter, Geist, sans-serif',
}

let loading: Promise<void> | null = null
let loaded = false

export function loadFonts(): Promise<void> {
  loading ??= Promise.all(
    FONT_FACES.map(async ({ family, file, weight }) => {
      const face = new FontFace(
        family,
        `url(${staticFile(`fonts/${file}`)}) format('woff2')`,
        weight ? { weight } : {},
      )
      await face.load()
      document.fonts.add(face)
    }),
  ).then(() => {
    loaded = true
  })
  return loading
}

export const fontsReady = () => loaded

/** Renders children only once every face is loaded, so text measurement never uses a fallback font. */
export function FontGate({ children }: { children: ReactNode }) {
  const [handle] = useState(() => delayRender('fonts'))
  const [ready, setReady] = useState(loaded)
  useEffect(() => {
    loadFonts()
      .then(() => {
        setReady(true)
        continueRender(handle)
      })
      .catch((err) => {
        console.error('font load failed', err)
        continueRender(handle)
      })
  }, [handle])
  return ready ? <>{children}</> : null
}
