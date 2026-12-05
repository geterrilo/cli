import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'

let errilo: ReturnType<typeof startMockErrilo>

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

beforeEach(() => start())
afterEach(() => errilo.stop())

const release = (args: string[], env: Record<string, string> = {}) =>
  runCli(['release', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ...env,
    },
  })

const calls = () => errilo.requests.map((request) => `${request.method} ${request.path}`)

describe('release create', () => {
  test('creates the release for the configured project', async () => {
    const result = await release(['create', '1.0.0'])
    expect(result).toEqual({
      code: 0,
      stdout:
        'Created release 1.0.0 for web\nFinalize it with: errilo-cli release finalize 1.0.0\n',
      stderr: '',
    })
    expect(calls()).toEqual(['POST /api/0/organizations/acme/releases/'])
    expect(errilo.requests[0]?.json).toEqual({ version: '1.0.0', projects: ['web'] })
    expect(errilo.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`)
  })

  test('-p, --project, --finalize, --ref and --url', async () => {
    const result = await release([
      'create',
      '1.0.0',
      '-p',
      'web,api',
      '--project',
      'docs',
      '--finalize',
      '--ref',
      'main',
      '--url',
      'https://example.com/r',
    ])
    expect(result.stdout).toBe('Created release 1.0.0 for docs, web, api, finalized\n')
    const body = errilo.requests[0]?.json as Record<string, unknown>
    expect(body).toMatchObject({
      version: '1.0.0',
      projects: ['docs', 'web', 'api'],
      ref: 'main',
      url: 'https://example.com/r',
    })
    expect(Number.isNaN(Date.parse(body.dateReleased as string))).toBe(false)
  })

  test('<org>/<version> targets another organization', async () => {
    await release(['create', 'other/2.0.0'])
    expect(calls()).toEqual(['POST /api/0/organizations/other/releases/'])
    expect(errilo.requests[0]?.json).toMatchObject({ version: '2.0.0' })
  })

  test('creating a release that exists succeeds', async () => {
    await release(['create', '1.0.0'])
    const result = await release(['create', '1.0.0'])
    expect(result.code).toBe(0)
  })

  test('--dry-run sends nothing, not even with a token', async () => {
    const result = await release(['create', '1.0.0', '-n', '--finalize'])
    expect(result.stdout).toBe(
      'Would create release 1.0.0 in acme for web, finalized (dry run: nothing sent)\n',
    )
    expect(errilo.requests).toHaveLength(0)
  })

  test('--json prints the release', async () => {
    const result = await release(['create', '1.0.0', '--json'])
    expect(JSON.parse(result.stdout)).toMatchObject({
      version: '1.0.0',
      projects: [{ slug: 'web' }],
    })
  })

  test('without a project, sends nothing', async () => {
    const result = await release(['create', '1.0.0'], { SENTRY_PROJECT: '' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('missing project')
    expect(errilo.requests).toHaveLength(0)
  })
})

describe('release finalize', () => {
  test('sets the release date, now by default', async () => {
    await release(['create', '1.0.0'])
    const before = Date.now()
    const result = await release(['finalize', '1.0.0'])
    expect(result.code).toBe(0)
    expect(calls().at(-1)).toBe('PUT /api/0/organizations/acme/releases/1.0.0/')
    const body = errilo.requests.at(-1)?.json as { dateReleased: string }
    expect(Date.parse(body.dateReleased)).toBeGreaterThanOrEqual(before - 1000)
    expect(result.stdout).toBe(`Finalized release 1.0.0, released ${body.dateReleased}\n`)
  })

  test('--released and --url', async () => {
    await release(['create', '1.0.0'])
    await release(['finalize', '1.0.0', '--released', '2026-12-01T10:00:00Z', '--url', 'https://x'])
    expect(errilo.requests.at(-1)?.json).toEqual({
      dateReleased: '2026-12-01T10:00:00Z',
      url: 'https://x',
    })
  })

  test('the version is encoded in the URL', async () => {
    await release(['create', '1.0.0+build 7'])
    await release(['finalize', '1.0.0+build 7'])
    expect(calls().at(-1)).toBe('PUT /api/0/organizations/acme/releases/1.0.0%2Bbuild%207/')
  })

  test('an unknown release fails with the message of Errilo', async () => {
    const result = await release(['finalize', '9.9.9'])
    expect(result.code).toBe(1)
    expect(result.stderr).toBe(
      'error: Errilo answered 404 on /api/0/organizations/acme/releases/9.9.9/: Release not found\n',
    )
  })

  test('an invalid --released is a usage error, nothing sent', async () => {
    const result = await release(['finalize', '1.0.0', '--released', 'yesterday'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("invalid --released 'yesterday'")
    expect(errilo.requests).toHaveLength(0)
  })
})

describe('release view', () => {
  test('shows the release', async () => {
    await release(['create', '1.0.0', '--finalize'])
    const result = await release(['view', '1.0.0', '--fresh'])
    expect(result.code).toBe(0)
    expect(calls().at(-1)).toBe('GET /api/0/organizations/acme/releases/1.0.0/')
    expect(result.stdout).toContain('Version:    1.0.0\nStatus:     Finalized\n')
    expect(result.stdout).toContain('Projects:   web\n')
  })

  test('--json', async () => {
    await release(['create', '1.0.0'])
    const result = await release(['view', '1.0.0', '--json'])
    expect(JSON.parse(result.stdout)).toMatchObject({ version: '1.0.0', dateReleased: null })
  })
})

describe('forbidden cases', () => {
  test('a 403 is explained, and the token never appears', async () => {
    errilo.stop()
    start({ failWith: { status: 403, detail: `forbidden for ${TOKEN}` } })
    const result = await release(['view', '1.0.0', '--log-level', 'trace'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo answered 403')
    expect(result.stderr).toContain('project:releases scope')
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(TOKEN)
  })
})

describe('usage', () => {
  test.each([
    [['create'], 'release create takes exactly one version'],
    [['create', 'a', 'b'], 'release create takes exactly one version'],
    [['create', 'acme/'], 'the version is empty'],
    [['info', '1.0.0'], "'release info' does not exist in Sentry CLI v4"],
    [[], 'release needs a subcommand'],
  ])('%p', async (args, message) => {
    const result = await release(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(errilo.requests).toHaveLength(0)
  })

  test('--help of a subcommand', async () => {
    const result = await release(['finalize', '--help'])
    expect(result.stdout).toContain('Usage: errilo-cli release finalize [<org>/]<version>')
  })
})
