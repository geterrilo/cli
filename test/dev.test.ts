import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { decode } from '@jridgewell/sourcemap-codec'
import { createEnvelope, serializeEnvelope } from '@sentry/core'
import { type DevServer, startDevServer } from '../src/dev/server.ts'
import { runCli } from './helpers.ts'
import { startMockErrilo } from './mock-errilo.ts'

const FIXTURES = join(import.meta.dir, 'fixtures')
const BUNDLE = 'index-BKk9B9tW.js'

let dir: string
let server: DevServer | undefined
let output: { stdout: string; stderr: string }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-dev-'))
  output = { stdout: '', stderr: '' }
})
afterEach(() => {
  server?.stop()
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

function start(buildDirectories: string[] = []) {
  server = startDevServer(
    { port: 0, host: '127.0.0.1', buildDirectories },
    {
      stdout: (text) => {
        output.stdout += text
      },
      stderr: (text) => {
        output.stderr += text
      },
    },
  )
  return server
}

const envelopeUrl = (target: DevServer) => `${target.url}/api/1/envelope/`

function envelopeOf(event: Record<string, unknown>): string | Uint8Array {
  return serializeEnvelope(
    createEnvelope({ event_id: event.event_id as string, sent_at: new Date().toISOString() }, [
      // An attachment with newlines first: its `length` must be followed.
      [{ type: 'attachment', length: 11, filename: 'a.txt' }, 'line1\nline2'],
      [{ type: 'event' }, event],
    ] as never),
  )
}

/**
 * Line and column (1-based) in the Vite bundle of the first segment mapped to `line` (1-based)
 * of the source, named `name` when given.
 */
function generatedPosition(line: number, name?: string) {
  const map = JSON.parse(readFileSync(join(FIXTURES, 'vite', 'assets', `${BUNDLE}.map`), 'utf8'))
  const mappings = decode(map.mappings)
  for (const [index, segments] of mappings.entries()) {
    for (const segment of segments) {
      if (segment.length < 4 || segment[2] !== line - 1) continue
      if (name && (segment.length < 5 || map.names[segment[4] as number] !== name)) continue
      return { lineno: index + 1, colno: segment[0] + 1 }
    }
  }
  throw new Error(`no segment for line ${line}`)
}

const EVENT = {
  event_id: 'a'.repeat(32),
  timestamp: 1796464800,
  level: 'error',
  platform: 'node',
  release: '1.0.0',
  environment: 'development',
  request: { method: 'GET', url: 'http://localhost:3000/users/42' },
  exception: {
    values: [
      { type: 'ConnectionError', value: 'socket closed' },
      {
        type: 'TypeError',
        value: "Cannot read properties of undefined (reading 'id')",
        stacktrace: {
          frames: [
            {
              function: 'Layer.handle',
              filename: 'node_modules/express/lib/router/layer.js',
              lineno: 95,
              colno: 5,
              in_app: false,
            },
            { function: 'handler', filename: 'src/routes.ts', lineno: 40, colno: 5, in_app: true },
            { function: 'getUser', filename: 'src/users.ts', lineno: 12, colno: 18, in_app: true },
          ],
        },
      },
    ],
  },
  breadcrumbs: [
    {
      timestamp: 1796464799,
      category: 'http',
      data: { method: 'GET', url: '/api/users', status_code: 500 },
    },
    { timestamp: 1796464799.5, category: 'console', message: 'loading user 42' },
  ],
}

describe('dev', () => {
  test('an envelope of the SDK is shown: error, request, frames of the app, causes, breadcrumbs', async () => {
    const target = start()
    const response = await fetch(envelopeUrl(target), { method: 'POST', body: envelopeOf(EVENT) })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: 'a'.repeat(32) })
    const shown = output.stdout
    expect(shown).toContain('· error · node · release 1.0.0 · development')
    expect(shown).toContain("✗ TypeError: Cannot read properties of undefined (reading 'id')")
    expect(shown).toContain('  GET http://localhost:3000/users/42')
    // Newest call first, the dependency folded.
    expect(shown).toContain(
      '    at getUser (src/users.ts:12:18)\n    at handler (src/routes.ts:40:5)\n    … 1 more frame (dependencies)',
    )
    expect(shown).toContain('  from ConnectionError: socket closed')
    expect(shown).toContain('Breadcrumbs (last 2 of 2):')
    expect(shown).toMatch(/http {9}GET \/api\/users \[500\]/)
    expect(shown).toContain('loading user 42')
  })

  test('gzip bodies (Python SDK) and the store endpoint; transactions are not shown', async () => {
    const target = start()
    const gzip = await fetch(envelopeUrl(target), {
      method: 'POST',
      headers: { 'content-encoding': 'gzip' },
      body: gzipSync(
        envelopeOf({
          ...EVENT,
          platform: 'python',
          exception: undefined,
          message: 'hello from python',
        }),
      ),
    })
    expect(gzip.status).toBe(200)
    expect(output.stdout).toContain('✗ hello from python')
    await fetch(`${target.url}/api/1/store/`, {
      method: 'POST',
      body: JSON.stringify({ event_id: 'b'.repeat(32), logentry: { formatted: 'stored message' } }),
    })
    expect(output.stdout).toContain('✗ stored message')
    const transaction = serializeEnvelope(
      createEnvelope({}, [[{ type: 'transaction' }, { type: 'transaction' }]] as never),
    )
    await fetch(envelopeUrl(target), { method: 'POST', body: transaction })
    expect(output.stdout.match(/✗/g)).toHaveLength(2)
  })

  test('frames of a build are mapped back to the source, by path or by debug ID', async () => {
    cpSync(join(FIXTURES, 'vite'), join(dir, 'dist'), { recursive: true })
    const target = start([join(dir, 'dist')])
    const url = `http://localhost:4173/assets/${BUNDLE}`
    // total() calls parsePrice() (line 9 of the source), which throws (line 3).
    const caller = {
      function: 't',
      abs_path: url,
      ...generatedPosition(9, 'parsePrice'),
      in_app: true,
    }
    const frame = { function: 'n', abs_path: url, ...generatedPosition(3), in_app: true }
    await fetch(envelopeUrl(target), {
      method: 'POST',
      body: envelopeOf({
        ...EVENT,
        exception: {
          values: [{ type: 'TypeError', value: 'x', stacktrace: { frames: [caller, frame] } }],
        },
      }),
    })
    expect(output.stdout).toMatch(
      / {4}at parsePrice \(src\/main\.js:3:\d+\)\n {4}at t \(src\/main\.js:9:\d+\)/,
    )

    // A file served under another name: found by the debug ID that the SDK reports.
    const map = JSON.parse(readFileSync(join(dir, 'dist', 'assets', `${BUNDLE}.map`), 'utf8'))
    writeFileSync(
      join(dir, 'dist', 'assets', `${BUNDLE}.map`),
      JSON.stringify({ ...map, debug_id: 'C0FFEE00-0000-4000-8000-000000000001' }),
    )
    const renamed = { ...caller, abs_path: 'https://cdn.example.com/app.js' }
    output.stdout = ''
    await fetch(envelopeUrl(target), {
      method: 'POST',
      body: envelopeOf({
        ...EVENT,
        exception: {
          values: [
            {
              type: 'TypeError',
              value: 'x',
              stacktrace: { frames: [renamed, { ...frame, abs_path: renamed.abs_path }] },
            },
          ],
        },
        debug_meta: {
          images: [
            {
              type: 'sourcemap',
              code_file: renamed.abs_path,
              debug_id: 'c0ffee00-0000-4000-8000-000000000001',
            },
          ],
        },
      }),
    })
    expect(output.stdout).toMatch(/ {4}at parsePrice \(src\/main\.js:3:\d+\)/)
  })

  test('control characters of an event never reach the terminal', async () => {
    const target = start()
    await fetch(envelopeUrl(target), {
      method: 'POST',
      body: envelopeOf({
        ...EVENT,
        exception: undefined,
        message: 'evil \u001b]0;pwned\u0007 \u001b[2Jtext',
      }),
    })
    expect(output.stdout).not.toContain('\u001b')
    expect(output.stdout).not.toContain('\u0007')
    expect(output.stdout).toContain('evil ?]0;pwned? ?[2Jtext')
    output.stdout = ''
    await fetch(envelopeUrl(target), {
      method: 'POST',
      body: envelopeOf({
        ...EVENT,
        exception: undefined,
        message: 'one\n── 10:00:00 · fake\n✗ forged',
      }),
    })
    // A newline in an event cannot fake the lines of another one.
    expect(output.stdout).toContain('✗ one ⏎ ── 10:00:00 · fake ⏎ ✗ forged')
  })

  test('an unreadable event is skipped, a truncated envelope refused, the server keeps running', async () => {
    const target = start()
    const skipped = await fetch(envelopeUrl(target), {
      method: 'POST',
      body: `{}\n{"type":"event"}\nnot json\n{"type":"event"}\n${JSON.stringify({ message: 'kept' })}`,
    })
    expect(skipped.status).toBe(200)
    expect(output.stderr).toContain('unreadable event')
    expect(output.stdout).toContain('✗ kept')
    const truncated = await fetch(envelopeUrl(target), {
      method: 'POST',
      body: '{}\n{"type":"event","length":500}\n{}',
    })
    expect(truncated.status).toBe(400)
    expect(output.stderr).toContain('unreadable envelope (truncated envelope item)')
    expect(
      (await fetch(envelopeUrl(target), { method: 'POST', body: envelopeOf(EVENT) })).status,
    ).toBe(200)
    expect((await fetch(`${target.url}/other`, { method: 'POST' })).status).toBe(404)
  })

  test('usage errors and a port already taken', async () => {
    expect((await runCli(['dev', 'extra'])).code).toBe(2)
    expect((await runCli(['dev', '--port', 'abc'])).stderr).toContain("invalid --port 'abc'")
    expect((await runCli(['dev', '--port', '70000'])).code).toBe(2)
    const taken = start()
    const port = new URL(taken.url).port
    const result = await runCli(['dev', '--port', port], { cwd: dir })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('choose another port with --port')
  })
})

describe('the command, as run by a developer', () => {
  test('listens on 127.0.0.1 only, prints the DSN, shows the errors and sends nothing to Errilo', async () => {
    const errilo = startMockErrilo()
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), 'dev', '--port', '0'],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? '',
          SENTRY_URL: errilo.url,
          SENTRY_DSN: `${errilo.url.replace('://', '://key@')}/42`,
          SENTRY_AUTH_TOKEN: 'errilo_0123456789abcdef0123456789abcdef_secret',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    try {
      const reader = child.stderr.getReader()
      let banner = ''
      while (!banner.includes('Stop with Ctrl+C')) {
        const { value, done } = await reader.read()
        if (done) break
        banner += new TextDecoder().decode(value)
      }
      const dsn = /SENTRY_DSN=(\S+)/.exec(banner)?.[1] as string
      expect(dsn).toMatch(/^http:\/\/errilolocal@127\.0\.0\.1:\d+\/1$/)
      const url = new URL(dsn)
      const response = await fetch(`http://${url.host}/api/1/envelope/`, {
        method: 'POST',
        body: envelopeOf(EVENT),
      })
      expect(response.status).toBe(200)
      // Through any other address of this machine, nobody answers.
      const others = Object.values(networkInterfaces())
        .flat()
        .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal)
        .map((entry) => entry?.address as string)
      const reached = await Promise.all(
        others.map((address) =>
          fetch(`http://${address}:${url.port}/api/1/envelope/`, {
            method: 'POST',
            body: envelopeOf(EVENT),
            signal: AbortSignal.timeout(2000),
          }).then(
            () => address,
            () => undefined,
          ),
        ),
      )
      expect(reached.filter(Boolean)).toEqual([])
      const stdoutReader = child.stdout.getReader()
      let shown = ''
      while (!shown.includes('Breadcrumbs')) {
        const { value, done } = await stdoutReader.read()
        if (done) break
        shown += new TextDecoder().decode(value)
      }
      expect(shown).toContain('✗ TypeError')
      expect(errilo.requests).toHaveLength(0)
    } finally {
      child.kill()
      await child.exited
      errilo.stop()
    }
  }, 15_000)
})
