import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const MAX_LITERAL = 400
const SKIP_DIRS = new Set(['node_modules', 'out', 'jobs', '.jobs', 'dist', 'fonts'])
const CODE_EXT = /\.(ts|tsx|mts|cts)$/
const TEXT_EXT = /\.(md|txt)$/
const JSON_EXT = /\.json$/
const OPENER =
  /^[\s'"`]*(you are\b|you're an?\b|you’re an?\b|your task\b|your job\b|# role\b|## role\b)/i

export type Leak = { file: string; line: number; reason: string }

function isTestFile(path: string): boolean {
  return /\.test\.tsx?$/.test(path) || path.split(sep).includes('test')
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function scanLines(text: string, file: string, leaks: Leak[]): void {
  text.split('\n').forEach((line, i) => {
    if (OPENER.test(line)) leaks.push({ file, line: i + 1, reason: 'prompt opener' })
  })
}

function jsonStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out)
  else if (value && typeof value === 'object')
    for (const v of Object.values(value)) jsonStrings(v, out)
  return out
}

function scanJson(path: string, file: string, leaks: Leak[]): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return
  }
  for (const text of jsonStrings(parsed)) {
    if (OPENER.test(text.split('\n')[0] ?? ''))
      leaks.push({ file, line: 1, reason: 'prompt opener' })
  }
}

export function scanTree(root: string): Leak[] {
  const leaks: Leak[] = []
  for (const path of walk(root)) {
    const file = relative(root, path)
    if (JSON_EXT.test(path) && !/package(-lock)?\.json$/.test(path)) {
      scanJson(path, file, leaks)
      continue
    }
    if (isTestFile(path)) continue
    if (CODE_EXT.test(path)) {
      const text = readFileSync(path, 'utf8')
      const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
        path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      )
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          if (node.text.length > MAX_LITERAL) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart())
            leaks.push({ file, line: line + 1, reason: `literal over ${MAX_LITERAL} characters` })
          }
        } else if (ts.isTemplateExpression(node)) {
          const length =
            node.head.text.length +
            node.templateSpans.reduce((sum, span) => sum + span.literal.text.length, 0)
          if (length > MAX_LITERAL) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart())
            leaks.push({ file, line: line + 1, reason: `template over ${MAX_LITERAL} characters` })
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
      scanLines(text, file, leaks)
    } else if (TEXT_EXT.test(path) && file !== 'README.md') {
      scanLines(readFileSync(path, 'utf8'), file, leaks)
    }
  }
  return leaks
}

const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'studio-leak-'))
  tmpDirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

describe('prompt leak scanner', () => {
  it('finds no prompt text under services/studio', () => {
    expect(scanTree(ROOT)).toEqual([])
  })

  it('flags a long string literal', () => {
    const dir = fixture({ 'craft/a.ts': `export const x = '${'a'.repeat(401)}'\n` })
    expect(scanTree(dir)).toEqual([
      { file: join('craft', 'a.ts'), line: 1, reason: 'literal over 400 characters' },
    ])
  })

  it('flags a long template literal, with and without substitutions', () => {
    const body = 'b'.repeat(250)
    const dir = fixture({
      'a.ts': 'export const x = `' + body + body + '`\n',
      'b.ts': 'const n = 1\nexport const y = `' + body + '${n}' + body + '`\n',
    })
    const leaks = scanTree(dir).map((l) => l.file)
    expect(leaks.sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('flags prompt openers in code and text files but not in README.md', () => {
    const dir = fixture({
      'a.ts': "export const x = [\n  'You are a careful editor',\n]\n",
      'b.ts': 'export const y = `\nYour task: write\n`\n',
      'notes.md': '# Role\nstuff\n',
      'prompt.txt': "You're a reviewer\n",
      'README.md': 'You are here: this is the readme.\n',
    })
    const files = scanTree(dir).map((l) => l.file)
    expect(files.sort()).toEqual(['a.ts', 'b.ts', 'notes.md', 'prompt.txt'])
  })

  it('flags prompt openers inside JSON fixtures, even under test/', () => {
    const dir = fixture({
      'test/fixtures/a.json': JSON.stringify({ system: 'You are a careful editor' }),
      'test/fixtures/b.json': JSON.stringify({ rows: [{ text: 'Your task: write a hook' }] }),
      'test/fixtures/ok.json': JSON.stringify({ text: 'A short plain sentence.' }),
    })
    const files = scanTree(dir).map((l) => l.file)
    expect(files.sort()).toEqual([
      join('test', 'fixtures', 'a.json'),
      join('test', 'fixtures', 'b.json'),
    ])
  })

  it('ignores test files, node_modules and short literals', () => {
    const dir = fixture({
      'x.test.ts': `export const x = '${'a'.repeat(900)}'\n`,
      'test/fixture.ts': `export const x = '${'a'.repeat(900)}'\n`,
      'node_modules/pkg/index.ts': `export const x = '${'a'.repeat(900)}'\n`,
      'craft/ok.ts': "export const ok = 'You are welcome'.length\n",
    })
    expect(scanTree(dir)).toEqual([])
  })
})
