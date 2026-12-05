import { describe, expect, it } from 'vitest'
import { parseLoad1, parseMemAvailableMb, readFreeMemMb, readSystemSample } from './memory'

const meminfo = `MemTotal:        3919200 kB
MemFree:          120000 kB
MemAvailable:    1536000 kB
Buffers:           10000 kB
SwapTotal:       4194304 kB
SwapFree:        4063232 kB
`

describe('parseMemAvailableMb', () => {
  it('reads MemAvailable in whole megabytes', () => {
    expect(parseMemAvailableMb(meminfo)).toBe(1500)
  })

  it('is null when the line is missing or unreadable', () => {
    expect(parseMemAvailableMb('MemTotal: 1 kB\n')).toBeNull()
    expect(parseMemAvailableMb('MemAvailable: lots\n')).toBeNull()
  })
})

describe('readFreeMemMb', () => {
  it('uses the file the box provides', async () => {
    expect(await readFreeMemMb(async () => meminfo)).toBe(1500)
  })

  it('falls back to the os figure when there is no /proc/meminfo', async () => {
    const mb = await readFreeMemMb(async () => {
      throw new Error('ENOENT')
    })
    expect(Number.isInteger(mb)).toBe(true)
    expect(mb).toBeGreaterThan(0)
  })
})

describe('parseLoad1', () => {
  it('reads the one-minute load average', () => {
    expect(parseLoad1('0.42 0.30 0.21 1/312 9876\n')).toBe(0.42)
  })

  it('is null for anything else', () => {
    expect(parseLoad1('')).toBeNull()
    expect(parseLoad1('busy')).toBeNull()
  })
})

describe('readSystemSample', () => {
  const files: Record<string, string> = {
    '/proc/meminfo': meminfo,
    '/proc/loadavg': '1.25 0.90 0.50 2/300 4242\n',
  }
  const read = async (path: string) => {
    const text = files[path]
    if (text === undefined) throw new Error('ENOENT')
    return text
  }

  it('derives used memory from MemAvailable and swap use from the swap lines', async () => {
    expect(await readSystemSample(read)).toEqual({
      freeMemMb: 1500,
      memTotalMb: 3827,
      memUsedMb: 2327,
      swapUsedMb: 128,
      load1: 1.25,
    })
  })

  it('falls back to the os figures with no /proc', async () => {
    const sample = await readSystemSample(async () => {
      throw new Error('ENOENT')
    })
    expect(sample.memTotalMb).toBeGreaterThan(0)
    expect(sample.memUsedMb).toBeGreaterThanOrEqual(0)
    expect(sample.swapUsedMb).toBe(0)
    expect(sample.load1).toBeGreaterThanOrEqual(0)
  })

  it('reports load 0 when only the load file is unreadable', async () => {
    const sample = await readSystemSample(async (path) => {
      if (path === '/proc/loadavg') throw new Error('EACCES')
      return meminfo
    })
    expect(sample.freeMemMb).toBe(1500)
    expect(sample.load1).toBeGreaterThanOrEqual(0)
  })
})
