import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts')
const LOCK_FILES = join(import.meta.dir, 'fixtures', 'deps', 'npm-composer')
const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const MAP = '{"version":3,"sources":["a.ts"],"names":[],"mappings":"AAAA"}'
const BUN = process.execPath

let dir: string
let errilo: ReturnType<typeof startMockErrilo> | undefined
let sha: string

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev One',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev One',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
      GIT_COMMITTER_DATE: '2026-12-23T20:20:59Z',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.toString().trim()
}

/** An application: one commit, a build with its source map and a page, a lock file. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-ship-'))
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'feat: one')
  sha = git('rev-parse', 'HEAD')
  cpSync(join(LOCK_FILES, 'package-lock.json'), join(dir, 'package-lock.json'))
  mkdirSync(join(dir, 'dist'))
  writeFileSync(join(dir, 'dist/a.js'), 'var a=1;')
  writeFileSync(join(dir, 'dist/a.js.map'), MAP)
  writeFileSync(join(dir, 'dist/index.html'), '<!doctype html><html><head><title>a')
})

afterEach(() => {
  errilo?.stop()
  errilo = undefined
  rmSync(dir, { recursive: true, force: true })
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

const environment = (url: string, env: Record<string, string> = {}) => ({
  // What the deploy command itself needs to start.
  ...(process.env as Record<string, string>),
  SENTRY_RELEASE: '',
  SENTRY_ENVIRONMENT: '',
  SENTRY_URL: url,
  SENTRY_AUTH_TOKEN: TOKEN,
  SENTRY_ORG: 'acme',
  SENTRY_PROJECT: 'web',
  ERRILO_CREDENTIALS_STORE: 'file',
  ...env,
})

const ship = (args: string[], env: Record<string, string> = {}, url = errilo?.url ?? '') =>
  runCli(['ship', ...args], { cwd: dir, homeDir: dir, env: environment(url, env) })

/** A deploy command that writes what it sees into `seen.json`, then exits with `code`. */
const deploy = (code = 0, ...words: string[]) => [
  '--',
  BUN,
  '-e',
  "require('fs').writeFileSync('seen.json', JSON.stringify([process.env.SENTRY_RELEASE, " +
    `process.env.SENTRY_ENVIRONMENT, ...process.argv.slice(1)])); process.exit(${code})`,
  ...words,
]
const seen = () =>
  existsSync(join(dir, 'seen.json'))
    ? (JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')) as string[])
    : undefined

/** `METHOD last part of the path` of each request that writes something. */
const writes = () =>
  (errilo?.requests ?? [])
    .filter((request) => request.method !== 'GET')
    .map((request) => `${request.method} ${request.path.split('/').findLast((part) => part)}`)

const releaseOf = (path: string) => /\/releases\/([^/]+)\//.exec(path)?.[1]

describe('ship', () => {
  test('with only the token, the organization and the project: everything, under one name', async () => {
    const mock = start()
    const name = `2026.52.32020+${sha.slice(0, 7)}`
    const result = await ship([join(dir, 'dist'), ...deploy()])
    expect(result.stderr).not.toContain('WARN')
    expect(result.code).toBe(0)
    expect(result.stdout).toBe('')

    expect(mock.bundles[0]?.manifest.release).toBe(name)
    expect(readFileSync(join(dir, 'dist/a.js'), 'utf8')).toContain(`"${name}"`)
    expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toContain(`content="${name}"`)
    expect(seen()).toEqual([name, 'production'])

    const encoded = encodeURIComponent(name)
    expect(writes().slice(-4)).toEqual([
      'POST releases',
      `PUT ${encoded}`,
      'POST deploys',
      'PUT packages',
    ])
    const [created, commits, deployed, packages] = mock.requests
      .filter((request) => request.method !== 'GET')
      .slice(-4)
    expect(created?.json).toEqual({ version: name, projects: ['web'] })
    expect(commits?.json).toMatchObject({ commits: [{ id: sha }] })
    expect(deployed?.json).toEqual({ environment: 'production' })
    expect([deployed, packages].map((request) => releaseOf(request?.path ?? ''))).toEqual([
      encoded,
      encoded,
    ])
  })

  test('without a build directory, no source map step; the command sees the release', async () => {
    start()
    const result = await ship(['--release', '1.2.3', '--environment', 'staging', ...deploy()], {
      SENTRY_RELEASE: 'other',
      SENTRY_ENVIRONMENT: 'other',
    })
    expect(result.code).toBe(0)
    expect(seen()).toEqual(['1.2.3', 'staging'])
    expect(writes()).toEqual(['POST releases', 'PUT 1.2.3', 'POST deploys', 'PUT packages'])
    expect(readFileSync(join(dir, 'dist/a.js'), 'utf8')).toBe('var a=1;')
  })

  test('SENTRY_RELEASE and SENTRY_ENVIRONMENT come before the defaults', async () => {
    start()
    await ship(deploy(), { SENTRY_RELEASE: '4.5.6', SENTRY_ENVIRONMENT: 'preview' })
    expect(seen()).toEqual(['4.5.6', 'preview'])
    expect(errilo?.requests.find((request) => request.path.endsWith('/deploys/'))?.json).toEqual({
      environment: 'preview',
    })
  })

  test('--dry-run prints the name and the steps, sends nothing and runs nothing', async () => {
    const mock = start()
    const result = await ship(['--dry-run', join(dir, 'dist'), ...deploy(0, '--password', 'x')])
    expect(result.code).toBe(0)
    expect(result.stdout).toStartWith(`Release: 2026.52.32020+${sha.slice(0, 7)} (git)\n`)
    expect(result.stdout).toContain('Environment: production\n1. Write the debug IDs')
    expect(result.stdout).toContain('\n6. Send the production dependencies of .\n')
    expect(result.stdout).toContain('--password ********')
    expect(seen()).toBeUndefined()
    expect(mock.requests).toEqual([])
    expect(readFileSync(join(dir, 'dist/a.js'), 'utf8')).toBe('var a=1;')
  })

  test('without a lock file, the inventory is skipped with a warning', async () => {
    start()
    rmSync(join(dir, 'package-lock.json'))
    const result = await ship(deploy())
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('WARN dependencies not sent: no lock file found')
    expect(writes().at(-1)).toBe('POST deploys')
  })

  test('a build without source maps is a warning, not the end of the deploy', async () => {
    start()
    rmSync(join(dir, 'dist/a.js.map'))
    const result = await ship([join(dir, 'dist'), ...deploy()])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('WARN source maps skipped, and the release is not written')
    expect(result.stderr).toContain('found 1 JavaScript file(s)')
    expect(writes()[0]).toBe('POST releases')
    expect(seen()).toBeDefined()
  })

  test('stdout is the one of the deploy command alone', () => {
    start()
    const result = Bun.spawnSync(
      [BUN, MAIN, 'ship', '--release', '1.0.0', '--dry-run', '--', BUN, '-e', '0'],
      { cwd: dir, env: environment('http://127.0.0.1:1') },
    )
    expect(result.stdout.toString()).toStartWith('Release: 1.0.0 (--release)')
    // Nobody answers there: the warnings stay off stdout too.
    const real = Bun.spawnSync(
      [BUN, MAIN, 'ship', '--release', '1.0.0', '--', BUN, '-e', 'console.log("https://x")'],
      { cwd: dir, env: environment('http://127.0.0.1:1') },
    )
    expect(real.stdout.toString()).toBe('https://x\n')
    expect(real.exitCode).toBe(0)
  })

  test.each([
    [['dist'], 'ship needs the deploy command after --'],
    [['dist', '--'], 'ship needs the deploy command after --'],
    [['dist', 'npm', '--', 'x'], 'ship takes at most one build directory'],
    [['--nope', '--', 'x'], "Unknown option '--nope'"],
    [['--release', 'a/b', '--', 'x'], 'invalid release (--release): the name holds a slash'],
    [['--release', '', '--', 'x'], 'invalid release (--release): the name is empty'],
    [['--environment', ' ', '--', 'x'], 'invalid environment'],
    [['--project', 'a', '--project', 'b', '--', 'x'], 'ship takes one project'],
    [['--project', 'a,b', '--', 'x'], 'ship takes one project'],
    [['--workspace', '../other', '--', 'x'], 'invalid --workspace'],
  ])('usage error for %j', async (args, message) => {
    const mock = start()
    const result = await ship(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(mock.requests).toEqual([])
  })
})

describe('forbidden cases', () => {
  test('a deploy command that fails: its exit code, and no deploy recorded', async () => {
    start()
    const result = await ship(['--release', '1.0.0', ...deploy(7)])
    expect(result.code).toBe(7)
    expect(result.stderr).toContain('no deploy recorded')
    expect(writes()).toEqual(['POST releases', 'PUT 1.0.0'])

    const missing = await ship(['--release', '1.0.0', '--', 'no-such-command-errilo'])
    expect(missing.code).toBe(127)
    expect(writes().filter((write) => write === 'POST deploys')).toEqual([])
  })

  test('Errilo unreachable: the deploy happens, after one attempt before and one after', async () => {
    const result = await ship([join(dir, 'dist'), ...deploy()], {}, 'http://127.0.0.1:1')
    expect(result.code).toBe(0)
    expect(seen()).toBeDefined()
    expect(result.stderr.match(/cannot reach Errilo/g)).toHaveLength(2)
    expect(result.stderr).toContain('WARN release not created: Errilo does not answer')
    expect(result.stderr).toContain('WARN deploy not recorded: Errilo does not answer')
  })

  test('Errilo that accepts connections and never answers: a bounded wait', async () => {
    const silent = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: () => new Promise<Response>(() => {}),
    })
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const delays: number[] = []
    const spy = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      delays.push(ms)
      return timeout(50)
    })
    try {
      const url = `http://127.0.0.1:${silent.port}`
      const result = await ship([join(dir, 'dist'), ...deploy()], {}, url)
      expect(result.code).toBe(0)
      expect(seen()).toBeDefined()
      // One request before the deploy, one after: two minutes at most in all.
      expect(delays).toEqual([60_000, 60_000])
    } finally {
      spy.mockRestore()
      await silent.stop(true)
    }
  })

  test('Errilo refusing every request never blocks the deploy', async () => {
    start({ failWith: { status: 403, detail: 'forbidden' } })
    const result = await ship([join(dir, 'dist'), ...deploy()])
    expect(result.code).toBe(0)
    expect(seen()).toBeDefined()
    expect(result.stderr).toContain('WARN source maps not uploaded: Errilo answered 403')
    expect(result.stderr).toContain('WARN deploy not recorded: Errilo answered 403')
    // Refused, not down: asking again would change nothing.
    expect(result.stderr.match(/release not created/g)).toHaveLength(1)
  })

  test('Errilo back after the deploy: everything it missed is sent', async () => {
    start({
      get failWith() {
        return seen() ? undefined : { status: 503, detail: 'down' }
      },
    } as MockErriloOptions)
    const result = await ship([join(dir, 'dist'), '--release', '1.0.0', ...deploy()])
    expect(result.code).toBe(0)
    expect(errilo?.bundles[0]?.manifest.release).toBe('1.0.0')
    expect(writes().slice(-4)).toEqual([
      'POST releases',
      'PUT 1.0.0',
      'POST deploys',
      'PUT packages',
    ])
  })

  test.each([
    ['SENTRY_AUTH_TOKEN', 'missing auth token'],
    ['SENTRY_ORG', 'missing organization'],
    ['SENTRY_PROJECT', 'missing project'],
  ])('without %s, an error before anything runs', async (name, message) => {
    const mock = start()
    const result = await ship([join(dir, 'dist'), ...deploy()], { [name]: '' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(message)
    expect(seen()).toBeUndefined()
    expect(mock.requests).toEqual([])
    expect(readFileSync(join(dir, 'dist/a.js'), 'utf8')).toBe('var a=1;')
  })

  test('a build directory that does not exist is an error before anything runs', async () => {
    const mock = start()
    const result = await ship([join(dir, 'nope'), ...deploy()])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('does not exist')
    expect(seen()).toBeUndefined()
    expect(mock.requests).toEqual([])
  })

  test.skipIf(process.getuid?.() === 0)('a build cut short is never deployed', async () => {
    start()
    chmodSync(join(dir, 'dist/a.js'), 0o444)
    const result = await ship([join(dir, 'dist'), ...deploy()])
    chmodSync(join(dir, 'dist/a.js'), 0o644)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('the deploy command was not run')
    expect(seen()).toBeUndefined()
  })

  test('no shell reads the deploy command, and the token never shows', async () => {
    start()
    const words = ['$(touch pwned)', '; touch pwned', '`touch pwned`', '%PATH%', '*', TOKEN]
    for (const args of [[], ['--dry-run'], ['--log-level', 'trace']]) {
      const result = await ship([...args, '--release', '1.0.0', ...deploy(0, ...words)])
      expect(result.code).toBe(0)
      expect(result.stdout + result.stderr).not.toContain(TOKEN)
    }
    expect(seen()?.slice(2)).toEqual(words)
    // Without a shell, an assignment is taken for the program: the error quotes it.
    for (const first of [`SENTRY_AUTH_TOKEN=${TOKEN}`, 'DB_PASSWORD=hunter2']) {
      const result = await ship(['--release', '1.0.0', '--', first, 'x'])
      expect(result.code).toBe(127)
      expect(result.stdout + result.stderr).not.toMatch(new RegExp(`${TOKEN}|hunter2`))
    }
    expect(existsSync(join(dir, 'pwned'))).toBe(false)
  })
})
