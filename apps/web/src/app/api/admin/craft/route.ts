import { craftOverview } from '@/server/admin/craft'
import { craftOverviewRoute } from '@/server/admin/craft-route'
import { getDb } from '@/server/db'
import { routeLog } from '@/server/logger'

export const dynamic = 'force-dynamic'

export const GET = craftOverviewRoute(() => craftOverview(getDb(), routeLog('api/admin/craft')))
