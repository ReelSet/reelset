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

const { craftOverviewRoute } = await import('./craft-route')
const { UnauthorizedError, ForbiddenError } = await import('@/server/auth')

describe('craftOverviewRoute', () => {
  const load = vi.fn()
  const GET = craftOverviewRoute(load)

  beforeEach(() => {
    vi.clearAllMocks()
    requireAdmin.mockResolvedValue({ id: 'admin' })
  })

  it('returns 401 for anonymous callers without loading anything', async () => {
    requireAdmin.mockRejectedValue(new UnauthorizedError('/login'))
    expect((await GET()).status).toBe(401)
    expect(load).not.toHaveBeenCalled()
  })

  it('returns 403 for non-admins', async () => {
    requireAdmin.mockRejectedValue(new ForbiddenError())
    expect((await GET()).status).toBe(403)
    expect(load).not.toHaveBeenCalled()
  })

  it('returns the overview uncached', async () => {
    load.mockResolvedValue({ profiles: [] })
    const res = await GET()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(await res.json()).toEqual({ profiles: [] })
  })

  it('hides loader failures behind a generic 500', async () => {
    load.mockRejectedValue(new Error('postgres://user:secret@host'))
    const res = await GET()
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('secret')
  })
})
