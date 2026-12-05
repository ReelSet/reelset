import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (text: string) => createHash('sha256').update(text).digest()

/** Constant-time check of `Authorization: Bearer <token>`. An empty token never matches. */
export function bearerOk(header: string | undefined, token: string): boolean {
  if (!token) return false
  const a = digest(header ?? '')
  const b = digest(`Bearer ${token}`)
  return timingSafeEqual(a, b)
}
