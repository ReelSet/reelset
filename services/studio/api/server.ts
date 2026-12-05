import { createServer } from 'node:http'
import pino from 'pino'
import { createQwenSynth } from '../craft/engine/qwen'
import { createEdgeSynth } from '../craft/engine/voice'
import { KIT_VERSION } from '../craft/kit/src/kit/version'
import { runJob } from '../craft/engine/run'
import { loadApiConfig } from './config'
import { createHandler } from './handler'
import { JobManager } from './jobs'
import { readFreeMemMb, readSystemSample } from './memory'
import { createRenderClient } from './render-client'
import { createResearchClient } from './research'
import { createStages } from './stages'

const cfg = loadApiConfig(process.env)
const logger = pino({ name: 'studio-api', redact: ['req.headers.authorization'] })

const qwen =
  cfg.qwenUrl && cfg.qwenToken
    ? createQwenSynth({ url: cfg.qwenUrl, token: cfg.qwenToken })
    : undefined
if (!qwen)
  logger.warn('QWEN_TTS_URL or CHATTERBOX_TOKEN is not set: qwen profiles use the fallback')

const stages = createStages({
  research: createResearchClient({
    baseUrl: cfg.researchUrl,
    token: cfg.researchToken,
    logger,
    inJob: () => manager.running() !== null,
  }),
  render: createRenderClient({ baseUrl: cfg.renderUrl }),
  renderUrl: cfg.renderUrl,
  synth: createEdgeSynth({ python: cfg.python, logger }),
  qwen,
  nodeModules: cfg.nodeModules,
  musicBed: cfg.musicBed,
  musicDir: cfg.musicDir,
})

const manager = new JobManager({
  root: cfg.jobsRoot,
  minFreeMb: cfg.minFreeMb,
  jobTimeoutMs: cfg.jobTimeoutMs,
  retainMs: cfg.retainMs,
  freeMemMb: readFreeMemMb,
  logger,
  run: ({ job, jobDir, signal }) =>
    runJob({ job, jobDir, signal }, { stages, logger, env: process.env }),
})

const server = createServer(
  createHandler({
    token: cfg.token,
    manager,
    logger,
    sample: readSystemSample,
    version: `studio-api/1 kit/${KIT_VERSION}`,
  }),
)
server.headersTimeout = 60_000
server.requestTimeout = 5 * 60_000

async function main() {
  await manager.recover()
  const stopSweeper = manager.startSweeper()
  server.listen(cfg.port, cfg.host, () =>
    logger.info(
      {
        host: cfg.host,
        port: cfg.port,
        jobsRoot: cfg.jobsRoot,
        minFreeMb: cfg.minFreeMb,
        jobTimeoutMs: cfg.jobTimeoutMs,
      },
      'studio api listening',
    ),
  )
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      logger.info({ sig }, 'shutting down')
      stopSweeper()
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 10_000).unref()
    })
  }
}

main().catch((err: unknown) => {
  logger.error({ errName: err instanceof Error ? err.name : 'Error' }, 'fatal')
  process.exit(1)
})
