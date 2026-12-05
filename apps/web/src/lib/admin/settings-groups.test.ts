import { SETTINGS } from '@reelset/core'
import { describe, expect, it } from 'vitest'
import {
  OTHER_SECTION_ID,
  REEL_VERSION_KEYS,
  SECTION_SPECS,
  groupSettingFields,
  isWideField,
  specKeys,
} from './settings-groups'
import { settingFields, type SettingField } from './settings-form'

const keysOf = (sections: ReturnType<typeof groupSettingFields>) =>
  sections.flatMap((s) => s.rows.flatMap((row) => row.map((f) => f.def.key)))

describe('groupSettingFields', () => {
  it('places every setting in exactly one section, or on the Reel version tab', () => {
    const placed = [...keysOf(groupSettingFields(settingFields())), ...REEL_VERSION_KEYS]
    const all = settingFields().map((f) => f.def.key)
    expect([...placed].sort()).toEqual([...all].sort())
    expect(new Set(placed).size).toBe(placed.length)
  })

  it('names only keys that exist, so a typo or a removed setting is caught', () => {
    const known = new Set(Object.values(SETTINGS).map((s) => s.key))
    expect(specKeys().filter((key) => !known.has(key))).toEqual([])
    expect(new Set(specKeys()).size).toBe(specKeys().length)
  })

  it('keeps a setting nobody mapped visible under Other', () => {
    const fields = settingFields()
    const extra: SettingField = {
      ...fields[0]!,
      def: { ...fields[0]!.def, key: 'brand_new_setting' },
      label: 'Brand new',
    }
    const sections = groupSettingFields([...fields, extra])
    const other = sections.find((s) => s.id === OTHER_SECTION_ID)
    expect(other?.rows.flat().map((f) => f.def.key)).toContain('brand_new_setting')
  })

  it('adds no Other section while everything is mapped, except pipeline_paused', () => {
    const other = groupSettingFields(settingFields()).find((s) => s.id === OTHER_SECTION_ID)
    expect(other?.rows.flat().map((f) => f.def.key)).toEqual(['pipeline_paused'])
  })

  it('pairs each count toggle with its threshold on one row', () => {
    const feed = groupSettingFields(settingFields()).find((s) => s.id === 'feed')
    const pairs = feed?.rows
      .filter((row) => row.length === 2)
      .map((row) => row.map((f) => f.def.key))
    expect(pairs).toEqual([
      ['show_view_count', 'view_count_threshold'],
      ['show_like_count', 'like_count_threshold'],
      ['show_save_count', 'save_count_threshold'],
    ])
  })

  it('collapses only the classic section', () => {
    const sections = groupSettingFields(settingFields())
    expect(sections.filter((s) => s.collapsed).map((s) => s.id)).toEqual(['classic'])
    expect(SECTION_SPECS.every((s) => s.rows.length > 0)).toBe(true)
  })

  it('drops sections whose fields are all absent', () => {
    const only = settingFields().filter((f) => f.def.key === 'admin_email')
    expect(groupSettingFields(only).map((s) => s.id)).toEqual(['admin'])
  })
})

describe('isWideField', () => {
  it('stacks lists and strings, keeps numbers and selects inline', () => {
    const kind = (key: string) => settingFields().find((f) => f.def.key === key)!
    expect(isWideField(kind('reddit_subreddits'))).toBe(true)
    expect(isWideField(kind('admin_email'))).toBe(true)
    expect(isWideField(kind('daily_reel_cap'))).toBe(false)
    expect(isWideField(kind('script_model'))).toBe(false)
  })
})
