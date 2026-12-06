import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROUTES,
  NAV_GROUPS,
  PIPELINE_TABS,
  SETTINGS_TABS,
  activeTabHref,
  isActivePath,
  isGroupActive,
  navBadges,
} from './nav'
import { safeAdminPath } from './retry'

const group = (key: string) => NAV_GROUPS.find((g) => g.key === key)!

describe('isActivePath', () => {
  it('matches the index only exactly', () => {
    expect(isActivePath('/admin', ADMIN_ROUTES.overview)).toBe(true)
    expect(isActivePath('/admin/spend', ADMIN_ROUTES.overview)).toBe(false)
  })

  it('matches nested paths by segment', () => {
    expect(isActivePath('/admin/director/edit', ADMIN_ROUTES.director)).toBe(true)
    expect(isActivePath('/admin/directors', ADMIN_ROUTES.director)).toBe(false)
  })

  it('treats the admin-host spelling without the prefix the same', () => {
    expect(isActivePath('/', ADMIN_ROUTES.overview)).toBe(true)
    expect(isActivePath('/spend', ADMIN_ROUTES.spend)).toBe(true)
    expect(isActivePath('/spend', ADMIN_ROUTES.overview)).toBe(false)
  })
})

describe('isGroupActive', () => {
  it('marks the group owning the current tab', () => {
    expect(isGroupActive('/admin/renders', group('pipeline'))).toBe(true)
    expect(isGroupActive('/admin/renders', group('overview'))).toBe(false)
    expect(isGroupActive('/admin', group('overview'))).toBe(true)
    expect(isGroupActive('/admin/director', group('settings'))).toBe(true)
  })

  it('keeps the Renders tab lit on a run trace page', () => {
    const tabs = group('pipeline').tabs
    const path = `${ADMIN_ROUTES.trace}/11111111-1111-4111-8111-111111111111`
    expect(isGroupActive(path, group('pipeline'))).toBe(true)
    expect(activeTabHref(path, tabs)).toBe(ADMIN_ROUTES.renders)
  })
})

describe('navBadges', () => {
  it('sums generate queues and maps the rest', () => {
    expect(
      navBadges({
        failedItems: 2,
        failedInstagramPosts: 1,
        openUpgradeRequests: 3,
        openReelRequests: 4,
        pendingFeedSubmissions: 5,
        gateAwaitingReview: 40,
      }),
    ).toEqual({ pipeline: 2, instagram: 1, generate: 12 })
  })
})

describe('gate routes', () => {
  it('lists the review queue under Pipeline and its settings under Settings > Advanced', () => {
    expect(PIPELINE_TABS).toContainEqual({ href: ADMIN_ROUTES.gate, label: 'Gate' })
    expect(activeTabHref(ADMIN_ROUTES.gateSettings, SETTINGS_TABS)).toBe(ADMIN_ROUTES.settings)
  })

  it('never lights up both groups for one page', () => {
    expect(isGroupActive(ADMIN_ROUTES.gate, group('pipeline'))).toBe(true)
    expect(isGroupActive(ADMIN_ROUTES.gate, group('settings'))).toBe(false)
    expect(isGroupActive(ADMIN_ROUTES.gateSettings, group('settings'))).toBe(true)
    expect(isGroupActive(ADMIN_ROUTES.gateSettings, group('pipeline'))).toBe(false)
    expect(isActivePath(ADMIN_ROUTES.gateSettings, ADMIN_ROUTES.gate)).toBe(false)
  })

  it('are accepted as redirect targets for their forms', () => {
    const queue = `${ADMIN_ROUTES.gate}?review=all&by=explore&page=2`
    expect(safeAdminPath(queue)).toBe(queue)
    const starred = ADMIN_ROUTES.gate + '?q=c*+%3Cb%3E%27x'
    expect(safeAdminPath(starred)).toBe(starred)
    expect(safeAdminPath(`${ADMIN_ROUTES.gate}?q=<script>`)).toBe(ADMIN_ROUTES.pipeline)
    expect(safeAdminPath(ADMIN_ROUTES.gateSettings)).toBe(ADMIN_ROUTES.gateSettings)
  })
})

describe('activeTabHref', () => {
  it('lights only the nested Insights tab, not its parent Queue tab', () => {
    const tabs = group('instagram').tabs
    expect(activeTabHref(ADMIN_ROUTES.instagramInsights, tabs)).toBe(ADMIN_ROUTES.instagramInsights)
    expect(activeTabHref(ADMIN_ROUTES.instagram, tabs)).toBe(ADMIN_ROUTES.instagram)
    expect(activeTabHref('/admin/spend', tabs)).toBeNull()
  })
})

describe('settings tabs', () => {
  it('has two tabs and opens on Essentials', () => {
    expect(SETTINGS_TABS.map((t) => t.label)).toEqual(['Essentials', 'Advanced'])
    expect(group('settings').href).toBe(ADMIN_ROUTES.reelVersion)
    expect(isGroupActive(ADMIN_ROUTES.reelVersion, group('settings'))).toBe(true)
  })

  it('lights Essentials for the new version page and Advanced for gate and director pages', () => {
    const tabs = SETTINGS_TABS
    expect(activeTabHref(`${ADMIN_ROUTES.reelVersion}/new`, tabs)).toBe(ADMIN_ROUTES.reelVersion)
    expect(activeTabHref(ADMIN_ROUTES.settings, tabs)).toBe(ADMIN_ROUTES.settings)
    expect(activeTabHref(ADMIN_ROUTES.director, tabs)).toBe(ADMIN_ROUTES.settings)
    expect(isGroupActive(ADMIN_ROUTES.director, group('settings'))).toBe(true)
  })
})
