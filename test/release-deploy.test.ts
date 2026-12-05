import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'

let errilo: ReturnType<typeof startMockErrilo>

async function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  await release(['create', '1.0.0'])
  errilo.requests.length = 0
}

beforeEach(() => start())
afterEach(() => errilo.stop())

const release = (args: string[]) =>
  runCli(['release', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    },
  })

const DEPLOYS = 'POST /api/0/organizations/acme/releases/1.0.0/deploys/'

describe('release deploy', () => {
  test('records a deploy, as Sentry CLI v4 sends it', async () => {
    const result = await release(['deploy', '1.0.0', 'production'])
    expect(result).toEqual({
      code: 0,
      stdout: 'Recorded the deploy of 1.0.0 to production\n',
      stderr: '',
    })
    expect(errilo.requests.map((request) => `${request.method} ${request.path}`)).toEqual([DEPLOYS])
    expect(errilo.requests[0]?.json).toEqual({ environment: 'production' })
    expect(errilo.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`)
  })

  test('the token never appears, even at debug level on success', async () => {
    const result = await release([
      'deploy',
      '1.0.0',
      'production',
      '--log-level',
      'debug',
      '--json',
    ])
    expect(result.code).toBe(0)
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(TOKEN)
  })

  test('name, --url, --started and --finished', async () => {
    const result = await release([
      'deploy',
      'acme/1.0.0',
      'staging',
      'Deploy 42',
      '--url',
      'https://ci.example.com/run/42',
      '--started',
      '2026-12-05T10:00:00Z',
      '--finished',
      '2026-12-05T10:05:00Z',
    ])
    expect(result.stdout).toBe('Recorded the deploy of 1.0.0 to staging (Deploy 42)\n')
    expect(errilo.requests[0]?.json).toEqual({
      environment: 'staging',
      name: 'Deploy 42',
      url: 'https://ci.example.com/run/42',
      dateStarted: '2026-12-05T10:00:00Z',
      dateFinished: '2026-12-05T10:05:00Z',
    })
  })

  test('--time sets the start and the end from now', async () => {
    const before = Date.now()
    await release(['deploy', '1.0.0', 'production', '-t', '120'])
    const body = errilo.requests[0]?.json as { dateStarted: string; dateFinished: string }
    const finished = Date.parse(body.dateFinished)
    expect(finished).toBeGreaterThanOrEqual(before)
    expect(finished - Date.parse(body.dateStarted)).toBe(120_000)
  })

  test('--json prints the deploy; --dry-run sends nothing', async () => {
    const json = await release(['deploy', '1.0.0', 'production', '--json'])
    expect(JSON.parse(json.stdout)).toMatchObject({ id: '1', environment: 'production' })
    errilo.requests.length = 0
    const dry = await release(['deploy', '1.0.0', 'production', 'n1', '-n'])
    expect(dry.stdout).toBe(
      'Would record the deploy of 1.0.0 to production (n1) in acme (dry run: nothing sent)\n',
    )
    expect(errilo.requests).toHaveLength(0)
  })

  test('an unknown release fails with the message of Errilo, without the token', async () => {
    const result = await release(['deploy', '9.9.9', 'production', '--log-level', 'debug'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo answered 404')
    expect(result.stderr).not.toContain(TOKEN)
  })

  test.each([
    [['deploy', '1.0.0'], 'takes a version, an environment and an optional name'],
    [['deploy', '1.0.0', 'prod', 'name', 'extra'], 'takes a version, an environment'],
    [['deploy', '1.0.0', ' '], 'the environment is empty'],
    [
      ['deploy', '1.0.0', 'prod', '-t', '60', '--started', '2026-12-05T10:00:00Z'],
      'do not combine',
    ],
    [['deploy', '1.0.0', 'prod', '--time', 'soon'], "invalid --time 'soon'"],
    [['deploy', '1.0.0', 'prod', '--finished', 'later'], "invalid --finished 'later'"],
    [['deploy', '1.0.0', 'prod', '-e', 'prod'], "Unknown option '-e'"],
  ])('usage error for %p', async (args, message) => {
    const result = await release(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(errilo.requests).toHaveLength(0)
  })
})

describe('release deploys', () => {
  test('lists the deploys, the most recent first', async () => {
    await release(['deploy', '1.0.0', 'staging', '--finished', '2026-12-05T10:00:00Z'])
    await release([
      'deploy',
      '1.0.0',
      'production',
      'Deploy 42',
      '--url',
      'https://ci.example.com/42',
      '--finished',
      '2026-12-05T11:00:00Z',
    ])
    const result = await release(['deploys', '1.0.0'])
    expect(result).toEqual({
      code: 0,
      stdout:
        '2026-12-05T11:00:00Z  production (Deploy 42)  https://ci.example.com/42\n' +
        '2026-12-05T10:00:00Z  staging\n',
      stderr: '',
    })
    const json = await release(['deploys', '1.0.0', '--json'])
    expect(JSON.parse(json.stdout)).toHaveLength(2)
  })

  test('a release without deploys', async () => {
    const result = await release(['deploys', '1.0.0'])
    expect(result.stdout).toBe('No deploy of release 1.0.0\n')
  })
})
