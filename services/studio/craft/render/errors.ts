/** Bad input from the caller: answered with 400, message returned as is. */
export class UserError extends Error {}

export type FailureCode = 'too_large' | 'encode_invalid' | 'bad_input' | 'ffmpeg_failed' | 'timeout'

/** A failure the caller should branch on by `code`; `status` is the HTTP answer. */
export class CodedError extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
    readonly status: number,
    readonly detail: Record<string, string | number> = {},
  ) {
    super(message)
  }
}
