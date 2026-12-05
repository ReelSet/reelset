import { lstatSync, realpathSync } from 'node:fs'
import { dirname, extname, isAbsolute, resolve, sep } from 'node:path'
import { UserError } from './errors.js'

const within = (path: string, base: string) => path === base || path.startsWith(base + sep)

function realOrResolve(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Real path of the deepest ancestor of `path` that exists. */
function deepestReal(path: string): string {
  let cur = path
  for (;;) {
    try {
      return realpathSync(cur)
    } catch {
      const up = dirname(cur)
      if (up === cur) return cur
      cur = up
    }
  }
}

function isSymlink(path: string) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function inProject(project: string, rel: unknown, exts: string[], what: string) {
  if (typeof rel !== 'string' || !rel) throw new UserError(`${what} is required`)
  const abs = resolve(project, rel)
  if (!abs.startsWith(project + sep)) throw new UserError(`${what} must stay inside the project`)
  if (!exts.includes(extname(abs).toLowerCase())) {
    throw new UserError(`${what} must end with ${exts.join(' or ')}`)
  }
  return abs
}

/**
 * Every path the render server reads or writes goes through here. The project is agent-written,
 * so symlinks inside it must never lead a write or read outside it.
 */
export function createConfinement(rootPaths: string[]) {
  const roots = rootPaths.map(realOrResolve)
  const rootList = rootPaths.join(' or ')

  return {
    roots,

    project(p: unknown) {
      if (typeof p !== 'string' || !isAbsolute(p))
        throw new UserError('project must be an absolute path')
      let real: string
      try {
        real = realpathSync(p)
      } catch {
        throw new UserError('project not found')
      }
      if (!roots.some((r) => real.startsWith(r + sep))) {
        throw new UserError(`project must live under ${rootList}`)
      }
      return real
    },

    /** A file the server will create or overwrite. */
    out(project: string, rel: unknown, exts: string[], what = 'out') {
      const abs = inProject(project, rel, exts, what)
      if (isSymlink(abs)) throw new UserError(`${what} must not be a symlink`)
      if (!within(deepestReal(dirname(abs)), project)) {
        throw new UserError(`${what} must stay inside the project`)
      }
      return abs
    },

    /** A file the server will read: it must exist and resolve to a place inside the project. */
    existing(project: string, rel: unknown, exts: string[], what = 'input') {
      const abs = inProject(project, rel, exts, what)
      let real: string
      try {
        real = realpathSync(abs)
      } catch {
        throw new UserError(`${what} not found`)
      }
      if (!real.startsWith(project + sep))
        throw new UserError(`${what} must stay inside the project`)
      return real
    },
  }
}

export type Confinement = ReturnType<typeof createConfinement>
