import pino from 'pino'

type Fields = Record<string, string | number | boolean | null | undefined>

/** Message-first logger over pino, so the moved render server keeps its `log.info(msg, fields)` calls. */
export function createLogger(base: Fields = {}) {
  const root = pino({ name: 'studio-render' }).child(base)
  const at =
    (level: 'info' | 'warn' | 'error') =>
    (msg: string, fields: Fields = {}) =>
      root[level](fields, msg)
  return { info: at('info'), warn: at('warn'), error: at('error') }
}

export type Logger = ReturnType<typeof createLogger>
