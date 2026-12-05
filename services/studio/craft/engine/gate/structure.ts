import ts from 'typescript'
import { parseScene, type GateIssue } from './safety'

export type PlanEntry = { id: string; t0: number; t1: number }

const TONES = new Set(['ink', 'bone', 'lime'])
const TIME_EPS = 1e-3

function unwrap(n: ts.Expression): ts.Expression {
  let cur = n
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

type Const = number | string | undefined

function evalConst(e: ts.Expression, consts: Map<string, Const>, depth = 0): Const {
  if (depth > 8) return undefined
  const n = unwrap(e)
  if (ts.isNumericLiteral(n)) return Number(n.text)
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
  if (ts.isIdentifier(n)) return consts.get(n.text)
  if (ts.isPrefixUnaryExpression(n)) {
    const v = evalConst(n.operand, consts, depth + 1)
    if (typeof v !== 'number') return undefined
    if (n.operator === ts.SyntaxKind.MinusToken) return -v
    if (n.operator === ts.SyntaxKind.PlusToken) return v
    return undefined
  }
  if (ts.isBinaryExpression(n)) {
    const a = evalConst(n.left, consts, depth + 1)
    const b = evalConst(n.right, consts, depth + 1)
    if (typeof a !== 'number' || typeof b !== 'number') return undefined
    switch (n.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return a + b
      case ts.SyntaxKind.MinusToken:
        return a - b
      case ts.SyntaxKind.AsteriskToken:
        return a * b
      case ts.SyntaxKind.SlashToken:
        return b === 0 ? undefined : a / b
      default:
        return undefined
    }
  }
  return undefined
}

function topConsts(sf: ts.SourceFile): Map<string, Const> {
  const consts = new Map<string, Const>()
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) {
        consts.set(d.name.text, evalConst(d.initializer, consts))
      }
    }
  }
  return consts
}

function propName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (!p.name) return undefined
  if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) return p.name.text
  return undefined
}

export function checkStructure(code: string, entry: PlanEntry): GateIssue[] {
  const sf = parseScene(code)
  const issues: GateIssue[] = []
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const add = (n: ts.Node | undefined, code: string, message: string) => {
    issues.push({ code, message, line: n ? lineOf(n) : 1 })
  }

  const exported: { node: ts.Node; decl?: ts.VariableDeclaration }[] = []
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined
    const isExport = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false
    if (ts.isVariableStatement(st) && isExport) {
      for (const decl of st.declarationList.declarations) exported.push({ node: st, decl })
    } else if (ts.isExportAssignment(st) || ts.isExportDeclaration(st)) {
      exported.push({ node: st })
    } else if (isExport) {
      exported.push({ node: st })
    }
  }

  if (exported.length !== 1) {
    add(exported[1]?.node, 'export_count', 'exactly one export is allowed: the scene')
    return issues
  }
  const only = exported[0]!
  const decl = only.decl
  if (!decl || !ts.isIdentifier(decl.name)) {
    add(only.node, 'export_count', 'the single export must be an exported const scene')
    return issues
  }

  if (decl.name.text !== entry.id) {
    add(decl, 'export_name', 'the exported const must be named by the plan id')
  }
  const ann = decl.type
  if (!ann || !ts.isTypeReferenceNode(ann) || ann.typeName.getText(sf) !== 'CraftScene') {
    add(decl, 'export_type', 'the exported const must be typed CraftScene')
  }
  if (!decl.initializer) {
    add(decl, 'initializer', 'the scene must be an object literal')
    return issues
  }
  const init = unwrap(decl.initializer)
  if (!ts.isObjectLiteralExpression(init)) {
    add(decl, 'initializer', 'the scene must be an object literal')
    return issues
  }

  const consts = topConsts(sf)
  const props = new Map<string, ts.ObjectLiteralElementLike>()
  for (const p of init.properties) {
    const name = propName(p)
    if (name !== undefined) props.set(name, p)
  }
  const valueOf = (name: string): Const => {
    const p = props.get(name)
    if (!p) return undefined
    if (ts.isPropertyAssignment(p)) return evalConst(p.initializer, consts)
    if (ts.isShorthandPropertyAssignment(p)) return consts.get(p.name.text)
    return undefined
  }

  const id = valueOf('id')
  if (id !== entry.id) add(props.get('id') ?? init, 'field_id', 'id must equal the plan id')

  for (const key of ['t0', 't1'] as const) {
    const v = valueOf(key)
    if (typeof v !== 'number' || Math.abs(v - entry[key]) > TIME_EPS) {
      add(props.get(key) ?? init, `time_${key}`, `${key} must equal the plan time`)
    }
  }

  const tone = valueOf('tone')
  if (typeof tone !== 'string' || !TONES.has(tone)) {
    add(props.get('tone') ?? init, 'tone', 'tone must be ink, bone or lime')
  }

  const cap = props.get('cap')
  const capOk =
    cap !== undefined &&
    ts.isPropertyAssignment(cap) &&
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(unwrap(cap.initializer).kind)
  if (!capOk) add(cap ?? init, 'field_cap', 'cap must be true or false')

  if (!props.has('Draw')) add(init, 'field_draw', 'Draw is required')

  const exit = props.get('exit')
  if (exit) {
    const v = ts.isPropertyAssignment(exit) ? evalConst(exit.initializer, consts) : undefined
    if (v !== 'up') add(exit, 'field_exit', "exit may only be 'up'")
  }
  return issues
}
