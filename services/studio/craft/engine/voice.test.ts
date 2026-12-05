import { describe, expect, it, vi } from 'vitest'
import pino from 'pino'
import {
  END_HOLD_FRAMES,
  FPS,
  REFERENCES_FRAMES,
  TAIL_FRAMES,
  VOICE_RETRY_DELAY_MS,
  VoiceError,
  createEdgeSynth,
  runVoice,
  runVoiceWithRetry,
  type SynthFn,
  type SynthRequest,
  type SynthScene,
} from './voice'

const log = pino({ level: 'silent' })
const config = {
  engine: 'edge',
  voice: 'en-US-AndrewMultilingualNeural',
  rate: '+10%',
  fallback: null,
} as const

const word = (text: string, start: number, end: number, chunk = 0, box = false) => ({
  text,
  box,
  chunk,
  start,
  end,
})

const scenes = (...ids: string[]) => ({
  scenes: ids.map((id) => ({ id, text: `${id} narration here.` })),
})

function fakeSynth(per: Record<string, SynthScene['words']>): SynthFn & ReturnType<typeof vi.fn> {
  return vi.fn(async (req: SynthRequest) => ({
    scenes: req.scenes.map((s) => ({
      id: s.id,
      mp3: `${s.id}.mp3`,
      words: per[s.id] ?? [],
    })),
  }))
}

describe('runVoice', () => {
  it('lays scenes end to end with a tail, an end hold and the references card', async () => {
    const synth = fakeSynth({
      one: [word('Hello', 3, 20), word('world.', 22, 60)],
      two: [word('Bye', 0, 15, 0, true), word('now.', 16, 45, 1)],
    })
    const out = await runVoice(
      {
        script: scenes('one', 'two'),
        references: [{ host: 'example.com', title: 'Example' }],
        config,
        audioDir: '/tmp/a',
      },
      { synth, logger: log },
    )
    const [a, b] = out.timeline.scenes
    expect(a).toMatchObject({ id: 'one', from: 0, durationInFrames: 60 + TAIL_FRAMES })
    expect(b!.from).toBe(60 + TAIL_FRAMES)
    expect(b!.durationInFrames).toBe(45 + TAIL_FRAMES + END_HOLD_FRAMES)
    const sceneEnd = b!.from + b!.durationInFrames
    expect(out.timeline.referencesFrom).toBe(sceneEnd)
    expect(out.timeline.durationInFrames).toBe(sceneEnd + REFERENCES_FRAMES)
    expect(out.timeline.references).toEqual([{ host: 'example.com', title: 'Example' }])
    expect(out.timeline.fps).toBe(FPS)
    expect(a!.words[1]).toEqual({ text: 'world.', box: false, chunk: 0, start: 22, end: 60 })
    expect(out.engine).toBe('edge')
    expect(out.fallbackUsed).toBe(false)
    expect(out.seconds).toBeCloseTo(out.timeline.durationInFrames / FPS, 3)
  })

  it('has no references card when there are no references', async () => {
    const out = await runVoice(
      { script: scenes('one'), references: [], config, audioDir: '/tmp/a' },
      { synth: fakeSynth({ one: [word('Hi.', 0, 10)] }), logger: log },
    )
    expect(out.timeline.referencesFrom).toBeUndefined()
    expect(out.timeline.references).toBeUndefined()
    expect(out.timeline.durationInFrames).toBe(10 + TAIL_FRAMES + END_HOLD_FRAMES)
  })

  it('sends the profile voice and rate and the scene text to the synth', async () => {
    const synth = fakeSynth({ one: [word('Hi.', 0, 10)] })
    await runVoice(
      { script: scenes('one'), references: [], config, audioDir: '/srv/a' },
      { synth, logger: log },
    )
    expect(synth).toHaveBeenCalledWith({
      voice: 'en-US-AndrewMultilingualNeural',
      rate: '+10%',
      outDir: '/srv/a',
      fps: FPS,
      scenes: [{ id: 'one', text: 'one narration here.' }],
    })
  })

  it('throws unsupported for qwen without a fallback and never calls the synth', async () => {
    const synth = fakeSynth({})
    const err = await runVoice(
      {
        script: scenes('one'),
        references: [],
        config: { ...config, engine: 'qwen' },
        audioDir: '/tmp/a',
      },
      { synth, logger: log },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(VoiceError)
    expect((err as VoiceError).code).toBe('unsupported')
    expect(synth).not.toHaveBeenCalled()
  })

  it('uses edge for qwen when the profile names the fallback', async () => {
    const synth = fakeSynth({ one: [word('Hi.', 0, 10)] })
    const out = await runVoice(
      {
        script: scenes('one'),
        references: [],
        config: { ...config, engine: 'qwen', fallback: 'edge' },
        audioDir: '/tmp/a',
      },
      { synth, logger: log },
    )
    expect(out.engine).toBe('edge')
    expect(out.fallbackUsed).toBe(true)
    expect(synth).toHaveBeenCalledTimes(1)
  })

  it('rejects scene ids that are not safe file names', async () => {
    const synth = fakeSynth({})
    await expect(
      runVoice(
        { script: scenes('../evil'), references: [], config, audioDir: '/tmp/a' },
        { synth, logger: log },
      ),
    ).rejects.toMatchObject({ code: 'bad_scene' })
    expect(synth).not.toHaveBeenCalled()
  })

  it('fails a scene with no timed words, a missing scene and a reel that is too long', async () => {
    await expect(
      runVoice(
        { script: scenes('one'), references: [], config, audioDir: '/tmp/a' },
        { synth: fakeSynth({ one: [] }), logger: log },
      ),
    ).rejects.toMatchObject({ code: 'no_words' })

    const missing: SynthFn = async () => ({ scenes: [] })
    await expect(
      runVoice(
        { script: scenes('one'), references: [], config, audioDir: '/tmp/a' },
        { synth: missing, logger: log },
      ),
    ).rejects.toMatchObject({ code: 'missing_scene' })

    await expect(
      runVoice(
        { script: scenes('one'), references: [], config, audioDir: '/tmp/a', maxSeconds: 5 },
        { synth: fakeSynth({ one: [word('Hi.', 0, 200)] }), logger: log },
      ),
    ).rejects.toMatchObject({ code: 'too_long' })
  })

  it('rejects words that run backwards', async () => {
    await expect(
      runVoice(
        { script: scenes('one'), references: [], config, audioDir: '/tmp/a' },
        { synth: fakeSynth({ one: [word('Hi.', 20, 10)] }), logger: log },
      ),
    ).rejects.toMatchObject({ code: 'bad_words' })
  })
})

describe('createEdgeSynth', () => {
  const answer = JSON.stringify({
    scenes: [
      {
        id: 'one',
        mp3: 'one.mp3',
        words: [{ text: 'Hi', box: false, chunk: 0, start: 1, end: 9 }],
      },
    ],
  })

  it('runs the venv python in isolated mode with the request on stdin', async () => {
    const run = vi.fn(async () => ({ stdout: answer, stderr: '[voice] one: 1 words' }))
    const synth = createEdgeSynth({
      python: '/opt/studio/venv/bin/python',
      script: '/app/edge.py',
      run,
    })
    const req = {
      voice: 'v',
      rate: '+10%',
      outDir: '/o',
      fps: 30,
      scenes: [{ id: 'one', text: 'Hi' }],
    }
    const out = await synth(req)
    expect(out.scenes[0]!.words[0]!.end).toBe(9)
    expect(run).toHaveBeenCalledTimes(1)
    const [file, args, stdin] = run.mock.calls[0] as unknown as [string, string[], string]
    expect(file).toBe('/opt/studio/venv/bin/python')
    expect(args).toEqual(['-I', '/app/edge.py'])
    expect(JSON.parse(stdin)).toMatchObject({ voice: 'v', rate: '+10%', outDir: '/o', fps: 30 })
  })

  it('fails with a typed error on unreadable output and does not echo it', async () => {
    const run = async () => ({ stdout: 'SENTINEL-NOT-JSON', stderr: '' })
    const synth = createEdgeSynth({ python: 'p', script: 's', run })
    const err = await synth({ voice: 'v', rate: '+0%', outDir: '/o', fps: 30, scenes: [] }).catch(
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(VoiceError)
    expect((err as VoiceError).code).toBe('synth_failed')
    expect((err as VoiceError).message).not.toContain('SENTINEL-NOT-JSON')
  })

  it('turns a failed process into a typed error without its output', async () => {
    const run = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'secret detail' })
    }
    const synth = createEdgeSynth({ python: 'p', script: 's', run })
    const err = await synth({ voice: 'v', rate: '+0%', outDir: '/o', fps: 30, scenes: [] }).catch(
      (e: unknown) => e,
    )
    expect((err as VoiceError).code).toBe('synth_failed')
    expect((err as VoiceError).message).not.toContain('secret detail')
  })
})

function capture() {
  const lines: Record<string, unknown>[] = []
  const logger = pino({ level: 'debug' }, { write: (l: string) => void lines.push(JSON.parse(l)) })
  return { lines, logger }
}

describe('createEdgeSynth failures', () => {
  const req = { voice: 'v', rate: '+0%', outDir: '/o', fps: 30, scenes: [] }

  it('logs the last stderr lines at warn, clipped, and marks the error transient', async () => {
    const long = `[voice] ${'x'.repeat(400)}`
    const stderr = ['[voice] one', '[voice] two', '[voice] three', long, '[voice] end'].join('\n')
    const run = async () => {
      throw Object.assign(new Error('exit 1'), { stderr })
    }
    const { lines, logger } = capture()
    const err = await createEdgeSynth({ python: 'p', script: 's', run, logger })(req).catch(
      (e: unknown) => e,
    )
    expect((err as VoiceError).transient).toBe(true)
    const warn = lines.find((l) => l.level === 40)!
    const tail = warn.stderrTail as string[]
    expect(tail).toHaveLength(3)
    expect(tail[2]).toBe('[voice] end')
    expect(tail[1]!.length).toBeLessThanOrEqual(201)
    expect(tail.join('')).not.toContain('[voice] two')
  })

  it('does not call a timeout transient', async () => {
    const run = async () => {
      throw Object.assign(new Error('timed out'), { killed: true, stderr: '' })
    }
    const err = await createEdgeSynth({ python: 'p', script: 's', run })(req).catch(
      (e: unknown) => e,
    )
    expect((err as VoiceError).code).toBe('synth_failed')
    expect((err as VoiceError).transient).toBe(false)
  })
})

describe('runVoiceWithRetry', () => {
  const input = {
    script: scenes('one'),
    references: [],
    config,
    audioDir: '/tmp/a',
  }
  const good = JSON.stringify({
    scenes: [{ id: 'one', mp3: 'one.mp3', words: [word('Hi', 0, 10)] }],
  })

  it('runs the voice process again after the pause when the engine failed once', async () => {
    let calls = 0
    const run = vi.fn(async () => {
      if (++calls === 1) throw Object.assign(new Error('exit 1'), { stderr: '[voice] no audio' })
      return { stdout: good, stderr: '' }
    })
    const sleep = vi.fn(async () => {})
    const { lines, logger } = capture()
    const synth = createEdgeSynth({ python: 'p', script: 's', run, logger })
    const out = await runVoiceWithRetry(input, { synth, logger }, { sleep })
    expect(run).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(VOICE_RETRY_DELAY_MS)
    expect(out.timeline.scenes).toHaveLength(1)
    expect(lines.some((l) => l.msg === 'voice failed, trying the whole voice once more')).toBe(true)
  })

  it('gives up after the second failure with the typed error', async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error('exit 1'), { stderr: '' })
    })
    const synth = createEdgeSynth({ python: 'p', script: 's', run })
    const err = await runVoiceWithRetry(
      input,
      { synth, logger: log },
      { sleep: async () => {} },
    ).catch((e: unknown) => e)
    expect(run).toHaveBeenCalledTimes(2)
    expect((err as VoiceError).code).toBe('synth_failed')
  })

  it.each([
    ['a timeout', () => Object.assign(new Error('t'), { killed: true, stderr: '' })],
    ['a bad scene id', null],
  ])('does not retry %s', async (_name, boom) => {
    const run = vi.fn(async () => {
      throw boom!()
    })
    const synth = createEdgeSynth({ python: 'p', script: 's', run })
    const sleep = vi.fn(async () => {})
    const bad = _name === 'a bad scene id' ? { ...input, script: scenes('bad id!') } : input
    await expect(runVoiceWithRetry(bad, { synth, logger: log }, { sleep })).rejects.toBeInstanceOf(
      VoiceError,
    )
    expect(sleep).not.toHaveBeenCalled()
  })

  it('stops when the job was aborted during the pause', async () => {
    const ctl = new AbortController()
    const run = vi.fn(async () => {
      throw Object.assign(new Error('exit 1'), { stderr: '' })
    })
    const synth = createEdgeSynth({ python: 'p', script: 's', run })
    const sleep = async () => ctl.abort()
    await expect(
      runVoiceWithRetry(input, { synth, logger: log }, { sleep, signal: ctl.signal }),
    ).rejects.toThrow(/aborted/)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
