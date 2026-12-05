import ts from 'typescript'

export type GateIssue = { code: string; message: string; line: number; token?: string }

const BANNED_GLOBALS = new Set([
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebTransport',
  'EventSource',
  'eval',
  'Function',
  'require',
  'window',
  'document',
  'globalThis',
  'global',
  'self',
  'process',
  'navigator',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'caches',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'queueMicrotask',
  'Date',
  'performance',
  'crypto',
  'Worker',
  'SharedWorker',
  'importScripts',
  'postMessage',
  'Image',
  'Audio',
  'Atomics',
  'SharedArrayBuffer',
  'WebAssembly',
  'Reflect',
])

const BANNED_PROPS = new Set([
  'constructor',
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'random',
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
])

const BANNED_TAGS = new Set([
  'foreignObject',
  'script',
  'iframe',
  'embed',
  'object',
  'link',
  'meta',
  'base',
])

const BANNED_ATTRS = new Set(['dangerouslySetInnerHTML'])
const LOAD_ATTRS = new Set([
  'href',
  'xlinkHref',
  'src',
  'srcSet',
  'poster',
  'data',
  'action',
  'formAction',
  'background',
])
const OBFUSCATORS = new Set([
  'fromCharCode',
  'fromCodePoint',
  'atob',
  'unescape',
  'join',
  'concat',
  'replace',
  'replaceAll',
])
const ALL_NAMES = [...BANNED_GLOBALS, ...BANNED_PROPS].map((n) => n.toLowerCase())
const MIN_FRAGMENT = 3
const NET_ATTR = /^\s*(?:(?:https?|wss?|ftp):)?\/\//i
const NET_CSS = /@import\b|url\(\s*['"]?\s*(?:(?:https?|wss?|ftp):)?\/\//i

export function parseScene(code: string): ts.SourceFile {
  return ts.createSourceFile('scene.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

type Folded = { value?: string; built: boolean; fragments: string[]; obfuscated: boolean }

const literalText = (n: ts.Node): string | undefined =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : undefined

function unwrap(n: ts.Expression): ts.Expression {
  let cur = n
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  if (ts.isIdentifier(e)) return e.text
  return undefined
}

function fold(expr: ts.Expression, consts: Map<string, Folded>): Folded {
  const e = unwrap(expr)
  const lit = literalText(e)
  if (lit !== undefined) return { value: lit, built: false, fragments: [lit], obfuscated: false }
  if (ts.isNumericLiteral(e))
    return { value: e.text, built: false, fragments: [], obfuscated: false }
  if (ts.isIdentifier(e)) {
    const known = consts.get(e.text)
    if (known?.value !== undefined) return { ...known, built: true }
    return { built: false, fragments: [], obfuscated: false }
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = fold(e.left, consts)
    const b = fold(e.right, consts)
    const value = a.value !== undefined && b.value !== undefined ? a.value + b.value : undefined
    return {
      value,
      built: true,
      fragments: value !== undefined ? [value] : [...a.fragments, ...b.fragments],
      obfuscated: a.obfuscated || b.obfuscated,
    }
  }
  if (ts.isTemplateExpression(e)) {
    let value: string | undefined = e.head.text
    const fragments = [e.head.text]
    let obfuscated = false
    for (const span of e.templateSpans) {
      const inner = fold(span.expression, consts)
      obfuscated ||= inner.obfuscated
      if (value !== undefined && inner.value !== undefined) value += inner.value
      else value = undefined
      fragments.push(...inner.fragments, span.literal.text)
      if (value !== undefined) value += span.literal.text
    }
    return { value, built: true, fragments: value !== undefined ? [value] : fragments, obfuscated }
  }
  if (ts.isCallExpression(e)) {
    const name = calleeName(e)
    return { built: true, fragments: [], obfuscated: name !== undefined && OBFUSCATORS.has(name) }
  }
  return { built: false, fragments: [], obfuscated: false }
}

function collectConsts(sf: ts.SourceFile): Map<string, Folded> {
  const found = new Map<string, Folded>()
  const dupes = new Set<string>()
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const name = n.name.text
      if (found.has(name)) dupes.add(name)
      const f = fold(n.initializer, found)
      if (f.value !== undefined) found.set(name, f)
      else found.set(name, { built: false, fragments: [], obfuscated: false })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  for (const d of dupes) found.delete(d)
  return found
}

function insideType(n: ts.Node): boolean {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isTypeQueryNode(p)) return false
    if (ts.isTypeNode(p)) return true
  }
  return false
}

function isReference(id: ts.Identifier): boolean {
  const p = id.parent
  if (!p) return true
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false
  if (ts.isPropertyAssignment(p) && p.name === id) return false
  if (ts.isBindingElement(p) && p.propertyName === id) return false
  if (ts.isJsxAttribute(p) && p.name === id) return false
  if (ts.isQualifiedName(p) && p.right === id) return false
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false
  if (
    (ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === id
  ) {
    return false
  }
  if (
    (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) &&
    p.tagName === id
  ) {
    return /^[A-Z]/.test(id.text)
  }
  return !insideType(id)
}

export function checkSafety(code: string): GateIssue[] {
  const sf = parseScene(code)
  const issues: GateIssue[] = []
  const seen = new Set<string>()
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const add = (n: ts.Node, code: string, message: string, token?: string) => {
    const line = lineOf(n)
    const key = `${code}|${token ?? ''}|${line}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(token === undefined ? { code, message, line } : { code, message, line, token })
  }

  const transpiled = ts.transpileModule(code, {
    reportDiagnostics: true,
    fileName: 'scene.tsx',
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ESNext },
  })
  for (const d of transpiled.diagnostics ?? []) {
    if (d.category !== ts.DiagnosticCategory.Error) continue
    const line = d.start === undefined ? 1 : sf.getLineAndCharacterOfPosition(d.start).line + 1
    issues.push({ code: 'syntax', message: 'the file does not parse', line })
    break
  }

  const consts = collectConsts(sf)

  const checkSpecifier = (n: ts.Node, spec: ts.Expression | undefined) => {
    const text = spec && ts.isStringLiteral(spec) ? spec.text : ''
    const ok = text === 'react' || /^\.\.\/kit\/[A-Za-z0-9_-]+$/.test(text)
    if (!ok) add(n, 'import', 'only react and ../kit/* may be imported', text.slice(0, 40))
  }

  const checkText = (n: ts.Node, text: string) => {
    if (NET_CSS.test(text)) add(n, 'network_url', 'external resources are not allowed')
  }

  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) checkSpecifier(n, n.moduleSpecifier)
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier) checkSpecifier(n, n.moduleSpecifier)
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      checkSpecifier(n, n.moduleReference.expression)
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(n, 'dynamic_import', 'dynamic import() is not allowed', 'import')
    } else if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) {
      add(n, 'dynamic_import', 'import.meta is not allowed', 'import.meta')
    } else if (ts.isIdentifier(n)) {
      if (BANNED_GLOBALS.has(n.text) && isReference(n)) {
        add(n, 'banned_global', `${n.text} is not allowed`, n.text)
      } else if (n.text === 'Math' && isReference(n)) {
        const p = n.parent
        const direct =
          (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
          p.expression === n
        if (!direct) add(n, 'banned_api', 'Math must be used directly, not aliased', 'Math')
      }
    } else if (ts.isPropertyAccessExpression(n)) {
      if (BANNED_PROPS.has(n.name.text)) {
        add(n.name, 'banned_property', `.${n.name.text} is not allowed`, n.name.text)
      }
    } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name
      if (ts.isIdentifier(key) && BANNED_PROPS.has(key.text)) {
        add(key, 'banned_property', `${key.text} is not allowed`, key.text)
      }
    } else if (ts.isElementAccessExpression(n)) {
      const f = fold(n.argumentExpression, consts)
      if (
        f.value !== undefined &&
        (BANNED_PROPS.has(f.value) || (f.built && BANNED_GLOBALS.has(f.value)))
      ) {
        add(n, 'banned_property', `${f.value} is not allowed`, f.value)
      } else if (f.value === undefined && f.built) {
        const hit = f.fragments.find(
          (s) =>
            s.length >= MIN_FRAGMENT &&
            ALL_NAMES.some((name) => name.length > s.length && name.includes(s.toLowerCase())),
        )
        if (hit !== undefined) {
          add(n, 'computed_access', 'property names may not be built from strings', hit)
        } else if (f.obfuscated) {
          add(n, 'computed_access', 'property names may not be built from strings')
        }
      }
    } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf)
      if (BANNED_TAGS.has(tag)) add(n.tagName, 'banned_tag', `<${tag}> is not allowed`, tag)
    } else if (ts.isJsxAttribute(n)) {
      const name = ts.isIdentifier(n.name) ? n.name.text : n.name.getText(sf)
      if (BANNED_ATTRS.has(name)) add(n, 'banned_attribute', `${name} is not allowed`, name)
      if (LOAD_ATTRS.has(name) && n.initializer) {
        let value: string | undefined
        if (ts.isStringLiteral(n.initializer)) value = n.initializer.text
        else if (ts.isJsxExpression(n.initializer) && n.initializer.expression) {
          value = literalText(unwrap(n.initializer.expression))
        }
        if (value !== undefined && NET_ATTR.test(value)) {
          add(n, 'network_url', 'external resources are not allowed')
        }
      }
    } else if (ts.isStringLiteralLike(n)) {
      if (!ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) {
        checkText(n, n.text)
      }
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      checkText(n, n.text)
    } else if (ts.isJsxText(n)) {
      checkText(n, n.text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)

  return issues.sort((a, b) => a.line - b.line)
}
