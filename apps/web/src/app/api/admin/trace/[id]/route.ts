import { loadRawTrace } from '@/server/admin/run-trace'
import { adminTraceRoute } from '@/server/admin/trace-route'
import { cfEnv } from '@/server/cf'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'

export const dynamic = 'force-dynamic'

export const GET = adminTraceRoute((id) =>
  loadRawTrace(getDb(), cfEnv()?.TRACES, id, routeLog('api/admin/trace')),
)
