import Anthropic from '@anthropic-ai/sdk'
import pino, { type Logger } from 'pino'
import type { CraftProfileConfig, ModelCard, RoleConfig } from '../../contract/job'
import { Meter, costUsd, type TokenUsage } from './meter'

export type Role = keyof CraftProfileConfig['roles']
export type LlmContent = string | Anthropic.Messages.ContentBlockParam[]

export type LlmResult = {
  text: string
  usd: number
  usage: TokenUsage
  stop: string
  attempts: number
}

export type ClientConfig = { apiKey: string; baseURL?: string }

/** The slice of the SDK client that callRole uses. */
export type LlmClient = {
  messages: {
    stream(params: Anthropic.Messages.MessageStreamParams): {
      finalMessage(): Promise<Anthropic.Messages.Message>
    }
  }
}

export class LlmCallError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'LlmCallError'
  }
}
export class MissingKeyError extends Error {
  constructor(readonly keyEnv: string) {
    super(`env var ${keyEnv} is not set`)
    this.name = 'MissingKeyError'
  }
}
export class RefusalError extends Error {
  constructor(readonly role: string) {
    super(`${role} was refused by the model`)
    this.name = 'RefusalError'
  }
}
export class EmptyReplyError extends Error {
  constructor(readonly role: string) {
    super(`${role} got an empty reply`)
    this.name = 'EmptyReplyError'
  }
}
export class MaxTokensError extends Error {
  constructor(
    readonly role: string,
    readonly maxTokens: number,
  ) {
    super(`${role} ran out of output tokens at ${maxTokens}`)
    this.name = 'MaxTokensError'
  }
}
export class VisionUnsupportedError extends Error {
  constructor(
    readonly role: string,
    readonly model: string,
  ) {
    super(`${role} sent images to ${model}, which has no vision`)
    this.name = 'VisionUnsupportedError'
  }
}
export class UnknownRoleError extends Error {
  constructor(role: string, why: string) {
    super(`role ${role} ${why}`)
    this.name = 'UnknownRoleError'
  }
}

export type LlmOptions = {
  jobId: string
  roles: CraftProfileConfig['roles']
  models: Record<string, ModelCard>
  /** The shared system prefix: the same text for every role, so Claude can cache it. */
  system: string
  meter: Meter
  env?: Record<string, string | undefined>
  now?: () => Date
  logger?: Logger
  fetch?: typeof fetch
  clientFactory?: (cfg: ClientConfig) => LlmClient
}

const RETRY_FACTOR = 1.6
const CLAUDE_BASE_URL = 'https://api.anthropic.com'
const KEY_SHAPE = /sk-[A-Za-z0-9_-]{8,}/g

function thinkingFor(card: ModelCard, cfg: RoleConfig) {
  if (!cfg.thinking) return undefined
  if (cfg.thinking === 'off') return { type: 'disabled' as const }
  return card.baseUrl ? { type: 'enabled' as const } : { type: 'adaptive' as const }
}

function hasImage(content: LlmContent): boolean {
  return typeof content !== 'string' && content.some((block) => block.type === 'image')
}

function textOf(msg: Anthropic.Messages.Message): string {
  return msg.content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

export function createLlm(opts: LlmOptions) {
  const env = opts.env ?? process.env
  const now = opts.now ?? (() => new Date())
  const log = (opts.logger ?? pino({ name: 'studio-llm' })).child({ jobId: opts.jobId })
  const clients = new Map<string, LlmClient>()

  const defaultFactory = (cfg: ClientConfig): LlmClient =>
    new Anthropic({
      apiKey: cfg.apiKey,
      baseURL: cfg.baseURL ?? CLAUDE_BASE_URL,
      maxRetries: 2,
      timeout: 9 * 60_000,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    })
  const factory = opts.clientFactory ?? defaultFactory

  function secrets(): string[] {
    return Object.values(opts.models)
      .map((card) => env[card.keyEnv])
      .filter((value): value is string => !!value)
  }

  function scrub(text: string): string {
    let out = text
    for (const secret of secrets()) out = out.split(secret).join('[redacted]')
    return out.replace(KEY_SHAPE, '[redacted]')
  }

  function clientFor(card: ModelCard): LlmClient {
    const cached = clients.get(card.id)
    if (cached) return cached
    const apiKey = env[card.keyEnv]
    if (!apiKey) throw new MissingKeyError(card.keyEnv)
    const client = factory({ apiKey, ...(card.baseUrl ? { baseURL: card.baseUrl } : {}) })
    clients.set(card.id, client)
    return client
  }

  async function callRole(role: Role, content: LlmContent): Promise<LlmResult> {
    const cfg = opts.roles[role]
    if (!cfg) throw new UnknownRoleError(role, 'is not configured in the profile')
    const card = opts.models[cfg.model]
    if (!card) throw new UnknownRoleError(role, `has no model row for ${cfg.model}`)
    if (!card.vision && hasImage(content)) throw new VisionUnsupportedError(role, card.id)

    const client = clientFor(card)
    const rlog = log.child({ role, model: card.id })
    const system: Anthropic.Messages.TextBlockParam[] = [
      {
        type: 'text',
        text: opts.system,
        ...(card.baseUrl ? {} : { cache_control: { type: 'ephemeral' as const } }),
      },
    ]
    const thinking = thinkingFor(card, cfg)
    let maxTokens = Math.min(cfg.maxTokens, card.maxOutput)

    for (let attempt = 1; ; attempt++) {
      opts.meter.check(role)
      const started = Date.now()
      const params = {
        model: card.apiModel,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content }],
        ...(thinking ? { thinking } : {}),
        ...(cfg.effort ? { output_config: { effort: cfg.effort } } : {}),
      } as Anthropic.Messages.MessageStreamParams

      let msg: Anthropic.Messages.Message
      try {
        msg = await client.messages.stream(params).finalMessage()
      } catch (err) {
        const status = (err as { status?: unknown }).status
        const message = scrub(err instanceof Error ? err.message : String(err))
        rlog.warn({ attempt, status }, 'llm call failed')
        throw new LlmCallError(
          `${role} call failed: ${message}`,
          typeof status === 'number' ? status : undefined,
        )
      }

      const u = msg.usage
      const usage: TokenUsage = {
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
      }
      const usd = costUsd(card.price, usage, now())
      opts.meter.add({ role, model: card.id, ...usage, usd })
      const stop = msg.stop_reason ?? 'unknown'
      rlog.info(
        {
          attempt,
          stop,
          ms: Date.now() - started,
          ...usage,
          usd: +usd.toFixed(5),
          spent: +opts.meter.spentUsd.toFixed(4),
        },
        'llm call',
      )

      if (stop === 'refusal') throw new RefusalError(role)
      if (stop === 'max_tokens') {
        const next = Math.min(Math.ceil(maxTokens * RETRY_FACTOR), card.maxOutput)
        if (attempt === 1 && next > maxTokens) {
          rlog.warn({ from: maxTokens, to: next }, 'retrying after max_tokens')
          maxTokens = next
          continue
        }
        throw new MaxTokensError(role, maxTokens)
      }
      const text = textOf(msg)
      if (!text.trim()) throw new EmptyReplyError(role)
      return { text, usd, usage, stop, attempts: attempt }
    }
  }

  return { callRole }
}

export type Llm = ReturnType<typeof createLlm>
