import { afterEach, describe, expect, test } from 'bun:test'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const CHECK = 'GET /api/v1/organizations/acme/projects/web/release-check'

let errilo: ReturnType<typeof startMockErrilo> | undefined

afterEach(() => errilo?.stop())

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

interface Options {
  url?: string
  sleep?: (ms: number) => Promise<void>
  extraEnv?: Record<string, string>
}

const deploy = (args: string[], { url, sleep, extraEnv }: Options = {}) =>
  runCli(['deploy', 'check', ...args], {
    env: {
      SENTRY_URL: url ?? errilo?.url ?? 'http://127.0.0.1:1',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ...extraEnv,
    },
    ...(sleep ? { sleep } : {}),
  })

const newIssue = {
  verdict: 'broken',
  reasons: ['new_issues'],
  newIssues: {
    total: 1,
    items: [{ id: 12, title: 'TypeError: x is undefined', firstSeen: '2026-12-06T10:03:00.000Z' }],
  },
}

const degraded = {
  verdict: 'degraded',
  reasons: ['error_rate'],
  events: {
    count: 60,
    perMinute: 6,
    previous: { version: '1.0.0', count: 20, perMinute: 2 },
    ratio: 3,
  },
}

const requestsOf = () => errilo?.requests.map((r) => `${r.method} ${r.path}`) ?? []

describe('deploy check', () => {
  test('a healthy release exits 0', async () => {
    start()
    const result = await deploy(['1.2.3', '--since', '10m'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Release 1.2.3 of acme/web: OK')
    expect(result.stderr).toBe('')
    expect(requestsOf()).toEqual([CHECK])
    const request = errilo?.requests[0]
    const query = new URLSearchParams(request?.query)
    expect(query.get('version')).toBe('1.2.3')
    expect(request?.authorization).toBe(`Bearer ${TOKEN}`)
    const since = Date.parse(query.get('since') as string)
    expect(Date.now() - since).toBeGreaterThanOrEqual(10 * 60_000)
    expect(Date.now() - since).toBeLessThan(10 * 60_000 + 10_000)
    expect(query.has('environment')).toBe(false)
  })

  test('a release with a new issue exits 1 and shows the link of the issue', async () => {
    start({ releaseCheck: { body: newIssue } })
    const result = await deploy(['acme/1.2.3', '--since', '10m'])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('BROKEN')
    expect(result.stdout).toContain('TypeError: x is undefined')
    expect(result.stdout).toContain(`${errilo?.url}/acme/issues/12`)
  })

  test('the link of an issue keeps the path Errilo is served under', async () => {
    start({ releaseCheck: { body: newIssue } })
    const result = await deploy(['1.2.3', '--since', '10m'], { url: `${errilo?.url}/errilo/` })
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(`${errilo?.url}/errilo/acme/issues/12`)
  })

  test('regressions, counts, rate and the previous release are shown', async () => {
    start({
      releaseCheck: {
        body: {
          verdict: 'broken',
          reasons: ['regressions'],
          regressedIssues: {
            total: 3,
            items: [{ id: 7, title: 'Old bug', regressedAt: '2026-12-06T10:05:00.000Z' }],
          },
          events: degraded.events,
        },
      },
    })
    const result = await deploy(['1.2.3', '--since', '10m'])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('Regressions (3):')
    expect(result.stdout).toContain('#7 Old bug')
    expect(result.stdout).toContain('and 2 more')
    expect(result.stdout).toContain('60 events (6/min)')
    expect(result.stdout).toContain('Previous release 1.0.0: 20 events (2/min), ratio 3x')
  })

  test('control characters of an issue title never reach the terminal', async () => {
    start({
      releaseCheck: {
        body: {
          ...newIssue,
          newIssues: {
            total: 1,
            items: [
              { id: 1, title: 'bad\u001b[2J\u0007title\nline', firstSeen: '2026-12-06T10:00:00Z' },
            ],
          },
        },
      },
    })
    const result = await deploy(['1.2.3', '--since', '10m'])
    expect(result.stdout).not.toContain('\u001b')
    expect(result.stdout).not.toContain('\u0007')
    expect(result.stdout).toContain('bad?[2J?title line')
  })

  test('degraded exits 0 with a warning', async () => {
    start({ releaseCheck: { body: degraded } })
    const result = await deploy(['1.2.3', '--since', '10m'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('DEGRADED')
    expect(result.stderr).toContain('warning: the release is degraded')
  })

  test('degraded exits 3 with --fail-on degraded', async () => {
    start({ releaseCheck: { body: degraded } })
    const result = await deploy(['1.2.3', '--since', '10m', '--fail-on', 'degraded'])
    expect(result.code).toBe(3)
    expect(result.stderr).not.toContain('warning')
  })

  test('--environment is sent', async () => {
    start()
    await deploy(['1.2.3', '--since', '10m', '-e', 'production'])
    expect(new URLSearchParams(errilo?.requests[0]?.query).get('environment')).toBe('production')
  })

  test('--since accepts an ISO date, sent normalized', async () => {
    start()
    const date = new Date(Date.now() - 3_600_000).toISOString()
    const result = await deploy(['1.2.3', '--since', date.replace('Z', '+00:00')])
    expect(result.code).toBe(0)
    expect(new URLSearchParams(errilo?.requests[0]?.query).get('since')).toBe(date)
  })

  test('the version may contain a slash and is sent in the query', async () => {
    start()
    await deploy(['acme/web@1.0/rc', '--since', '1h'])
    expect(new URLSearchParams(errilo?.requests[0]?.query).get('version')).toBe('web@1.0/rc')
  })
})

describe('--json', () => {
  test('prints one object: the answer, a url on each issue and the exit code', async () => {
    start({
      releaseCheck: {
        body: {
          ...newIssue,
          regressedIssues: {
            total: 1,
            items: [{ id: 7, title: 'Old', regressedAt: '2026-12-06T10:05:00.000Z' }],
          },
        },
      },
    })
    const result = await deploy(['1.2.3', '--since', '10m', '--json'])
    expect(result.code).toBe(1)
    const body = JSON.parse(result.stdout)
    expect(body.verdict).toBe('broken')
    expect(body.exitCode).toBe(1)
    expect(body.project).toEqual({ slug: 'web', name: 'Web' })
    expect(body.newIssues.items[0]).toEqual({
      id: 12,
      title: 'TypeError: x is undefined',
      firstSeen: '2026-12-06T10:03:00.000Z',
      url: `${errilo?.url}/acme/issues/12`,
    })
    expect(body.regressedIssues.items[0].url).toBe(`${errilo?.url}/acme/issues/7`)
    expect(body.thresholds).toEqual({ degradedRatio: 2, minEvents: 10 })
  })

  test('no verdict: a null verdict and an error, exit 4', async () => {
    start({
      releaseCheck: {
        status: 404,
        body: { code: 'release_not_found', message: 'release not found' },
      },
    })
    const result = await deploy(['1.2.3', '--since', '10m', '--json'])
    expect(result.code).toBe(4)
    const body = JSON.parse(result.stdout)
    expect(body.verdict).toBeNull()
    expect(body.exitCode).toBe(4)
    expect(body.error.message).toContain('release not found')
    expect(typeof body.error.code).toBe('string')
  })
})

describe('no verdict: exit 4, never ok', () => {
  test('Errilo unreachable (closed port)', async () => {
    const closed = startMockErrilo()
    const url = closed.url
    closed.stop()
    const result = await deploy(['1.2.3', '--since', '10m'], { url })
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('cannot reach Errilo')
    expect(result.stderr).toContain('no verdict')
    expect(result.stdout).toBe('')
    expect(result.stderr + result.stdout).not.toContain(TOKEN)
  })

  test('an unknown release (404)', async () => {
    start({
      releaseCheck: {
        status: 404,
        body: { code: 'release_not_found', message: 'release not found' },
      },
    })
    const result = await deploy(['1.2.3', '--since', '10m'])
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('release not found')
  })

  test('401 and 403, naming the scope', async () => {
    start({ releaseCheck: { status: 401, body: { code: 'unauthorized', message: 'no' } } })
    expect((await deploy(['1', '--since', '10m'])).code).toBe(4)
    errilo?.stop()
    start({ releaseCheck: { status: 403, body: { code: 'forbidden', message: 'no' } } })
    const result = await deploy(['1', '--since', '10m'])
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('project:read')
  })

  test('an answer that cannot be read', async () => {
    start({ releaseCheck: { body: 'this is not json' } })
    expect((await deploy(['1', '--since', '10m'])).code).toBe(4)
    errilo?.stop()
    start({ releaseCheck: { body: { verdict: 'fine' } } })
    expect((await deploy(['1', '--since', '10m'])).code).toBe(4)
    errilo?.stop()
    start({ releaseCheck: { body: { events: null } } })
    const result = await deploy(['1', '--since', '10m'])
    expect(result.code).toBe(4)
    expect(result.stdout).toBe('')
  })

  test('a missing token is no verdict, not broken', async () => {
    start()
    const result = await runCli(['deploy', 'check', '1', '--since', '10m'], {
      env: { SENTRY_URL: errilo?.url as string, SENTRY_ORG: 'acme', SENTRY_PROJECT: 'web' },
    })
    expect(result.code).toBe(4)
    expect(requestsOf()).toEqual([])
  })

  test('a 422 on since is a usage error (2), not a verdict', async () => {
    start({
      releaseCheck: {
        status: 422,
        body: { errors: [{ field: 'since', code: 'since_too_old', message: 'too old' }] },
      },
    })
    const result = await deploy(['1', '--since', '10m'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('since')
  })

  test('a 422 on another field names the field and exits 2', async () => {
    start({
      releaseCheck: {
        status: 422,
        body: { errors: [{ field: 'version', code: 'too_big', message: 'too long' }] },
      },
    })
    const result = await deploy(['1', '--since', '10m'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('version')
    expect(result.stdout).toBe('')
  })
})

describe('--wait', () => {
  test('waits, then asks since the launch', async () => {
    start()
    const waits: number[] = []
    const events: string[] = []
    const before = Date.now()
    const result = await deploy(['1.2.3', '--wait', '10m'], {
      sleep: async (ms) => {
        waits.push(ms)
        events.push(`sleep:${errilo?.requests.length}`)
      },
    })
    const after = Date.now()
    expect(result.code).toBe(0)
    expect(waits).toEqual([600_000])
    // Nothing was asked before the wait ended.
    expect(events).toEqual(['sleep:0'])
    expect(requestsOf()).toEqual([CHECK])
    expect(result.stderr).toContain('Waiting 10m before checking release 1.2.3')
    const since = Date.parse(new URLSearchParams(errilo?.requests[0]?.query).get('since') as string)
    expect(since).toBeGreaterThanOrEqual(before)
    expect(since).toBeLessThanOrEqual(after)
  })

  test('--since given with --wait is resolved at launch, before the wait', async () => {
    start()
    const before = Date.now()
    await deploy(['1.2.3', '--since', '5m', '--wait', '1m'], { sleep: async () => {} })
    const since = Date.parse(new URLSearchParams(errilo?.requests[0]?.query).get('since') as string)
    expect(since).toBeGreaterThanOrEqual(before - 5 * 60_000 - 1000)
    expect(since).toBeLessThanOrEqual(Date.now() - 5 * 60_000)
  })

  test('a failing Errilo after the wait still gives 4', async () => {
    start({ releaseCheck: { status: 500, body: {} } })
    const result = await deploy(['1.2.3', '--wait', '1m'], { sleep: async () => {} })
    expect(result.code).toBe(4)
  })
})

describe('usage errors (2, no request)', () => {
  const cases: [string, string[]][] = [
    ['neither --since nor --wait', ['1.2.3']],
    ['--since over 24 hours', ['1.2.3', '--since', '2d']],
    ['--since in the future', ['1.2.3', '--since', '2999-01-01T00:00:00Z']],
    ['--since without a time zone', ['1.2.3', '--since', '2026-12-06T10:00:00']],
    ['--since too old once the wait is counted', ['1.2.3', '--since', '23h30m', '--wait', '1h']],
    ['--wait over 1 hour', ['1.2.3', '--wait', '2h']],
    ['--wait zero', ['1.2.3', '--wait', '0s']],
    ['--fail-on something else', ['1.2.3', '--since', '10m', '--fail-on', 'ok']],
    ['no version', ['--since', '10m']],
    ['an unknown option', ['1', '--since', '10m', '--nope']],
  ]
  for (const [name, args] of cases) {
    test(name, async () => {
      start()
      const result = await deploy(args, { sleep: async () => {} })
      expect(result.code).toBe(2)
      expect(result.stdout).toBe('')
      expect(requestsOf()).toEqual([])
    })
  }

  test('no project configured', async () => {
    start()
    const result = await runCli(['deploy', 'check', '1', '--since', '10m'], {
      env: { SENTRY_URL: errilo?.url as string, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
    })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('missing project')
    expect(requestsOf()).toEqual([])
  })

  test('no organization configured', async () => {
    start()
    const result = await runCli(['deploy', 'check', '1', '--since', '10m'], {
      env: { SENTRY_URL: errilo?.url as string, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_PROJECT: 'web' },
    })
    expect(result.code).toBe(2)
    expect(requestsOf()).toEqual([])
  })

  test('an unknown subcommand points to release deploy', async () => {
    const result = await runCli(['deploy', 'new'], { env: {} })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('release deploy')
  })

  test('--help', async () => {
    const result = await runCli(['deploy', 'check', '--help'], { env: {} })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('--fail-on degraded')
    expect((await runCli(['deploy', '--help'], { env: {} })).code).toBe(0)
  })

  test('the v3 `deploys` command keeps its message', async () => {
    const result = await runCli(['deploys', 'new', '-e', 'prod'], { env: {} })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('errilo-cli release deploy')
  })
})

describe('forbidden cases', () => {
  test('the token never appears, even at debug level, on every outcome', async () => {
    const outcomes: MockErriloOptions[] = [
      {},
      { releaseCheck: { body: newIssue } },
      { releaseCheck: { body: degraded } },
      { releaseCheck: { status: 500, body: { message: `echo ${TOKEN}` } } },
    ]
    for (const options of outcomes) {
      start(options)
      for (const extra of [[], ['--json']]) {
        const result = await deploy(['1.2.3', '--since', '10m', '--log-level', 'debug', ...extra])
        expect(result.stdout).not.toContain(TOKEN)
        expect(result.stderr).not.toContain(TOKEN)
      }
      errilo?.stop()
    }
  })

  test('requests only go to the configured Errilo, to the release-check route', async () => {
    start({ releaseCheck: { body: newIssue } })
    await deploy(['1.2.3', '--since', '10m', '--wait', '1m'], { sleep: async () => {} })
    expect(requestsOf()).toEqual([CHECK])
  })

  test('an Errilo failure never gives 0 (nor 1)', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 502, 503]) {
      start({ releaseCheck: { status, body: { code: 'x', message: 'x' } } })
      const result = await deploy(['1', '--since', '10m'])
      expect(result.code).toBe(4)
      errilo?.stop()
    }
  })
})
