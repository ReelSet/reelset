export function extractJson(text: string): unknown {
  const body = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body)
  const candidate = fenced?.[1] ?? body
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object found')
  return JSON.parse(candidate.slice(start, end + 1))
}
