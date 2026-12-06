import { errorFields } from '@reelset/core'
import { z } from 'zod'
import { adminApiDenial, adminJson } from '@/server/admin/api-guard'
import { routeLog } from '@/server/logger'

const idSchema = z.guid()

type Context = { params: Promise<{ id: string }> }

/**
 * GET handler for /api/admin/trace/[id]: the stored trace file as it is. Admin-only, guid-validated
 * and never cached. `?download=1` makes the browser save it instead of showing it.
 */
export function adminTraceRoute(load: (id: string) => Promise<string | null>) {
  return async function GET(request: Request, ctx: Context): Promise<Response> {
    const log = routeLog('api/admin/trace')
    const denied = await adminApiDenial(log)
    if (denied) return denied
    const parsed = idSchema.safeParse((await ctx.params).id)
    if (!parsed.success) return adminJson({ error: 'invalid_id' }, 400)
    const id = parsed.data
    try {
      const raw = await load(id)
      if (raw === null) return adminJson({ error: 'not_found' }, 404)
      const download = new URL(request.url).searchParams.get('download') === '1'
      return new Response(raw, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          ...(download
            ? { 'content-disposition': `attachment; filename="run-trace-${id}.json"` }
            : {}),
        },
      })
    } catch (err) {
      log.error({ ...errorFields(err), id }, 'admin trace failed')
      return adminJson({ error: 'internal' }, 500)
    }
  }
}
