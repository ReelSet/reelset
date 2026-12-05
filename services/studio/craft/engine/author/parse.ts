/** The longest tsx/ts code block in a reply, or a bare file that exports a scene. */
export function codeOf(text: string): string | null {
  const blocks = [...text.matchAll(/```(?:tsx|ts|typescript|jsx)?\s*\n([\s\S]*?)```/g)].map(
    (m) => m[1]!,
  )
  if (blocks.length === 0)
    return /export const \w+\s*:\s*CraftScene/.test(text) ? text.trim() + '\n' : null
  return blocks.sort((a, b) => b.length - a.length)[0]!.trim() + '\n'
}

export const exportsScene = (code: string, id: string): boolean =>
  new RegExp(`export const ${id}\\s*:`).test(code)

export class NotJsonError extends Error {
  constructor(readonly detail: string) {
    super(detail)
    this.name = 'NotJsonError'
  }
}

/** The JSON object in a reply. Errors say what went wrong, never quote the reply. */
export function jsonOf(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/.exec(text)?.[1]
  const body = fenced ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  if (!body.includes('{')) throw new NotJsonError('no JSON object in the reply')
  try {
    return JSON.parse(body)
  } catch (err) {
    const at = /position (\d+)/.exec(String((err as Error).message))?.[1]
    throw new NotJsonError(`invalid JSON${at ? ` near character ${at}` : ''}`)
  }
}
