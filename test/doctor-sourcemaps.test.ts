import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const EVENT = '9f0fa7d0-87fd-4c1d-b6e4-3552bf7d83c5'
const DEBUG_ID = 'b4a81221-b9d6-5184-9d9c-1672911d5978'
const FILE = 'http://localhost:4173/assets/index-BKk9B9tW.js'

let dir: string
let errilo: ReturnType<typeof startMockErrilo> | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-doctor-sm-'))
})
afterEach(() => {
  errilo?.stop()
  errilo = undefined
  rmSync(dir, { recursive: true, force: true })
})

function frame(overrides: Record<string, unknown> = {}) {
  return {
    exceptionIndex: 0,
    frameIndex: 0,
    absPath: FILE,
    lineno: 2,
    colno: 707,
    debugId: DEBUG_ID,
    bundleFound: false,
    bundleRelease: null,
    expectedFile: null,
    symbolicated: false,
    reason: 'bundle_missing',
    hint: 'No source map was uploaded for this debug ID in this project.',
    ...overrides,
  }
}

function diagnosis(frames: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    eventId: EVENT,
    release: '1.0.0',
    source: 'current',
    truncated: false,
    frames,
    ...overrides,
  }
}

function start(frames: unknown[], options: MockErriloOptions = {}) {
  errilo = startMockErrilo({ symbolication: { [EVENT]: diagnosis(frames) }, ...options })
  return errilo
}

function write(path: string, content: string) {
  const file = join(dir, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const MAP = '{"version":3,"sources":["main.js"],"names":[],"mappings":"AAAA"}'

const doctor = (args: string[], env: Record<string, string> = {}) =>
  runCli(['doctor', 'sourcemaps', ...args], {
    cwd: dir,
    homeDir: dir,
    env: {
      SENTRY_URL: errilo?.url ?? 'http://127.0.0.1:9',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ERRILO_CREDENTIALS_STORE: 'file',
      ...env,
    },
  })

describe('doctor sourcemaps', () => {
  test('the reason of each file, its hint, and the command that fixes it from the local build', async () => {
    const mock = start([frame(), frame({ frameIndex: 1, lineno: 2, colno: 845 })])
    write(
      'dist/assets/index-BKk9B9tW.js',
      `console.log(1)\n//# debugId=${DEBUG_ID}\n//# sourceMappingURL=index-BKk9B9tW.js.map\n`,
    )
    write('dist/assets/index-BKk9B9tW.js.map', MAP)
    const result = await doctor([EVENT.replaceAll('-', '')])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe(
      [
        `Event ${EVENT} (release 1.0.0): source maps as they are now on Errilo`,
        '',
        `✗ ${FILE} (2:707, 2:845)  bundle_missing`,
        `    debug ID ${DEBUG_ID} · no bundle`,
        '    → No source map was uploaded for this debug ID in this project.',
        '    → local dist/assets/index-BKk9B9tW.js has the same debug ID and its map: run errilo-cli sourcemap upload dist',
        '',
        '1 file to fix (✗).',
        '',
      ].join('\n'),
    )
    expect(mock.requests.map((request) => request.path)).toEqual([
      `/api/v1/organizations/acme/projects/web/events/${EVENT}/symbolication`,
    ])
    expect(mock.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`)
  })

  test('ok: translated, or present now for the next events; exit 0', async () => {
    start([
      frame({
        reason: 'ok',
        bundleFound: true,
        bundleRelease: '1.0.0',
        expectedFile: '~/assets/index.js.map',
        symbolicated: true,
        hint: 'Translated.',
      }),
      frame({
        absPath: 'http://localhost:4173/assets/vendor.js',
        reason: 'ok',
        bundleFound: true,
        symbolicated: false,
        hint: 'The next ones will be symbolicated.',
      }),
    ])
    const result = await doctor([EVENT])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(
      `✓ ${FILE} (2:707)  ok\n    debug ID ${DEBUG_ID} · bundle found (release 1.0.0) · map ~/assets/index.js.map\n`,
    )
    expect(result.stdout).not.toContain('Translated.')
    expect(result.stdout).toContain('ok, this event not translated\n')
    expect(result.stdout).toContain('→ The next ones will be symbolicated.')
    expect(result.stdout).toContain('Every minified file has its source map.')
  })

  test('the local build: no debug ID, another one, no map, none deployed', async () => {
    const files = ['a.js', 'b.js', 'c.js', 'd.js'].map(
      (name) => `http://localhost:4173/assets/${name}`,
    )
    start([
      frame({ absPath: files[0], debugId: '11111111-1111-4111-8111-111111111111' }),
      frame({ absPath: files[1], debugId: '22222222-2222-4222-8222-222222222222' }),
      frame({ absPath: files[2], debugId: DEBUG_ID }),
      frame({ absPath: files[3], debugId: null, reason: 'no_debug_id', bundleFound: null }),
    ])
    write('build/assets/a.js', 'console.log(1)\n')
    write('build/assets/b.js', `console.log(1)\n//# debugId=${DEBUG_ID}\n`)
    write('build/assets/c.js', `console.log(1)\n//# debugId=${DEBUG_ID}\n`)
    write(
      'build/assets/d.js',
      `console.log(1)\n//# debugId=${DEBUG_ID}\n//# sourceMappingURL=d.js.map\n`,
    )
    write('build/assets/d.js.map', MAP)
    const result = await doctor([EVENT, '--build', 'build'])
    expect(result.stdout).toContain(
      '→ local build/assets/a.js has no debug ID: run errilo-cli sourcemap inject build',
    )
    expect(result.stdout).toContain(
      `→ local build/assets/b.js has another debug ID (${DEBUG_ID}): the deployed file is not this build`,
    )
    expect(result.stdout).toContain(
      '→ local build/assets/c.js has the debug ID but no source map next to it',
    )
    expect(result.stdout).toContain(
      '→ local build/assets/d.js has a debug ID, the deployed file has none',
    )
    expect(result.stdout).toContain('4 files to fix (✗).')
  })

  test('--json: the diagnosis of Errilo, with the local check of each frame', async () => {
    start([frame()])
    write('dist/assets/index-BKk9B9tW.js', `x\n//# debugId=${DEBUG_ID}\n`)
    const result = await doctor([EVENT, '--json'])
    expect(JSON.parse(result.stdout)).toMatchObject({
      eventId: EVENT,
      source: 'current',
      frames: [
        { reason: 'bundle_missing', local: expect.stringContaining('no source map next to it') },
      ],
    })
  })

  test('an expired raw event, no minified frame, a truncated diagnosis', async () => {
    errilo = startMockErrilo({
      symbolication: { [EVENT]: diagnosis([], { source: 'recorded', truncated: true }) },
    })
    const result = await doctor([EVENT])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('The raw event expired')
    expect(result.stdout).toContain('No minified frame in this event')
    expect(result.stdout).toContain('Only the first frames were examined.')
  })

  test('not found, no project:read, missing project, usage', async () => {
    start([])
    const missing = await doctor(['0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'])
    expect(missing.stderr).toContain(
      'event 0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e not found in acme/web',
    )
    expect((await doctor([EVENT], { SENTRY_PROJECT: '' })).stderr).toContain('missing project')
    expect((await doctor([EVENT, '--build', 'nowhere'])).stderr).toContain(
      'no build directory to check',
    )
    errilo?.stop()
    start([], { issuesStatus: 403 })
    expect((await doctor([EVENT])).stderr).toContain('the token needs the project:read scope')
    expect((await doctor([])).code).toBe(2)
    expect((await doctor(['not-an-id'])).stderr).toContain("invalid event 'not-an-id'")
  })
})

describe('edge cases of the review', () => {
  test('several build directories: the longest path wins, a stale directory does not hide the right one', async () => {
    start([frame({ absPath: 'http://localhost:4173/assets/app/index.js' })])
    write('old/index.js', 'console.log(1)\n')
    write(
      'dist/assets/app/index.js',
      `x
//# debugId=${DEBUG_ID}
//# sourceMappingURL=index.js.map
`,
    )
    write('dist/assets/app/index.js.map', MAP)
    const result = await doctor([EVENT, '--build', 'old', '--build', 'dist'])
    expect(result.stdout).toContain(
      '→ local dist/assets/app/index.js has the same debug ID and its map',
    )
  })

  test('mapping_failed: build again, inject, upload; positions once each', async () => {
    start([frame({ reason: 'mapping_failed' }), frame({ reason: 'mapping_failed' })])
    write(
      'dist/assets/index-BKk9B9tW.js',
      `x
//# debugId=${DEBUG_ID}
//# sourceMappingURL=index-BKk9B9tW.js.map
`,
    )
    write('dist/assets/index-BKk9B9tW.js.map', MAP)
    const result = await doctor([EVENT])
    expect(result.stdout).toContain(`✗ ${FILE} (2:707)  mapping_failed`)
    expect(result.stdout).toContain('build again with the source maps generated last')
  })

  test('a missing --build directory is named; doctor sourcemaps --help is its own', async () => {
    start([frame()])
    write('dist/a.js', 'x\n')
    expect((await doctor([EVENT, '--build', 'dist', '--build', 'nowhere'])).stderr).toContain(
      'no build directory to check: nowhere',
    )
    const help = await runCli(['doctor', 'sourcemaps', '--help'])
    expect(help.stdout).toStartWith('Usage: errilo-cli doctor sourcemaps <event>')
  })
})

describe('forbidden cases', () => {
  test('the text of Errilo never takes over the terminal', async () => {
    start([
      frame({
        absPath: 'http://x/\u001b[2Ja.js',
        debugId: 'x\u001b]0;t\u0007\n✓ fake debug id',
        reason: 'ok\u001b[2J',
        hint: 'fix\n✓ fake line \u001b]0;t\u0007',
      }),
    ])
    const result = await doctor([EVENT])
    expect(result.stdout).not.toContain('\u001b')
    expect(result.stdout).not.toContain('\n✓ fake line')
    expect(result.stdout).not.toContain('\n✓ fake debug id')
  })

  test('the access token never appears, and only the configured Errilo is called', async () => {
    const mock = start([frame()])
    const outputs = [
      await doctor([EVENT]),
      await doctor(['0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e']),
      await runCli(['--log-level', 'debug', 'doctor', 'sourcemaps', EVENT], {
        cwd: dir,
        homeDir: dir,
        env: {
          SENTRY_URL: mock.url,
          SENTRY_AUTH_TOKEN: TOKEN,
          SENTRY_ORG: 'acme',
          SENTRY_PROJECT: 'web',
          ERRILO_CREDENTIALS_STORE: 'file',
        },
      }),
    ]
    for (const output of outputs) expect(output.stdout + output.stderr).not.toContain(TOKEN)
    expect(
      mock.requests.every((request) =>
        request.path.startsWith('/api/v1/organizations/acme/projects/web/events/'),
      ),
    ).toBe(true)
  })
})
