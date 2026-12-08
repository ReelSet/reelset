import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'
import { fakeDb } from './fake-db'
import { setPostInsights } from './instagram-post.repo'

// Runs the real compiled UPDATE on Postgres: parameter typing bugs never show against a fake.
async function runOnPostgres(postedHoursAgo: number, views3d: number | null, views: number) {
  const pg = new PGlite()
  await pg.exec(`create table instagram_post (
    id text primary key, posted_at timestamptz, view_count int, reach int, saves int, shares int,
    insights_at timestamptz, views_3d int, views_3d_at timestamptz)`)
  await pg.query(
    `insert into instagram_post (id, posted_at, views_3d) values ('a', now() - make_interval(hours => $1), $2)`,
    [postedHoursAgo, views3d],
  )
  const captured: { sql: string; params: readonly unknown[] }[] = []
  const { db } = fakeDb((sql, params) => {
    captured.push({ sql, params })
    return []
  })
  await setPostInsights(db, 'a', { views, reach: 9, saves: 1, shares: 2 })
  await pg.query(captured[0]!.sql, [...captured[0]!.params])
  const row = (await pg.query<{ view_count: number; views_3d: number | null }>(
    `select view_count, views_3d from instagram_post where id = 'a'`,
  )).rows[0]!
  await pg.close()
  return row
}

describe('views_3d snapshot on Postgres', () => {
  it('stores the views of a post 72 to 120 hours old', async () => {
    expect(await runOnPostgres(80, null, 500)).toEqual({ view_count: 500, views_3d: 500 })
  })

  it('leaves a younger post without a snapshot', async () => {
    expect(await runOnPostgres(10, null, 500)).toEqual({ view_count: 500, views_3d: null })
  })

  it('never overwrites an existing snapshot', async () => {
    expect(await runOnPostgres(100, 300, 500)).toEqual({ view_count: 500, views_3d: 300 })
  })
})
