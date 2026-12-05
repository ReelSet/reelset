import { errorFields } from '@reelset/core'
import { adminApiDenial, adminJson } from '@/server/admin/api-guard'
import { routeLog } from '@/server/logger'

/** GET handler for /api/admin/craft: admin-only, never cached. The loader returns metadata only. */
export function craftOverviewRoute<T>(load: () => Promise<T>) {
  return async function GET(): Promise<Response> {
    const log = routeLog('api/admin/craft')
    const denied = await adminApiDenial(log)
    if (denied) return denied
    try {
      return adminJson(await load())
    } catch (err) {
      log.error(errorFields(err), 'admin craft overview failed')
      return adminJson({ error: 'internal' }, 500)
    }
  }
}
