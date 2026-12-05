import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createConfinement } from './confine.js'
import { UserError } from './errors.js'

let base: string
let root: string
let outside: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'confine-')))
  root = join(base, 'jobs')
  outside = join(base, 'outside')
  mkdirSync(join(root, 'job1', 'out'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.mp4'), 'x')
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('project', () => {
  it('accepts a directory under the jobs root and returns its real path', () => {
    const c = createConfinement([root])
    expect(c.project(join(root, 'job1'))).toBe(join(root, 'job1'))
  })

  it('refuses relative paths, non-strings and missing dirs', () => {
    const c = createConfinement([root])
    expect(() => c.project('job1')).toThrow(UserError)
    expect(() => c.project(42)).toThrow(UserError)
    expect(() => c.project(join(root, 'nope'))).toThrow(UserError)
  })

  it('refuses the root itself, siblings that share a prefix, and ..', () => {
    mkdirSync(join(base, 'jobs-evil', 'j'), { recursive: true })
    const c = createConfinement([root])
    expect(() => c.project(root)).toThrow(UserError)
    expect(() => c.project(join(base, 'jobs-evil', 'j'))).toThrow(UserError)
    expect(() => c.project(join(root, 'job1', '..', '..', 'outside'))).toThrow(UserError)
  })

  it('refuses a job directory that is a symlink to outside the root', () => {
    symlinkSync(outside, join(root, 'link'))
    expect(() => createConfinement([root]).project(join(root, 'link'))).toThrow(UserError)
  })

  it('accepts a symlinked root and any of several roots', () => {
    const alias = join(base, 'alias')
    symlinkSync(root, alias)
    const c = createConfinement([alias, join(base, 'other')])
    expect(c.project(join(alias, 'job1'))).toBe(join(root, 'job1'))
  })
})

describe('out and in paths', () => {
  const project = () => join(root, 'job1')

  it('resolves a relative output inside the project and checks the extension', () => {
    const c = createConfinement([root])
    expect(c.out(project(), 'out/final.mp4', ['.mp4'])).toBe(join(project(), 'out', 'final.mp4'))
    expect(() => c.out(project(), 'out/final.sh', ['.mp4'])).toThrow(UserError)
    expect(() => c.out(project(), '', ['.mp4'])).toThrow(UserError)
    expect(() => c.out(project(), undefined, ['.mp4'])).toThrow(UserError)
  })

  it('refuses .. and absolute paths that leave the project', () => {
    const c = createConfinement([root])
    expect(() => c.out(project(), '../job2/out.mp4', ['.mp4'])).toThrow(UserError)
    expect(() => c.out(project(), join(outside, 'x.mp4'), ['.mp4'])).toThrow(UserError)
  })

  it('refuses an output below a symlinked directory that points outside', () => {
    symlinkSync(outside, join(project(), 'escape'))
    const c = createConfinement([root])
    expect(() => c.out(project(), 'escape/new.mp4', ['.mp4'])).toThrow(UserError)
    expect(() => c.out(project(), 'escape/secret.mp4', ['.mp4'])).toThrow(UserError)
  })

  it('refuses an output that is itself a symlink, even a dangling one', () => {
    symlinkSync(join(outside, 'missing.mp4'), join(project(), 'out', 'dangling.mp4'))
    symlinkSync(join(outside, 'secret.mp4'), join(project(), 'out', 'linked.mp4'))
    const c = createConfinement([root])
    expect(() => c.out(project(), 'out/dangling.mp4', ['.mp4'])).toThrow(UserError)
    expect(() => c.out(project(), 'out/linked.mp4', ['.mp4'])).toThrow(UserError)
  })

  it('reads only existing files that really live inside the project', () => {
    writeFileSync(join(project(), 'out', 'reel.mp4'), 'x')
    symlinkSync(join(outside, 'secret.mp4'), join(project(), 'out', 'stolen.mp4'))
    const c = createConfinement([root])
    expect(c.existing(project(), 'out/reel.mp4', ['.mp4'])).toBe(join(project(), 'out', 'reel.mp4'))
    expect(() => c.existing(project(), 'out/stolen.mp4', ['.mp4'])).toThrow(UserError)
    expect(() => c.existing(project(), 'out/absent.mp4', ['.mp4'])).toThrow(UserError)
    expect(() => c.existing(project(), '../../outside/secret.mp4', ['.mp4'])).toThrow(UserError)
  })
})
