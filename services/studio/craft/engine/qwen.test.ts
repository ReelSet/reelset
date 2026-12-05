import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QWEN_TAKES } from '../../pipeline/speech'
import type { Exec } from './images'
import { createQwenSynth, scriptTokens } from './qwen'
import {
  EDGE_FALLBACK_VOICE,
  FPS,
  runVoice,
  VoiceError,
  type SynthFn,
  type SynthRequest,
} from './voice'

const dirs: string[] = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SCENE_A = '@point The NSA says / the {PostgREST|postgress rest} *key* is hard.'
const SCENE_B = 'Next one.'

const wordsAt = (from: number, step: number, count: number) =>
  Array.from({ length: count }, (_, k) => ({
    text: `w${k}`,
    start: from + k * step,
    end: from + k * step + step * 0.75,
  }))

const answerBody = (over: Record<string, unknown> = {}) => ({
  audioBase64: Buffer.from('mp3 bytes').toString('base64'),
  words: [...wordsAt(0.5, 0.4, 9), ...wordsAt(5.0, 0.5, 2)],
  audioSeconds: 6.5,
  gpu: 'L4',
  gpuSeconds: 7.1,
  gpuUsd: 0.0123,
  ...over,
})

const okFetch = (body: unknown = answerBody(), status = 200) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(body, { status }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>

function setup(over: { fetchImpl?: typeof fetch; scenes?: SynthRequest['scenes'] } = {}) {
  const outDir = tmp()
  const exec = vi.fn<Exec>(async () => ({ stdout: Buffer.alloc(0), stderr: '' }))
  const fetchImpl = over.fetchImpl ?? okFetch()
  const synth = createQwenSynth({
    url: 'https://qwen.example/synthesize',
    token: 'secret-token',
    fetchImpl,
    exec,
  })
  const req: SynthRequest = {
    voice: 'genz',
    rate: '+10%',
    outDir,
    fps: FPS,
    scenes: over.scenes ?? [
      { id: 'one', text: SCENE_A },
      { id: 'two', text: SCENE_B },
    ],
  }
  return { synth, req, exec, fetchImpl: fetchImpl as unknown as ReturnType<typeof vi.fn>, outDir }
}

describe('scriptTokens', () => {
  it('reads the script grammar the edge voice reads', () => {
    expect(scriptTokens(SCENE_A).map((t) => [t.text, t.box, t.chunk, t.spoken])).toEqual([
      ['The', false, 0, 1],
      ['NSA', false, 0, 1],
      ['says', false, 0, 1],
      ['the', false, 1, 1],
      ['PostgREST', false, 1, 2],
      ['key', true, 1, 1],
      ['is', false, 1, 1],
      ['hard.', false, 1, 1],
    ])
  })
})

describe('createQwenSynth', () => {
  it('voices the whole script in one request with the take settings and the bearer token', async () => {
    const { synth, req, fetchImpl } = setup()
    await synth(req)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://qwen.example/synthesize')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer secret-token')
    const body = JSON.parse(init.body as string)
    expect(body.voice).toBe('genz')
    expect(body.segments).toEqual(['The N-S-A says the postgress rest key is hard.', 'Next one.'])
    expect(body.chunks).toBe(2)
    expect(body.natural).toBe(QWEN_TAKES.natural)
    expect(body.stitch).toEqual(QWEN_TAKES.stitch)
  })

  it('cuts one clip per scene and maps the word timings onto the script words', async () => {
    const { synth, req, exec, outDir } = setup()
    const out = await synth(req)
    expect(out.gpuUsd).toBe(0.0123)
    expect(out.audioSeconds).toBe(6.5)
    expect(out.scenes.map((s) => s.mp3)).toEqual(['one.mp3', 'two.mp3'])

    const [one, two] = out.scenes
    expect(one!.words.map((w) => w.text)).toEqual([
      'The',
      'NSA',
      'says',
      'the',
      'PostgREST',
      'key',
      'is',
      'hard.',
    ])
    expect(one!.words[0]).toEqual({ text: 'The', box: false, chunk: 0, start: 4, end: 13 })
    expect(one!.words[3]!.chunk).toBe(1)
    expect(one!.words[5]!.box).toBe(true)
    // PostgREST is said as two words: it spans both of their times
    expect(one!.words[4]).toMatchObject({ start: 52, end: 73 })
    expect(two!.words).toEqual([
      { text: 'Next', box: false, chunk: 0, start: 4, end: 15 },
      { text: 'one.', box: false, chunk: 0, start: 19, end: 30 },
    ])

    const cuts = exec.mock.calls.map(([file, args]) => [file, args.join(' ')])
    expect(cuts[0]![0]).toBe('ffmpeg')
    expect(cuts[0]![1]).toContain('-ss 0.380 -to 4.467')
    expect(cuts[0]![1]).toContain(join(outDir, 'one.mp3'))
    expect(cuts[1]![1]).toContain('-ss 4.880 -to 6.342')
    expect(existsSync(join(outDir, '_narration.mp3'))).toBe(false)
  })

  it('never lets two clips overlap, even when the pause is shorter than the tail', async () => {
    const words = [...wordsAt(0.2, 0.2, 9), ...wordsAt(2.1, 0.5, 2)]
    const { synth, req, exec } = setup({ fetchImpl: okFetch(answerBody({ words })) })
    await synth(req)
    const times = exec.mock.calls.map(([, args]) => {
      const at = (flag: string) => Number(args[args.indexOf(flag) + 1])
      return { start: at('-ss'), end: at('-to') }
    })
    expect(times[0]!.end).toBeLessThanOrEqual(times[1]!.start)
  })

  it('fails with a voice error and no secret when the service answers an error', async () => {
    const { synth, req } = setup({ fetchImpl: okFetch({ error: 'down' }, 503) })
    const err = await synth(req).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(VoiceError)
    expect((err as VoiceError).code).toBe('synth_failed')
    expect((err as Error).message).not.toContain('secret-token')
    expect((err as Error).message).not.toContain('qwen.example')
  })

  it('fails when the request itself fails or times out', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await expect(setup({ fetchImpl: down }).synth(setup().req)).rejects.toMatchObject({
      code: 'synth_failed',
    })
  })

  it('fails on an answer without audio and on word timings that do not fit the script', async () => {
    await expect(
      setup({ fetchImpl: okFetch(answerBody({ audioBase64: '' })) }).synth(setup().req),
    ).rejects.toMatchObject({ code: 'synth_failed' })
    const short = answerBody({ words: wordsAt(0.5, 0.4, 10) })
    await expect(setup({ fetchImpl: okFetch(short) }).synth(setup().req)).rejects.toMatchObject({
      code: 'bad_words',
    })
    const junk = answerBody({ words: [{ text: 'x', start: 'soon', end: 1 }] })
    await expect(setup({ fetchImpl: okFetch(junk) }).synth(setup().req)).rejects.toMatchObject({
      code: 'bad_words',
    })
  })

  it('refuses a scene with nothing to say before calling the service', async () => {
    const fetchImpl = okFetch()
    const { synth, req } = setup({
      fetchImpl,
      scenes: [
        { id: 'one', text: SCENE_A },
        { id: 'two', text: '@point /' },
      ],
    })
    await expect(synth(req)).rejects.toMatchObject({ code: 'no_words' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('runVoice with qwen', () => {
  const log = pino({ level: 'silent' })
  const input = (fallback: 'edge' | null) => ({
    script: {
      scenes: [
        { id: 'one', text: SCENE_A },
        { id: 'two', text: SCENE_B },
      ],
    },
    references: [],
    config: { engine: 'qwen', voice: 'genz', rate: '+10%', fallback } as const,
    audioDir: tmp(),
  })
  const edge: SynthFn & ReturnType<typeof vi.fn> = vi.fn(async (req: SynthRequest) => ({
    scenes: req.scenes.map((s) => ({
      id: s.id,
      mp3: `${s.id}.mp3`,
      words: [{ text: 'hi', box: false, chunk: 0, start: 0, end: 10 }],
    })),
  }))

  it('lays the qwen scenes on the clock and reports the GPU cost', async () => {
    edge.mockClear()
    const qwen = createQwenSynth({
      url: 'https://qwen.example/synthesize',
      token: 't',
      fetchImpl: okFetch(),
      exec: vi.fn<Exec>(async () => ({ stdout: Buffer.alloc(0), stderr: '' })),
    })
    const out = await runVoice(input(null), { synth: edge, qwen, logger: log })
    expect(out.engine).toBe('qwen')
    expect(out.fallbackUsed).toBe(false)
    expect(out.gpuUsd).toBe(0.0123)
    expect(out.audioSeconds).toBe(6.5)
    const [a, b] = out.timeline.scenes
    expect(a!.words).toHaveLength(8)
    expect(b!.from).toBe(a!.durationInFrames)
    expect(edge).not.toHaveBeenCalled()
  })

  it('uses edge for the whole job when qwen fails and the profile allows it', async () => {
    edge.mockClear()
    const qwen = createQwenSynth({
      url: 'https://qwen.example/synthesize',
      token: 't',
      fetchImpl: okFetch({}, 500),
    })
    const out = await runVoice(input('edge'), { synth: edge, qwen, logger: log })
    expect(out.engine).toBe('edge')
    expect(out.fallbackUsed).toBe(true)
    expect(out.gpuUsd).toBe(0)
    expect(edge).toHaveBeenCalledTimes(1)
    expect(edge.mock.calls[0]![0]).toMatchObject({ voice: EDGE_FALLBACK_VOICE, rate: '+10%' })
  })

  it('falls back when qwen answers words that do not fit the script', async () => {
    edge.mockClear()
    const qwen = createQwenSynth({
      url: 'https://qwen.example/synthesize',
      token: 't',
      fetchImpl: okFetch(answerBody({ words: [] })),
    })
    const out = await runVoice(input('edge'), { synth: edge, qwen, logger: log })
    expect(out.fallbackUsed).toBe(true)
  })

  it('uses edge when the box has no qwen synth and the profile allows it', async () => {
    edge.mockClear()
    const out = await runVoice(input('edge'), { synth: edge, logger: log })
    expect(out).toMatchObject({ engine: 'edge', fallbackUsed: true })
  })

  it('throws the qwen error when the profile has no fallback', async () => {
    edge.mockClear()
    const qwen = createQwenSynth({
      url: 'https://qwen.example/synthesize',
      token: 't',
      fetchImpl: okFetch({}, 500),
    })
    await expect(runVoice(input(null), { synth: edge, qwen, logger: log })).rejects.toMatchObject({
      code: 'synth_failed',
    })
    expect(edge).not.toHaveBeenCalled()
  })
})
