import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

let dir: string
let errilo: ReturnType<typeof startMockErrilo> | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-doctor-'))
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

function write(path: string, content: string | object) {
  const file = join(dir, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
}

const dsnOf = (url: string) => `${url.replace('://', `://${KEY}@`)}/42`

const doctor = (args: string[] = [], env: Record<string, string> = {}) =>
  runCli(['doctor', ...args], {
    cwd: dir,
    homeDir: dir,
    env: {
      SENTRY_URL: errilo?.url ?? 'http://127.0.0.1:9',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ...env,
    },
  })

type JsonChecks = {
  ok: boolean
  checks: { id: string; status: string; detail: string; hint?: string }[]
}

async function doctorJson(args: string[] = [], env: Record<string, string> = {}) {
  const result = await doctor([...args, '--json'], env)
  const report = JSON.parse(result.stdout) as JsonChecks
  const byId = Object.fromEntries(report.checks.map((found) => [found.id, found]))
  return { result, report, byId }
}

describe('doctor', () => {
  test('everything ready: every check passes, exit 0, readable output', async () => {
    const mock = start()
    write('package.json', {
      dependencies: { '@sentry/react': '^10.0.0' },
      devDependencies: { '@sentry/vite-plugin': '^4.0.0' },
    })
    write('node_modules/@sentry/react/package.json', { version: '10.2.0' })
    write(
      'dist/assets/app.js',
      'console.log(1)\n//# debugId=00000000-0000-4000-8000-000000000001\n//# sourceMappingURL=app.js.map\n',
    )
    write('dist/assets/app.js.map', '{"version":3,"sources":[],"mappings":""}')
    const result = await doctor()
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(
      `✓ Configuration  URL ${mock.url} (SENTRY_URL), organization acme (SENTRY_ORG)`,
    )
    expect(result.stdout).toContain(`✓ Errilo         ${mock.url} answers`)
    expect(result.stdout).toContain('✓ Auth token     accepted by Errilo')
    expect(result.stdout).toContain('✓ Organization   acme: the token can upload')
    expect(result.stdout).toContain('✓ Project        web exists in acme')
    expect(result.stdout).toContain('✓ Sentry SDK     @sentry/react 10.2.0')
    expect(result.stdout).toContain('✓ Build plugin   @sentry/vite-plugin ^4.0.0')
    expect(result.stdout).toContain(
      '✓ Source maps    dist: 1 JavaScript file, 1 with a source map, 1 with a debug ID',
    )
    expect(result.stdout).toContain('• Sentry CLI     not installed')
    expect(result.stdout).toContain('Everything is ready.')
    expect(mock.requests.map((request) => request.path)).toEqual([
      '/api/v1/meta',
      '/api/v1/auth/me',
      '/api/0/organizations/acme/chunk-upload/',
      '/api/v1/organizations/acme/projects',
    ])
  })

  test('--json: the same checks, with status and hints', async () => {
    start({ rejectToken: true })
    const { result, report, byId } = await doctorJson()
    expect(result.code).toBe(1)
    expect(report.ok).toBe(false)
    expect(byId.token).toMatchObject({ status: 'fail', detail: expect.stringContaining('refused') })
    expect(byId.token?.hint).toContain('project:releases')
    expect(byId.organization).toBeUndefined()
  })

  test('each failure has a fix, and makes the exit code 1', async () => {
    start({ organizationStatus: 403 })
    let { result, byId } = await doctorJson()
    expect(result.code).toBe(1)
    expect(byId.organization).toMatchObject({ status: 'fail' })
    expect(byId.organization?.hint).toContain('project:releases scope')
    errilo?.stop()

    start({ organizationStatus: 404 })
    ;({ byId } = await doctorJson())
    expect(byId.organization).toMatchObject({
      status: 'fail',
      detail: 'acme: not found for this token',
    })
    errilo?.stop()

    start({ projects: ['api', 'admin'] })
    ;({ result, byId } = await doctorJson())
    expect(result.code).toBe(1)
    expect(byId.project).toMatchObject({ status: 'fail' })
    expect(byId.project?.hint).toContain('projects of acme: api, admin')
    errilo?.stop()

    start({ notErrilo: true })
    ;({ byId } = await doctorJson())
    expect(byId.errilo).toMatchObject({ status: 'fail' })
    expect(byId.errilo?.hint).toContain('not the one of a Sentry server')
    expect(byId.token).toMatchObject({ status: 'skip' })
  })

  test('every failed check has a hint, unexpected answers and invalid configuration included', async () => {
    const reports: JsonChecks[] = []
    for (const path of [
      '/api/v1/auth/me',
      '/api/0/organizations/acme/chunk-upload/',
      '/api/v1/organizations/acme/projects',
    ]) {
      start({ serverErrors: [path] })
      reports.push((await doctorJson()).report)
      errilo?.stop()
    }
    reports.push((await doctorJson([], { SENTRY_URL: 'not a url' })).report)
    reports.push((await doctorJson(['--send-test'])).report)
    const failed = reports
      .flatMap((report) => report.checks)
      .filter((found) => found.status === 'fail')
    expect(failed.map((found) => found.id).toSorted()).toEqual([
      'config',
      'dsn',
      'errilo',
      'organization',
      'project',
      'token',
    ])
    for (const found of failed) expect(found.hint).toBeTruthy()
  })

  test('a project that cannot be read (no project:read scope) is a warning, not a failure', async () => {
    start({ projects: 403 })
    const { result, byId } = await doctorJson()
    expect(byId.project).toMatchObject({ status: 'warn' })
    expect(result.code).toBe(0)
  })

  test('missing configuration and an Errilo that cannot be reached', async () => {
    const { result, byId } = await doctorJson([], { SENTRY_AUTH_TOKEN: '', SENTRY_PROJECT: '' })
    expect(result.code).toBe(1)
    expect(byId.config).toMatchObject({ status: 'fail' })
    expect(byId.config?.detail).toContain(
      'missing: auth token (SENTRY_AUTH_TOKEN or ERRILO_AUTH_TOKEN), project',
    )
    expect(byId.errilo).toMatchObject({ status: 'fail' })
    expect(byId.errilo?.detail).toContain('cannot reach http://127.0.0.1:9')
    expect(byId.token).toMatchObject({ status: 'skip' })
  })

  test('DSN: valid, invalid, or a Sentry one', async () => {
    const mock = start()
    let { byId } = await doctorJson(['--dsn', dsnOf(mock.url)])
    expect(byId.dsn).toMatchObject({ status: 'ok', detail: `${mock.url}/42 (--dsn)` })
    ;({ byId } = await doctorJson([], { SENTRY_DSN: 'not a dsn' }))
    expect(byId.dsn).toMatchObject({ status: 'fail' })
    const sentry = await doctorJson([], { SENTRY_DSN: 'https://abc@o1.ingest.us.sentry.io/123' })
    expect(sentry.byId.dsn).toMatchObject({ status: 'fail' })
    expect(sentry.byId.dsn?.detail).toContain('is a Sentry DSN')
    expect(sentry.result.code).toBe(1)
    ;({ byId } = await doctorJson())
    expect(byId.dsn).toMatchObject({ status: 'skip' })
  })

  test('--send-test sends one test event to the DSN', async () => {
    const mock = start()
    const { byId } = await doctorJson(['--send-test', '--dsn', dsnOf(mock.url)])
    expect(byId['send-test']).toMatchObject({ status: 'ok' })
    expect(mock.envelopes).toHaveLength(1)
    expect(mock.envelopes[0]?.event).toMatchObject({
      level: 'info',
      message: 'errilo-cli doctor: test event',
    })
    mock.stop()
    const refused = start({ envelopeResponses: [{ status: 403, error: 'project_disabled' }] })
    const again = await doctorJson(['--send-test', '--dsn', dsnOf(refused.url)])
    expect(again.byId['send-test']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('project_disabled'),
    })
    expect(again.result.code).toBe(1)
  })

  test('the project: Python and PHP SDKs, missing plugin, build without source maps or debug IDs', async () => {
    start()
    write('requirements.txt', 'fastapi==0.115.0\nsentry-sdk[fastapi]==2.19.0\n')
    write('composer.json', { require: { 'sentry/sentry-laravel': '^4.10' } })
    write('composer.lock', { packages: [{ name: 'sentry/sentry-laravel', version: '4.10.1' }] })
    let { byId } = await doctorJson()
    expect(byId.sdk).toMatchObject({
      status: 'ok',
      detail: 'sentry-sdk ==2.19.0, sentry/sentry-laravel 4.10.1',
    })
    expect(byId['build-plugin']).toBeUndefined()
    expect(byId.sourcemaps).toMatchObject({ status: 'skip' })

    write('package.json', {
      dependencies: { '@sentry/browser': '10.0.0', '@sentry/cli': '2.58.0' },
    })
    write('build/main.js', 'console.log(1)\n')
    ;({ byId } = await doctorJson())
    expect(byId['build-plugin']).toMatchObject({ status: 'warn' })
    expect(byId['build-plugin']?.hint).toContain('errilo-cli sourcemap inject')
    expect(byId.sourcemaps).toMatchObject({
      status: 'warn',
      detail: 'build: 1 JavaScript file, 0 with a source map, 0 with a debug ID',
    })
    expect(byId['sentry-cli']).toMatchObject({
      status: 'info',
      detail: expect.stringContaining('@sentry/cli 2.58.0'),
    })

    write('build/main.js', 'console.log(1)\n//# sourceMappingURL=main.js.map\n')
    write('build/main.js.map', '{"version":3,"sources":[],"mappings":""}')
    ;({ byId } = await doctorJson())
    expect(byId.sourcemaps?.hint).toContain('errilo-cli sourcemap inject build')

    ;({ byId } = await doctorJson(['--build', 'missing']))
    expect(byId.sourcemaps).toMatchObject({ status: 'fail' })
  })

  test('usage errors', async () => {
    const result = await runCli(['doctor', 'extra'])
    expect(result.code).toBe(2)
    expect((await runCli(['doctor', '--verbose-mode'])).code).toBe(2)
  })
})

describe('forbidden cases', () => {
  test('no event is sent without --send-test, and nothing goes anywhere but the configured Errilo', async () => {
    const mock = start()
    const other = startMockErrilo()
    try {
      await doctor(['--dsn', dsnOf(other.url)])
      await doctor([], { SENTRY_DSN: dsnOf(mock.url) })
      expect(mock.envelopes).toHaveLength(0)
      expect(other.requests).toHaveLength(0)
      expect(
        mock.requests.every(
          (request) => request.path.startsWith('/api/v1/') || request.path.startsWith('/api/0/'),
        ),
      ).toBe(true)
    } finally {
      other.stop()
    }
  })

  test('the access token never appears, even in debug or on errors', async () => {
    start({ rejectToken: true })
    const outputs = [
      await doctor(),
      await doctor(['--json']),
      await runCli(['--log-level', 'debug', 'doctor'], {
        cwd: dir,
        homeDir: dir,
        env: { SENTRY_URL: errilo?.url as string, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
      }),
    ]
    errilo?.stop()
    start({ organizationStatus: 403 })
    outputs.push(await doctor())
    for (const output of outputs) {
      expect(output.stdout + output.stderr).not.toContain(TOKEN)
    }
  })
})
