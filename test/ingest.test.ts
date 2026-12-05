import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseStack } from '../src/ingest/stack.ts'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

const PINO_ERROR = {
  level: 50,
  time: 1764930001000,
  pid: 1,
  hostname: 'web-1',
  reqId: 'r1',
  err: {
    type: 'TypeError',
    message: "Cannot read properties of undefined (reading 'id')",
    stack:
      "TypeError: Cannot read properties of undefined (reading 'id')\n" +
      '    at getUser (/app/src/users.js:12:18)\n' +
      '    at async handler (/app/src/routes.js:40:5)\n' +
      '    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)',
  },
  msg: 'request failed',
}
const PINO_INFO = { level: 30, time: 1764930000000, msg: 'server started', password: 'hunter2' }
const PINO_WARN = { level: 40, time: 1764930000000, msg: 'slow query' }
const PINO_DEBUG = { level: 20, time: 1764930000000, msg: 'cache miss' }
const PINO_FATAL = { level: 60, time: 1764930002000, msg: 'database connection lost' }
const WINSTON_ERROR = {
  level: 'error',
  message: 'payment failed',
  timestamp: '2026-12-05T10:00:00.000Z',
  stack: 'Error: card declined\n    at charge (/app/src/pay.js:7:11)',
  orderId: 42,
}
const WINSTON_INFO = { level: 'info', message: 'payment ok', timestamp: '2026-12-05T10:00:00.000Z' }
const BUNYAN_ERROR = {
  v: 0,
  name: 'api',
  hostname: 'h',
  pid: 2,
  level: 50,
  msg: 'boom',
  time: '2026-12-05T10:00:00.000Z',
  err: { name: 'RangeError', message: 'bad', stack: 'RangeError: bad\n    at f (/a.js:1:1)' },
}

let dir: string
let errilo: ReturnType<typeof startMockErrilo>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-ingest-'))
})
afterEach(() => {
  errilo?.stop()
  rmSync(dir, { recursive: true, force: true })
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

function logFile(...records: (object | string)[]) {
  const file = join(dir, 'app.log')
  writeFileSync(
    file,
    `${records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n')}\n`,
  )
  return file
}

const dsn = () => `${errilo.url.replace('://', `://${KEY}@`)}/42`

const ingest = (args: string[], env: Record<string, string> = {}) =>
  runCli(['ingest', ...args], {
    env: { SENTRY_AUTH_TOKEN: TOKEN, ...env },
    sleep: async () => {},
  })

describe('ingest', () => {
  test('sends the errors of a pino log to the DSN, metadata and extra fields included', async () => {
    start()
    const file = logFile(PINO_INFO, PINO_ERROR, PINO_FATAL)
    const result = await ingest([
      file,
      '--dsn',
      dsn(),
      '--release',
      '1.0.0',
      '--environment',
      'prod',
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      `Read 3 lines, 2 errors, 1 ignored (1 below error level, 0 not a JSON log line), 2 sent to ${errilo.url}/42, 0 refused\n`,
    )
    expect(errilo.envelopes).toHaveLength(2)
    const [first, second] = errilo.envelopes
    expect(first?.projectId).toBe('42')
    expect(first?.auth).toContain(`sentry_key=${KEY}`)
    expect(first?.item).toEqual({ type: 'event' })
    expect(first?.event).toMatchObject({
      timestamp: 1764930001,
      platform: 'node',
      level: 'error',
      logger: 'pino',
      message: 'request failed',
      server_name: 'web-1',
      release: '1.0.0',
      environment: 'prod',
      extra: { reqId: 'r1' },
      exception: {
        values: [
          {
            type: 'TypeError',
            value: "Cannot read properties of undefined (reading 'id')",
            stacktrace: {
              frames: [
                { function: 'Layer.handle', in_app: false, lineno: 95 },
                { function: 'handler', filename: '/app/src/routes.js', in_app: true },
                { function: 'getUser', filename: '/app/src/users.js', lineno: 12, colno: 18 },
              ],
            },
          },
        ],
      },
    })
    expect(first?.header.event_id).toBe(first?.event.event_id)
    expect(second?.event).toMatchObject({ level: 'fatal', message: 'database connection lost' })
  })

  test('winston and bunyan, detected line by line', async () => {
    start()
    const file = logFile(WINSTON_ERROR, BUNYAN_ERROR, WINSTON_INFO)
    await ingest([file, '--dsn', dsn()])
    const [winston, bunyan] = errilo.envelopes.map((envelope) => envelope.event)
    expect(winston).toMatchObject({
      logger: 'winston',
      timestamp: Date.parse('2026-12-05T10:00:00.000Z') / 1000,
      message: 'payment failed',
      extra: { orderId: 42 },
      exception: { values: [{ type: 'Error', value: 'card declined' }] },
    })
    expect(bunyan).toMatchObject({
      logger: 'bunyan',
      exception: { values: [{ type: 'RangeError', value: 'bad' }] },
    })
  })

  test('--format forces the format', async () => {
    start()
    const result = await ingest([logFile(WINSTON_ERROR), '--format', 'pino', '-n'])
    const event = JSON.parse(result.stdout) as Record<string, unknown>
    expect(event.logger).toBe('pino')
    expect(event.extra).toMatchObject({ message: 'payment failed' })
  })

  test('--dry-run prints the events, sends nothing and needs no DSN', async () => {
    start()
    const result = await ingest([logFile(PINO_ERROR, 'not json'), '--dry-run'])
    expect(result.code).toBe(0)
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ level: 'error', message: 'request failed' })
    expect(result.stderr).toBe(
      'Read 2 lines, 1 error, 1 ignored (0 below error level, 1 not a JSON log line), nothing sent (dry run)\n',
    )
    expect(errilo.requests).toHaveLength(0)
    await ingest([logFile(PINO_ERROR), '--dsn', dsn(), '--dry-run'])
    expect(errilo.requests).toHaveLength(0)
  })

  test('the DSN comes from --dsn, then ERRILO_DSN, then SENTRY_DSN', async () => {
    start()
    const file = logFile(PINO_ERROR)
    const other = `${errilo.url.replace('://', '://ffff@')}/7`
    await ingest([file], { ERRILO_DSN: dsn(), SENTRY_DSN: other })
    await ingest([file], { SENTRY_DSN: other })
    expect(errilo.envelopes.map((envelope) => envelope.projectId)).toEqual(['42', '7'])
  })
})

describe('rate limits and quota', () => {
  test('waits when Errilo asks to slow down, then sends', async () => {
    start({ envelopeResponses: [{ status: 429, error: 'rate_limited', retryAfter: 2 }] })
    const waits: number[] = []
    const result = await runCli(['ingest', logFile(PINO_ERROR), '--dsn', dsn()], {
      env: {},
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(result.code).toBe(0)
    expect(waits).toEqual([2000])
    expect(result.stderr).toContain('Errilo asks to slow down (rate_limited): waiting 2 s')
    expect(result.stdout).toContain('1 sent')
  })

  test('stops when the quota is exceeded: the rest is counted as refused, shown, exit 1', async () => {
    start({
      envelopeResponses: [
        {
          status: 429,
          error: 'quota_exceeded',
          retryAfter: 60,
          rateLimits: '60:error:organization:usage_exceeded',
        },
      ],
    })
    const result = await ingest([logFile(PINO_ERROR, PINO_FATAL, PINO_ERROR), '--dsn', dsn()])
    expect(result.code).toBe(1)
    expect(errilo.envelopes).toHaveLength(1)
    expect(result.stdout).toContain('0 sent')
    expect(result.stdout).toContain('3 refused')
    expect(result.stderr).toContain('the quota of the organization is exceeded')
    expect(result.stderr).toContain('1 refused by Errilo: quota_exceeded')
  })

  test('a 429 without Retry-After waits 60 s', async () => {
    start({ envelopeResponses: [{ status: 429, error: 'rate_limited' }] })
    const waits: number[] = []
    await runCli(['ingest', logFile(PINO_ERROR), '--dsn', dsn()], {
      env: {},
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(waits).toEqual([60_000])
  })

  test('a refused event is counted and named', async () => {
    start({ envelopeResponses: [{ status: 400, error: 'invalid_envelope' }] })
    const result = await ingest([logFile(PINO_ERROR, PINO_FATAL), '--dsn', dsn()])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('1 sent')
    expect(result.stdout).toContain('1 refused')
    expect(result.stderr).toContain('1 refused by Errilo: invalid_envelope')
  })
})

describe('forbidden cases', () => {
  test('info, debug and warn lines are never sent, nor odd levels', async () => {
    start()
    const odd = [
      { level: 'constructor', msg: 'x' },
      { level: '__proto__', msg: 'x' },
      { level: '50', msg: 'x' },
      { msg: 'no level' },
    ]
    await ingest([logFile(PINO_INFO, PINO_DEBUG, PINO_WARN, WINSTON_INFO, ...odd), '--dsn', dsn()])
    expect(errilo.requests).toHaveLength(0)
  })

  test('nothing is sent without an explicit DSN', async () => {
    start()
    const result = await ingest([logFile(PINO_ERROR)], { SENTRY_URL: errilo.url })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('no DSN')
    expect(errilo.requests).toHaveLength(0)
  })

  test('the access token never appears and is never sent', async () => {
    start()
    const result = await ingest([logFile(PINO_ERROR), '--dsn', dsn(), '--log-level', 'trace'])
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(TOKEN)
    expect(JSON.stringify(errilo.envelopes)).not.toContain(TOKEN)
    expect(errilo.requests.every((request) => request.authorization === null)).toBe(true)
  })
})

describe('usage', () => {
  test.each([
    [[], 'ingest needs at least one log file'],
    [['app.log', '--format', 'log4j'], "invalid --format 'log4j'"],
    [['app.log', '--dsn', 'https://ingest.example.com/42'], 'invalid DSN (--dsn)'],
  ])('%p', async (args, message) => {
    start()
    const file = logFile(PINO_ERROR)
    const result = await ingest(args.map((arg) => (arg === 'app.log' ? file : arg)))
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test('a missing file is an error', async () => {
    const result = await ingest([join(dir, 'missing.log'), '-n'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('does not exist')
  })
})

describe('parseStack', () => {
  test('V8 frames: named, anonymous, async, Windows paths', () => {
    const parsed = parseStack(
      'TypeError: boom\n' +
        '    at Object.<anonymous> (C:\\app\\src\\a.js:3:9)\n' +
        '    at async run (/app/b.js:10:2)\n' +
        '    at /app/c.js:1:1\n' +
        '    at node:internal/main:5:3',
    )
    expect(parsed?.type).toBe('TypeError')
    expect(parsed?.value).toBe('boom')
    expect(parsed?.frames).toEqual([
      {
        filename: 'node:internal/main',
        abs_path: 'node:internal/main',
        in_app: false,
        lineno: 5,
        colno: 3,
      },
      { filename: '/app/c.js', abs_path: '/app/c.js', in_app: true, lineno: 1, colno: 1 },
      {
        filename: '/app/b.js',
        abs_path: '/app/b.js',
        in_app: true,
        function: 'run',
        lineno: 10,
        colno: 2,
      },
      {
        filename: 'C:\\app\\src\\a.js',
        abs_path: 'C:\\app\\src\\a.js',
        in_app: true,
        function: 'Object.<anonymous>',
        lineno: 3,
        colno: 9,
      },
    ])
  })

  test('a message without frames keeps its type and message', () => {
    expect(parseStack('Error: no frames')).toEqual({
      type: 'Error',
      value: 'no frames',
      frames: [],
    })
  })
})
