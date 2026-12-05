import { readFile } from 'node:fs/promises'
import { freemem, loadavg, totalmem } from 'node:os'

const MB = 1024 * 1024

export function parseMemAvailableMb(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(meminfo)
  return m ? Math.floor(Number(m[1]) / 1024) : null
}

/** Free memory the way the kernel counts it (MemAvailable), so cache and swap-backed pages count. */
export async function readFreeMemMb(
  read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8'),
): Promise<number> {
  try {
    const parsed = parseMemAvailableMb(await read('/proc/meminfo'))
    if (parsed !== null) return parsed
  } catch {
    // not Linux: fall through to the os figure
  }
  return Math.floor(freemem() / MB)
}

export type SystemSample = {
  freeMemMb: number
  memTotalMb: number
  memUsedMb: number
  swapUsedMb: number
  load1: number
}

const kbLine = (meminfo: string, key: string): number | null => {
  const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB\\s*$`, 'm').exec(meminfo)
  return m ? Number(m[1]) : null
}

export function parseLoad1(loadavg: string): number | null {
  const first = loadavg.trim().split(/\s+/)[0]
  const value = first === undefined || first === '' ? NaN : Number(first)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** What /health reports: memory the way the kernel counts it, swap in use, and the 1-minute load. */
export async function readSystemSample(
  read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8'),
): Promise<SystemSample> {
  let mem: Pick<SystemSample, 'freeMemMb' | 'memTotalMb' | 'memUsedMb' | 'swapUsedMb'> | null = null
  try {
    const text = await read('/proc/meminfo')
    const total = kbLine(text, 'MemTotal')
    const available = kbLine(text, 'MemAvailable')
    if (total !== null && available !== null) {
      const swapTotal = kbLine(text, 'SwapTotal') ?? 0
      const swapFree = kbLine(text, 'SwapFree') ?? swapTotal
      mem = {
        freeMemMb: Math.floor(available / 1024),
        memTotalMb: Math.floor(total / 1024),
        memUsedMb: Math.max(0, Math.floor((total - available) / 1024)),
        swapUsedMb: Math.max(0, Math.floor((swapTotal - swapFree) / 1024)),
      }
    }
  } catch {
    // not Linux: use the os figures
  }
  mem ??= {
    freeMemMb: Math.floor(freemem() / MB),
    memTotalMb: Math.floor(totalmem() / MB),
    memUsedMb: Math.max(0, Math.floor((totalmem() - freemem()) / MB)),
    swapUsedMb: 0,
  }
  let load1: number | null = null
  try {
    load1 = parseLoad1(await read('/proc/loadavg'))
  } catch {
    // fall through to the os figure
  }
  return { ...mem, load1: load1 ?? loadavg()[0] ?? 0 }
}
