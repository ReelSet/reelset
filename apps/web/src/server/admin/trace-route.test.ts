import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireAdmin = vi.fn()
vi.mock('@/server/logger', () => ({
  routeLog: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
}))
vi.mock('@/server/auth', () => {
  class UnauthorizedError extends Error {
    constructor(readonly loginUrl: string) {
      super('unauthorized')
    }
  }
  class ForbiddenError extends Error {}
  return {
    UnauthorizedError,
    ForbiddenError,
    requireAdmin,
    authErrorResponse: (err: unknown) => {
      if (err instanceof UnauthorizedError) {
        return Response.json({ error: 'unauthorized', loginUrl: err.loginUrl }, { status: 401 })
      }
      if (err instanceof ForbiddenError)
        return Response.json({ error: 'forbidden' }, { status: 403 })
      return null
    },
  }
})

const { adminTraceRoute } = await import('./trace-route')
const { UnauthorizedError, ForbiddenError } = await import('@/server/auth')

const ID = '11111111-1111-4111-8111-111111111111'
const ctx = (id = ID) => ({ params: Promise.resolve({ id }) })
const req = (query = '') => new Request(`https://admin.test/api/admin/trace/${ID}${query}`)

describe('adminTraceRoute', () => {
  const load = vi.fn()
  const GET = adminTraceRoute(load)

  beforeEach(() => {
    vi.clearAllMocks()
    requireAdmin.mockResolvedValue({ id: 'admin' })
  })

  it('answers 401 to anonymous callers and never touches the trace', async () => {
    requireAdmin.mockRejectedValue(new UnauthorizedError('/login'))
    expect((await GET(req(), ctx())).status).toBe(401)
    expect(load).not.toHaveBeenCalled()
  })

  it('answers 403 to signed-in non-admins and never touches the trace', async () => {
    requireAdmin.mockRejectedValue(new ForbiddenError())
    const res = await GET(req(), ctx())
    expect(res.status).toBe(403)
    expect(load).not.toHaveBeenCalled()
    expect(await res.text()).not.toContain('prompt')
  })

  it('rejects an id that is not a guid before loading anything', async () => {
    expect((await GET(req(), ctx('../../etc'))).status).toBe(400)
    expect(load).not.toHaveBeenCalled()
  })

  it('answers 404 when there is no trace', async () => {
    load.mockResolvedValue(null)
    expect((await GET(req(), ctx())).status).toBe(404)
  })

  it('serves the file as JSON, uncached and not sniffable', async () => {
    load.mockResolvedValue('{"v":1}')
    const res = await GET(req(), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-disposition')).toBeNull()
    expect(await res.text()).toBe('{"v":1}')
    expect(load).toHaveBeenCalledWith(ID)
  })

  it('makes the browser save it on ?download=1', async () => {
    load.mockResolvedValue('{"v":1}')
    const res = await GET(req('?download=1'), ctx())
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="run-trace-${ID}.json"`,
    )
  })

  it('hides a loader failure behind a generic 500', async () => {
    load.mockRejectedValue(new Error('postgres://user:secret@host'))
    const res = await GET(req(), ctx())
    expect(res.status).toBe(500)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(JSON.stringify(await res.json())).not.toContain('secret')
  })
})
