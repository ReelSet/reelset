import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const DEPLOY = fileURLToPath(new URL('../deploy/', import.meta.url))
const SMOKE = fileURLToPath(new URL('../../../scripts/smoke/studio/', import.meta.url))
const RESEARCH = fileURLToPath(new URL('../../research/', import.meta.url))

const SECRET_API = 'sentinel-cf-api-token-0001'
const SECRET_ACCOUNT = 'sentinel-account-id-0002'
const SECRET_ZONE = 'sentinel-zone-id-0003'
const SECRET_TUNNEL = 'sentinel-tunnel-token-0004'
const SECRET_BOX = 'sentinel-box-token-0005'

type Run = { code: number; out: string; err: string }

function run(
  cmd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...opts.env },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }))
    child.stdin.end(opts.input ?? '')
  })
}

const read = (path: string) => readFileSync(path, 'utf8')
const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'studio-deploy-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const ls = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : [])

type Reply = { status: number; json?: unknown }
type Handler = (method: string, path: string, body: string, auth: string) => Reply

async function startServer(handler: Handler): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const r = handler(
        req.method ?? 'GET',
        req.url ?? '/',
        Buffer.concat(chunks).toString('utf8'),
        String(req.headers.authorization ?? ''),
      )
      res.writeHead(r.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(r.json ?? {}))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

type Call = { method: string; path: string; body: unknown; auth: string }
type Fake = {
  server: Server
  base: string
  calls: Call[]
}
type FakeState = { tunnels: unknown[]; dns: unknown[]; failPath?: string }

async function startFakeCloudflare(init: Partial<FakeState> = {}): Promise<Fake> {
  const calls: Call[] = []
  const state: FakeState = { tunnels: [], dns: [], ...init }
  const ok = (result: unknown): Reply => ({
    status: 200,
    json: { success: true, errors: [], result },
  })
  const { server, base } = await startServer((method, path, body, auth) => {
    calls.push({ method, path, body: body ? (JSON.parse(body) as unknown) : null, auth })
    if (state.failPath && path.includes(state.failPath)) {
      return { status: 403, json: { success: false, errors: [{ code: 9109, message: 'denied' }] } }
    }
    const a = `/accounts/${SECRET_ACCOUNT}/cfd_tunnel`
    if (method === 'GET' && path.startsWith(`${a}?`)) return ok(state.tunnels)
    if (method === 'POST' && path === a) return ok({ id: 'tun-new', name: 'reelset-studio' })
    if (method === 'PUT' && path.endsWith('/configurations')) return ok({})
    if (method === 'GET' && path.endsWith('/token')) return ok(SECRET_TUNNEL)
    if (method === 'GET' && path.startsWith(`/zones/${SECRET_ZONE}/dns_records?`)) {
      return ok(state.dns)
    }
    if (method === 'POST' && path === `/zones/${SECRET_ZONE}/dns_records`) {
      return ok({ id: 'dns-new' })
    }
    if (method === 'PUT' && path.startsWith(`/zones/${SECRET_ZONE}/dns_records/`)) return ok({})
    return { status: 404, json: { success: false, errors: [{ message: 'no route' }] } }
  })
  return { server, base, calls }
}

function envFile(dir: string): string {
  const f = join(dir, 'env.local')
  writeFileSync(
    f,
    [
      'UNRELATED=1',
      `CLOUDFLARE_API_TOKEN=${SECRET_API}`,
      `CLOUDFLARE_ACCOUNT_ID=${SECRET_ACCOUNT}`,
      `CLOUDFLARE_ZONE_ID=${SECRET_ZONE}`,
      '',
    ].join('\n'),
  )
  return f
}

/** A stand-in for ssh: records its arguments and stdin, never touches a network. */
function fakeSsh(dir: string): { bin: string; args: string; stdin: string } {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const args = join(dir, 'ssh.args')
  const stdin = join(dir, 'ssh.stdin')
  writeFileSync(
    join(bin, 'ssh'),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > '${args}'\ncat > '${stdin}'\n`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  return { bin, args, stdin }
}

const basePath = process.env.PATH ?? ''

describe('tunnel-setup.sh dry run', () => {
  it('prints every call with secrets redacted and makes none', async () => {
    const dir = tmp()
    const ssh = fakeSsh(dir)
    const r = await run(
      'bash',
      [join(DEPLOY, 'tunnel-setup.sh'), '--dry-run', '--env-file', envFile(dir)],
      { env: { PATH: `${ssh.bin}:${basePath}`, CLOUDFLARE_API_BASE: 'http://127.0.0.1:9' } },
    )
    expect(r.code).toBe(0)
    const all = r.out + r.err
    for (const s of [SECRET_API, SECRET_ACCOUNT, SECRET_ZONE, SECRET_TUNNEL]) {
      expect(all).not.toContain(s)
    }
    expect(all).toContain('[REDACTED]')
    expect(all).toMatch(/GET .*cfd_tunnel\?name=reelset-studio/)
    expect(all).toMatch(/POST .*cfd_tunnel/)
    expect(all).toMatch(/PUT .*configurations/)
    expect(all).toContain('"hostname":"studio.reelset.app"')
    expect(all).toContain('"service":"http://127.0.0.1:3200"')
    expect(all).toContain('http_status:404')
    expect(all).toMatch(/dns_records/)
    expect(all).toContain('"proxied":true')
    expect(all).toContain('<tunnel-id>.cfargotunnel.com')
    expect(all).toMatch(/GET .*\/token/)
    expect(all).toMatch(/TUNNEL_TOKEN.*stdin/)
    expect(existsSync(ssh.args)).toBe(false)
  })

  it('fails clearly, naming only the variable, when a credential is missing', async () => {
    const dir = tmp()
    const f = join(dir, 'env.local')
    writeFileSync(f, `CLOUDFLARE_API_TOKEN=${SECRET_API}\n`)
    const r = await run('bash', [join(DEPLOY, 'tunnel-setup.sh'), '--env-file', f])
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('CLOUDFLARE_ACCOUNT_ID')
    expect(r.out + r.err).not.toContain(SECRET_API)
  })
})

describe('tunnel-setup.sh against a fake Cloudflare API', () => {
  let fake: Fake | null = null
  afterEach(async () => {
    await new Promise((r) => fake?.server.close(r))
    fake = null
  })

  async function setup(init: Partial<FakeState> = {}) {
    fake = await startFakeCloudflare(init)
    const dir = tmp()
    const ssh = fakeSsh(dir)
    const r = await run('bash', [join(DEPLOY, 'tunnel-setup.sh'), '--env-file', envFile(dir)], {
      env: { PATH: `${ssh.bin}:${basePath}`, CLOUDFLARE_API_BASE: fake.base },
    })
    return { r, ssh, calls: fake.calls }
  }

  const methods = (calls: Call[]) => calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)

  it('creates the tunnel, config, CNAME, and hands the token to ssh over stdin only', async () => {
    const { r, ssh, calls } = await setup()
    expect(r.code).toBe(0)
    const m = methods(calls)
    expect(m).toContain(`POST /accounts/${SECRET_ACCOUNT}/cfd_tunnel`)
    expect(m).toContain(`PUT /accounts/${SECRET_ACCOUNT}/cfd_tunnel/tun-new/configurations`)
    expect(m).toContain(`POST /zones/${SECRET_ZONE}/dns_records`)
    const create = calls.find((c) => c.method === 'POST' && c.path.endsWith('/cfd_tunnel'))
    expect(create?.body).toMatchObject({ name: 'reelset-studio', config_src: 'cloudflare' })
    const cfg = calls.find((c) => c.path.endsWith('/configurations'))?.body as {
      config: { ingress: Record<string, string>[] }
    }
    expect(cfg.config.ingress).toEqual([
      { hostname: 'studio.reelset.app', service: 'http://127.0.0.1:3200' },
      { service: 'http_status:404' },
    ])
    const dns = calls.find((c) => c.method === 'POST' && c.path.endsWith('/dns_records'))
    expect(dns?.body).toMatchObject({
      type: 'CNAME',
      name: 'studio.reelset.app',
      content: 'tun-new.cfargotunnel.com',
      proxied: true,
    })
    expect(calls.every((c) => c.auth === `Bearer ${SECRET_API}`)).toBe(true)

    expect(read(ssh.stdin).trim()).toBe(SECRET_TUNNEL)
    const sshArgs = read(ssh.args)
    expect(sshArgs).not.toContain(SECRET_TUNNEL)
    expect(sshArgs).toContain('reelset-studio')
    expect(sshArgs).toContain('TUNNEL_TOKEN')
    expect(sshArgs).toContain('640')
    expect(sshArgs).toContain('root:studio')
    for (const s of [SECRET_API, SECRET_TUNNEL, SECRET_ACCOUNT, SECRET_ZONE]) {
      expect(r.out + r.err).not.toContain(s)
    }
  })

  it('reuses an existing tunnel and updates a stale CNAME instead of creating', async () => {
    const { r, calls } = await setup({
      tunnels: [{ id: 'tun-old', name: 'reelset-studio' }],
      dns: [{ id: 'dns-old', type: 'CNAME', name: 'studio.reelset.app', content: 'x.example.com' }],
    })
    expect(r.code).toBe(0)
    const m = methods(calls)
    expect(m).not.toContain(`POST /accounts/${SECRET_ACCOUNT}/cfd_tunnel`)
    expect(m).toContain(`PUT /accounts/${SECRET_ACCOUNT}/cfd_tunnel/tun-old/configurations`)
    expect(m).toContain(`PUT /zones/${SECRET_ZONE}/dns_records/dns-old`)
    expect(m).not.toContain(`POST /zones/${SECRET_ZONE}/dns_records`)
    const put = calls.find((c) => c.path.endsWith('/dns_records/dns-old'))
    expect(put?.body).toMatchObject({ content: 'tun-old.cfargotunnel.com', proxied: true })
  })

  it('refuses to overwrite a non-CNAME record on the hostname', async () => {
    const { r, ssh } = await setup({
      tunnels: [{ id: 'tun-old', name: 'reelset-studio' }],
      dns: [{ id: 'dns-a', type: 'A', name: 'studio.reelset.app', content: '203.0.113.1' }],
    })
    expect(r.code).not.toBe(0)
    expect(r.err).toMatch(/not a CNAME|conflict/i)
    expect(existsSync(ssh.stdin)).toBe(false)
  })

  it('stops on an API error without leaking the credentials', async () => {
    const { r, ssh } = await setup({ failPath: '/configurations' })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('denied')
    expect(existsSync(ssh.stdin)).toBe(false)
    expect(r.out + r.err).not.toContain(SECRET_API)
  })
})

describe('derive-env.sh', () => {
  function secrets(dir: string): string {
    const f = join(dir, 'studio.env')
    writeFileSync(
      f,
      [
        'DEEPSEEK_API_KEY=deepseek-sentinel',
        'CLAUDE_API_KEY=claude-sentinel',
        `STUDIO_BOX_TOKEN=${SECRET_BOX}`,
        `TUNNEL_TOKEN=${SECRET_TUNNEL}`,
        '',
      ].join('\n'),
    )
    return f
  }

  it('research: maps the box secrets onto the names the service reads, mode 600', async () => {
    const dir = tmp()
    const out = join(dir, 'run', 'research')
    mkdirSync(join(dir, 'proj'))
    const r = await run('bash', [join(DEPLOY, 'derive-env.sh'), 'research'], {
      env: {
        STUDIO_ENV_FILE: secrets(dir),
        DERIVE_OUT_DIR: out,
        RESEARCH_PROJECT_DIR: join(dir, 'proj'),
      },
    })
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toMatch(/sentinel/)
    const body = read(join(out, '.env'))
    expect(body).toContain('ANTHROPIC_API_KEY=claude-sentinel')
    expect(body).toContain(`RESEARCH_TOKEN=${SECRET_BOX}`)
    expect(body).toMatch(/^SEARXNG_SECRET=[0-9a-f]{64}$/m)
    expect(body).not.toContain('deepseek-sentinel')
    expect(body).not.toContain(SECRET_TUNNEL)
    expect(statSync(join(out, '.env')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(dir, 'proj', '.env'))).toBe(true)
  })

  it('research: the searxng secret is stable across runs and differs from the box token', async () => {
    const dir = tmp()
    const env = {
      STUDIO_ENV_FILE: secrets(dir),
      DERIVE_OUT_DIR: join(dir, 'o'),
      RESEARCH_PROJECT_DIR: dir,
    }
    await run('bash', [join(DEPLOY, 'derive-env.sh'), 'research'], { env })
    const a = /SEARXNG_SECRET=(\w+)/.exec(read(join(dir, 'o', '.env')))?.[1]
    await run('bash', [join(DEPLOY, 'derive-env.sh'), 'research'], { env })
    const b = /SEARXNG_SECRET=(\w+)/.exec(read(join(dir, 'o', '.env')))?.[1]
    expect(a).toBe(b)
    expect(a).not.toContain(SECRET_BOX)
  })

  it('cloudflared: writes only the tunnel token', async () => {
    const dir = tmp()
    const out = join(dir, 'cf')
    const r = await run('bash', [join(DEPLOY, 'derive-env.sh'), 'cloudflared'], {
      env: { STUDIO_ENV_FILE: secrets(dir), DERIVE_OUT_DIR: out },
    })
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toMatch(/sentinel/)
    expect(read(join(out, 'env')).trim()).toBe(`TUNNEL_TOKEN=${SECRET_TUNNEL}`)
  })

  it('fails when a needed name is missing, without printing values', async () => {
    const dir = tmp()
    const f = join(dir, 'studio.env')
    writeFileSync(f, 'CLAUDE_API_KEY=claude-sentinel\n')
    const r = await run('bash', [join(DEPLOY, 'derive-env.sh'), 'research'], {
      env: { STUDIO_ENV_FILE: f, DERIVE_OUT_DIR: join(dir, 'o'), RESEARCH_PROJECT_DIR: dir },
    })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('STUDIO_BOX_TOKEN')
    expect(r.out + r.err).not.toContain('claude-sentinel')
  })
})

describe('install.sh --check-env', () => {
  const NAMES = ['DEEPSEEK_API_KEY', 'CLAUDE_API_KEY', 'STUDIO_BOX_TOKEN', 'TUNNEL_TOKEN']

  it('passes when all four names have a value', async () => {
    const dir = tmp()
    const f = join(dir, 'e')
    writeFileSync(f, NAMES.map((n) => `${n}=value-sentinel`).join('\n') + '\n')
    const r = await run('bash', [join(DEPLOY, 'install.sh'), '--check-env', f])
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain('value-sentinel')
  })

  it('names every missing or empty variable and never prints a value', async () => {
    const dir = tmp()
    const f = join(dir, 'e')
    writeFileSync(
      f,
      'DEEPSEEK_API_KEY=value-sentinel\nCLAUDE_API_KEY=\nANTHROPIC_API_KEY=other-sentinel\n',
    )
    const r = await run('bash', [join(DEPLOY, 'install.sh'), '--check-env', f])
    expect(r.code).not.toBe(0)
    for (const n of ['CLAUDE_API_KEY', 'STUDIO_BOX_TOKEN', 'TUNNEL_TOKEN']) {
      expect(r.err).toContain(n)
    }
    expect(r.err).not.toMatch(/DEEPSEEK_API_KEY/)
    expect(r.out + r.err).not.toContain('value-sentinel')
    expect(r.out + r.err).not.toContain('other-sentinel')
  })

  it('fails on a missing file', async () => {
    const r = await run('bash', [join(DEPLOY, 'install.sh'), '--check-env', '/nonexistent/x'])
    expect(r.code).not.toBe(0)
  })

  it('needs a host or a mode', async () => {
    const r = await run('bash', [join(DEPLOY, 'install.sh')])
    expect(r.code).not.toBe(0)
    expect(r.err).toMatch(/usage/i)
  })
})

describe('deploy files', () => {
  const unit = (name: string) => read(join(DEPLOY, name))
  const install = read(join(DEPLOY, 'install.sh'))

  it('install.sh never reads values out of the env file, only counts names', () => {
    expect(install).not.toMatch(/cat\s+\S*studio\.env/)
    expect(install).toMatch(/grep -c/)
    expect(install).not.toMatch(/set -x|bash -x/)
  })

  it('install.sh installs every unit and keeps the haiku runner untouched', () => {
    for (const u of [
      'studio-api.service',
      'craft-render.service',
      'research.service',
      'cloudflared.service',
      'prune.service',
      'prune.timer',
    ]) {
      expect(install).toContain(u)
    }
    expect(install).not.toMatch(/(restart|stop|disable|rm).*studio-render\.service/)
    expect(install).toContain('/srv/studio/jobs')
    expect(install).toMatch(/chmod 700 .*\/srv\/studio\/jobs|700.*\/srv\/studio\/jobs/)
    expect(install).toMatch(/npm ci/)
    expect(install).toMatch(/--exclude[= ]'?node_modules/)
    expect(install).toMatch(/swap\.sh/)
  })

  it('research.service restarts on failure, runs compose, and cleans its env link', () => {
    const u = unit('research.service')
    expect(u).toMatch(/^Restart=on-failure/m)
    expect(u).toContain('docker compose')
    expect(u).toContain('derive-env.sh research')
    expect(u).toMatch(/^Requires=docker\.service/m)
  })

  it('cloudflared.service runs as its own user with only the token and a config', () => {
    const u = unit('cloudflared.service')
    expect(u).toMatch(/^Restart=on-failure/m)
    expect(u).toContain('derive-env.sh cloudflared')
    expect(u).toMatch(/^EnvironmentFile=.*\/run\/cloudflared\/env/m)
    expect(u).not.toContain('studio.env')
    expect(u).not.toMatch(/--token\b/)
  })

  it('cloudflared.yml exposes only the studio API and ends in a 404 catch-all', () => {
    const y = unit('cloudflared.yml')
    const services = [...y.matchAll(/^\s*-?\s*service:\s*(\S+)/gm)].map((m) => m[1])
    expect(services).toEqual(['http://127.0.0.1:3200', 'http_status:404'])
    expect(y).toContain('hostname: studio.reelset.app')
  })

  it('prune runs daily from a timer', () => {
    expect(unit('prune.timer')).toMatch(/^OnCalendar=daily/m)
    expect(unit('prune.timer')).toMatch(/^Persistent=true/m)
    expect(unit('prune.service')).toMatch(/^Type=oneshot/m)
    expect(unit('prune.service')).toContain('prune.sh')
  })

  it('research compose caps both containers at 1g and binds the API to loopback', () => {
    const c = read(join(RESEARCH, 'docker-compose.yml'))
    expect(c.match(/mem_limit:\s*1g/g)?.length).toBe(2)
    expect(c).toContain("'127.0.0.1:8088:8088'")
    expect(c).not.toMatch(/'8088:8088'|"8088:8088"|0\.0\.0\.0/)
  })

  it('smoke scripts fail fast and never echo their token', () => {
    for (const f of ['research.sh', 'api.sh', 'render.sh']) {
      const s = read(join(SMOKE, f))
      expect(s).toMatch(/^set -euo pipefail/m)
      expect(s).not.toMatch(/echo[^\n]*\$\{?(TOKEN|STUDIO_BOX_TOKEN|RESEARCH_TOKEN)/)
    }
  })

  it('has no prompt-like text in the deploy docs', () => {
    expect(unit('README.md')).not.toMatch(/^\s*you are\b/im)
  })
})

describe('prune.sh', () => {
  const old = (p: string, hours: number) => {
    const t = new Date(Date.now() - hours * 3_600_000)
    utimesSync(p, t, t)
  }
  const prune = (jobs: string, extra: string[] = []) =>
    run('bash', [join(DEPLOY, 'prune.sh'), ...extra], {
      env: { PRUNE_JOBS_DIR: jobs, PRUNE_SKIP_DOCKER: '1', PRUNE_JOBS_HOURS: '24' },
    })

  it('removes stale craft job dirs and keeps fresh, haiku-runner and kept ones', async () => {
    const jobs = tmp()
    const mk = (name: string, hours: number, marker?: string) => {
      const d = join(jobs, name)
      mkdirSync(d)
      writeFileSync(join(d, 'data.json'), '{}')
      if (marker) mkdirSync(join(d, marker))
      old(d, hours)
      return d
    }
    const stale = mk('job-stale', 30)
    const fresh = mk('job-fresh', 1)
    const haiku = mk('haiku-reel', 90, '.studio')
    const kept = mk('job-kept', 90)
    writeFileSync(join(kept, '.keep'), '')
    old(kept, 90)
    const r = await prune(jobs)
    expect(r.code).toBe(0)
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(haiku)).toBe(true)
    expect(existsSync(kept)).toBe(true)
    expect(r.out).toContain('job-stale')
  })

  it('--dry-run lists but deletes nothing', async () => {
    const jobs = tmp()
    const d = join(jobs, 'job-stale')
    mkdirSync(d)
    old(d, 48)
    const r = await prune(jobs, ['--dry-run'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('job-stale')
    expect(existsSync(d)).toBe(true)
  })

  it('does nothing and succeeds when the jobs dir is absent', async () => {
    const r = await prune(join(tmp(), 'nope'))
    expect(r.code).toBe(0)
  })
})

describe('smoke scripts', () => {
  const servers: Server[] = []
  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  })

  async function serve(handler: Handler) {
    const { server, base } = await startServer(handler)
    servers.push(server)
    return base
  }

  describe('api.sh', () => {
    const script = join(SMOKE, 'api.sh')

    it('passes when /health is 200 and an authed /render/x is absent', async () => {
      const seen: string[] = []
      const base = await serve((method, path, _b, auth) => {
        seen.push(`${method} ${path}`)
        if (path === '/health') return { status: 200, json: { ok: true } }
        if (path === '/render/x' && auth === `Bearer ${SECRET_BOX}`) {
          return { status: 200, json: { state: 'absent' } }
        }
        return { status: 401, json: { error: 'unauthorized' } }
      })
      const r = await run('bash', [script], {
        env: { STUDIO_API_URL: base, STUDIO_BOX_TOKEN: SECRET_BOX },
      })
      expect(r.code).toBe(0)
      expect(r.out + r.err).not.toContain(SECRET_BOX)
      expect(seen).toContain('GET /render/x')
    })

    it('fails on a non-200 health', async () => {
      const base = await serve(() => ({ status: 503, json: {} }))
      const r = await run('bash', [script], {
        env: { STUDIO_API_URL: base, STUDIO_BOX_TOKEN: SECRET_BOX },
      })
      expect(r.code).not.toBe(0)
    })

    it('fails when the authed call is refused, and does not print the token', async () => {
      const base = await serve((_m, path) =>
        path === '/health' ? { status: 200, json: { ok: true } } : { status: 401, json: {} },
      )
      const r = await run('bash', [script], {
        env: { STUDIO_API_URL: base, STUDIO_BOX_TOKEN: SECRET_BOX },
      })
      expect(r.code).not.toBe(0)
      expect(r.out + r.err).not.toContain(SECRET_BOX)
    })

    it('fails when the state is not absent', async () => {
      const base = await serve((_m, path) =>
        path === '/health'
          ? { status: 200, json: { ok: true } }
          : { status: 200, json: { state: 'running' } },
      )
      const r = await run('bash', [script], {
        env: { STUDIO_API_URL: base, STUDIO_BOX_TOKEN: SECRET_BOX },
      })
      expect(r.code).not.toBe(0)
    })

    it('fails without a token', async () => {
      const r = await run('bash', [script], {
        env: { STUDIO_API_URL: 'http://127.0.0.1:9', STUDIO_ENV_FILE: '/nonexistent' },
      })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('STUDIO_BOX_TOKEN')
    })
  })

  describe('research.sh', () => {
    const script = join(SMOKE, 'research.sh')

    it('checks health, submits a one-query job and waits for done', async () => {
      let polls = 0
      let submitted: { queries?: string[] } | null = null
      const base = await serve((method, path, body, auth) => {
        if (path === '/health') return { status: 200, json: { ok: true, running: 0, queued: 0 } }
        if (auth !== `Bearer ${SECRET_BOX}`) return { status: 401, json: {} }
        if (method === 'POST' && path === '/v1/dossier') {
          submitted = JSON.parse(body) as { queries?: string[] }
          return { status: 202, json: { jobId: 'job-1' } }
        }
        if (method === 'GET' && path === '/v1/jobs/job-1') {
          polls += 1
          return { status: 200, json: { status: polls < 2 ? 'running' : 'done' } }
        }
        return { status: 404, json: {} }
      })
      const r = await run('bash', [script], {
        env: { RESEARCH_URL: base, STUDIO_BOX_TOKEN: SECRET_BOX, SMOKE_POLL_S: '0.1' },
      })
      expect(r.code).toBe(0)
      expect(submitted).not.toBeNull()
      expect((submitted as unknown as { queries: string[] }).queries).toHaveLength(1)
      expect(r.out + r.err).not.toContain(SECRET_BOX)
    })

    it('fails when the job ends failed', async () => {
      const base = await serve((method, path) => {
        if (path === '/health') return { status: 200, json: { ok: true } }
        if (method === 'POST') return { status: 202, json: { jobId: 'j' } }
        return { status: 200, json: { status: 'failed', error: 'x' } }
      })
      const r = await run('bash', [script], {
        env: { RESEARCH_URL: base, RESEARCH_TOKEN: SECRET_BOX, SMOKE_POLL_S: '0.1' },
      })
      expect(r.code).not.toBe(0)
    })

    it('fails on a non-200 health before sending anything', async () => {
      let posts = 0
      const base = await serve((method) => {
        if (method === 'POST') posts += 1
        return { status: 500, json: {} }
      })
      const r = await run('bash', [script], {
        env: { RESEARCH_URL: base, RESEARCH_TOKEN: SECRET_BOX },
      })
      expect(r.code).not.toBe(0)
      expect(posts).toBe(0)
    })

    it('fails when the submit is refused', async () => {
      const base = await serve((_m, path) =>
        path === '/health' ? { status: 200, json: { ok: true } } : { status: 429, json: {} },
      )
      const r = await run('bash', [script], {
        env: { RESEARCH_URL: base, RESEARCH_TOKEN: SECRET_BOX },
      })
      expect(r.code).not.toBe(0)
    })
  })

  describe('render.sh', () => {
    const script = join(SMOKE, 'render.sh')

    function appDir(): string {
      const app = tmp()
      mkdirSync(join(app, 'node_modules', 'remotion'), { recursive: true })
      writeFileSync(join(app, 'node_modules', 'remotion', 'index.js'), '')
      return app
    }

    it('writes a fixture job, renders and encodes it, then removes the job dir', async () => {
      const jobs = tmp()
      const posts: { path: string; body: Record<string, unknown> }[] = []
      const checks: boolean[] = []
      const base = await serve((method, path, body) => {
        if (path === '/health') return { status: 200, json: { ok: true } }
        if (method === 'POST') {
          const b = JSON.parse(body) as Record<string, string>
          posts.push({ path, body: b })
          const project = b.project as string
          if (path === '/render') {
            mkdirSync(join(project, 'out'), { recursive: true })
            writeFileSync(join(project, 'out', 'reel.mp4'), 'x'.repeat(2048))
            checks.push(
              existsSync(join(project, 'src', 'index.ts')),
              existsSync(join(project, 'node_modules', 'remotion')),
              (statSync(project).mode & 0o777) === 0o700,
            )
            return { status: 200, json: { out: 'out/reel.mp4', frames: 30 } }
          }
          if (path === '/encode') {
            writeFileSync(join(project, 'out', 'final.mp4'), 'y'.repeat(2048))
            writeFileSync(join(project, 'out', 'poster.jpg'), 'z')
            return { status: 200, json: { bytes: 2048, crf: 23 } }
          }
        }
        return { status: 404, json: {} }
      })
      const r = await run('bash', [script], {
        env: { RENDER_URL: base, SMOKE_JOBS_DIR: jobs, STUDIO_APP_DIR: appDir() },
      })
      expect(r.err).toBe('')
      expect(r.code).toBe(0)
      expect(r.out).toContain('ok')
      expect(posts.map((p) => p.path)).toEqual(['/render', '/encode'])
      expect(posts[1]?.body).toMatchObject({
        crf: expect.any(Number),
        maxBytes: expect.any(Number),
      })
      expect(checks).toEqual([true, true, true])
      expect(ls(jobs)).toEqual([])
    })

    it('fails, and still cleans up, when the render server errors', async () => {
      const jobs = tmp()
      const base = await serve((method, path) =>
        path === '/health'
          ? { status: 200, json: { ok: true } }
          : method === 'POST'
            ? { status: 500, json: { error: 'boom' } }
            : { status: 404, json: {} },
      )
      const r = await run('bash', [script], {
        env: { RENDER_URL: base, SMOKE_JOBS_DIR: jobs, STUDIO_APP_DIR: appDir() },
      })
      expect(r.code).not.toBe(0)
      expect(ls(jobs)).toEqual([])
    })

    it('fails when the final video is empty', async () => {
      const jobs = tmp()
      const base = await serve((_m, path, body) => {
        if (path === '/health') return { status: 200, json: { ok: true } }
        const project = (JSON.parse(body) as Record<string, string>).project as string
        mkdirSync(join(project, 'out'), { recursive: true })
        if (path === '/render') writeFileSync(join(project, 'out', 'reel.mp4'), 'x')
        if (path === '/encode') writeFileSync(join(project, 'out', 'final.mp4'), '')
        return { status: 200, json: {} }
      })
      const r = await run('bash', [script], {
        env: { RENDER_URL: base, SMOKE_JOBS_DIR: jobs, STUDIO_APP_DIR: appDir() },
      })
      expect(r.code).not.toBe(0)
    })

    it('fails on a non-200 health', async () => {
      const base = await serve(() => ({ status: 502, json: {} }))
      const r = await run('bash', [script], {
        env: { RENDER_URL: base, SMOKE_JOBS_DIR: tmp(), STUDIO_APP_DIR: appDir() },
      })
      expect(r.code).not.toBe(0)
    })
  })
})
