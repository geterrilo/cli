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
      `Read 3 lines, 2 errors, 1 ignored (1 below error level, 0 not a log line), 2 sent to ${errilo.url}/42, 0 refused\n`,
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
      'Read 2 lines, 1 error, 1 ignored (0 below error level, 1 not a log line), nothing sent (dry run)\n',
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

const FIXTURES = join(import.meta.dir, 'fixtures')

type SentEvent = {
  platform: string
  level: string
  message?: string
  exception: {
    values: {
      type: string
      value: string
      stacktrace?: {
        frames: { filename: string; function?: string; lineno?: number; in_app: boolean }[]
      }
    }[]
  }
}

const sentEvents = () => errilo.envelopes.map((envelope) => envelope.event as SentEvent)
const frameNames = (event: SentEvent, index = -1) =>
  event.exception.values
    .at(index)
    ?.stacktrace?.frames.map((frame) => `${frame.function} ${frame.filename}:${frame.lineno}`)

describe('Python and PHP text traces', () => {
  test('FastAPI: one event per traceback, chained exceptions, frames and files', async () => {
    start()
    const result = await ingest([
      join(FIXTURES, 'fastapi.log'),
      '--dsn',
      dsn(),
      '--release',
      '2.0.0',
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('3 errors')
    expect(result.stdout).toContain('3 sent')
    const [first, chained, third] = sentEvents()
    expect(first).toMatchObject({ platform: 'python', level: 'error', release: '2.0.0' })
    expect(first?.exception.values).toHaveLength(1)
    expect(first?.exception.values[0]).toMatchObject({ type: 'KeyError', value: '42' })
    expect(frameNames(first as SentEvent)).toEqual([
      'run_asgi /usr/local/lib/python3.12/site-packages/uvicorn/protocols/http/httptools_impl.py:409',
      'app /usr/local/lib/python3.12/site-packages/fastapi/routing.py:301',
      'read_user /app/main.py:18',
      'find /app/users.py:9',
    ])
    const frames = first?.exception.values[0]?.stacktrace?.frames ?? []
    expect(frames.map((frame) => frame.in_app)).toEqual([false, false, true, true])
    expect(frames.at(-1)).toMatchObject({ context_line: 'return USERS[user_id]' })
    // Oldest exception first, the one that ended the request last.
    expect(chained?.exception.values.map((value) => value.type)).toEqual([
      'json.decoder.JSONDecodeError',
      'ValueError',
    ])
    // The standard library is not the app either.
    expect(chained?.exception.values[0]?.stacktrace?.frames.map((frame) => frame.in_app)).toEqual([
      true,
      false,
    ])
    expect(frameNames(chained as SentEvent)).toEqual([
      'app /usr/local/lib/python3.12/site-packages/fastapi/routing.py:301',
      'read_order /app/main.py:25',
      'load /app/orders.py:14',
    ])
    // Same frames as the first traceback: Errilo groups them into one issue.
    expect(frameNames(third as SentEvent)).toEqual(frameNames(first as SentEvent))
  })

  test('Laravel: the [stacktrace] of the context becomes the frames, each with its function', async () => {
    start()
    const result = await ingest([join(FIXTURES, 'laravel.log'), '--dsn', dsn()])
    expect(result.code).toBe(0)
    // Only the INFO and WARNING lines are left: the closing lines of a record belong to its trace.
    expect(result.stdout).toContain('4 errors, 2 ignored (0 below error level, 2 not a log line)')
    const [division, error, again, fatal] = sentEvents()
    expect(division).toMatchObject({ platform: 'php', level: 'error', logger: 'monolog' })
    // The log message repeats the exception: it is not kept twice.
    expect(division?.message).toBeUndefined()
    expect(division?.exception.values[0]).toMatchObject({
      type: 'DivisionByZeroError',
      value: 'Division by zero',
    })
    expect(frameNames(division as SentEvent)).toEqual([
      'undefined /var/www/html/public/index.php:51',
      'Illuminate\\Foundation\\Http\\Kernel->handle /var/www/html/vendor/laravel/framework/src/Illuminate/Routing/ControllerDispatcher.php:43',
      'Illuminate\\Routing\\Controller->callAction /var/www/html/vendor/laravel/framework/src/Illuminate/Routing/Controller.php:54',
      'App\\Http\\Controllers\\InvoiceController->show /var/www/html/app/Http/Controllers/InvoiceController.php:22',
      'App\\Services\\Invoice->average /var/www/html/app/Services/Invoice.php:31',
    ])
    expect(division?.exception.values[0]?.stacktrace?.frames.map((frame) => frame.in_app)).toEqual([
      true,
      false,
      false,
      true,
      true,
    ])
    expect(error?.exception.values[0]).toMatchObject({ type: 'Error' })
    expect(error?.message).toBeUndefined()
    expect(frameNames(again as SentEvent)?.at(-1)).toBe(frameNames(division as SentEvent)?.at(-1))
    expect(fatal).toMatchObject({ level: 'fatal', logger: 'php' })
    expect(fatal?.exception.values[0]).toMatchObject({
      type: 'RuntimeException',
      value: 'Queue connection refused',
    })
    expect(frameNames(fatal as SentEvent)).toEqual([
      'undefined /var/www/html/artisan:35',
      'App\\Jobs\\SendMail->handle /var/www/html/app/Jobs/SendMail.php:20',
    ])
  })

  test('Symfony: a one-line Monolog record with its exception, below error level ignored', async () => {
    start()
    const result = await ingest([
      logFile(
        '[2026-12-05T10:00:00.123456+00:00] request.CRITICAL: Uncaught PHP Exception RuntimeException: "Stock is empty" at /srv/app/src/Controller/CartController.php line 40 {"exception":"[object] (RuntimeException(code: 0): Stock is empty at /srv/app/src/Controller/CartController.php:40)"} []',
        '[2026-12-05T10:00:01.000000+00:00] app.WARNING: Cart abandoned {"exception":"[object] (LogicException(code: 0): x at /srv/app/src/Cart.php:3)"} []',
      ),
      '--dsn',
      dsn(),
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Read 2 lines, 1 error, 1 ignored')
    const [event] = sentEvents()
    expect(event).toMatchObject({ platform: 'php', level: 'fatal', timestamp: 1796464800.123 })
    expect(event?.message).toContain('Uncaught PHP Exception RuntimeException')
    expect(frameNames(event as SentEvent)).toEqual([
      'undefined /srv/app/src/Controller/CartController.php:40',
    ])
  })

  test('a traceback at the end of the file, JSON lines and traces in one file, --dry-run', async () => {
    start()
    const result = await ingest([
      logFile(
        PINO_ERROR,
        'Traceback (most recent call last):',
        '  File "/app/job.py", line 3, in <module>',
        'RuntimeError',
      ),
      '--dry-run',
    ])
    expect(result.code).toBe(0)
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as SentEvent)
    expect(events.map((event) => event.platform)).toEqual(['node', 'python'])
    expect(events[1]?.exception.values[0]).toMatchObject({ type: 'RuntimeError', value: '' })
    expect(result.stderr).toContain('Read 4 lines, 2 errors, 0 ignored')
    expect(errilo.requests).toHaveLength(0)
  })

  test('Laravel: [previous exception] blocks become chained exceptions, oldest first', async () => {
    start()
    const result = await ingest([
      logFile(
        '[2026-12-05 10:00:07] production.ERROR: Connection refused {"exception":"[object] (Illuminate\\\\Database\\\\QueryException(code: 2002): Connection refused (Connection: mysql) at /var/www/html/vendor/laravel/framework/src/Illuminate/Database/Connection.php:825)',
        '[stacktrace]',
        "#0 /var/www/html/app/Repositories/Users.php(14): Illuminate\\\\Database\\\\Connection->select('select')",
        '#1 {main}',
        '',
        '[previous exception] [object] (PDOException(code: 2002): SQLSTATE[HY000] [2002] Connection refused at /var/www/html/vendor/laravel/framework/src/Illuminate/Database/Connectors/Connector.php:65)',
        '[stacktrace]',
        "#0 /var/www/html/vendor/laravel/framework/src/Illuminate/Database/Connectors/Connector.php(65): PDO->__construct('mysql:host=db')",
        '#1 {main}',
        '"} ',
      ),
      '--dry-run',
    ])
    const [event] = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as SentEvent)
    expect(event?.exception.values.map((value) => value.type)).toEqual([
      'PDOException',
      'Illuminate\\Database\\QueryException',
    ])
    expect(frameNames(event as SentEvent)).toEqual([
      'undefined /var/www/html/app/Repositories/Users.php:14',
      'Illuminate\\Database\\Connection->select /var/www/html/vendor/laravel/framework/src/Illuminate/Database/Connection.php:825',
    ])
    expect(frameNames(event as SentEvent, 0)?.at(-1)).toBe(
      'PDO->__construct /var/www/html/vendor/laravel/framework/src/Illuminate/Database/Connectors/Connector.php:65',
    )
    // Laravel writes the date in the zone of the app: read as UTC, not in the zone of this machine.
    expect(event).toMatchObject({ timestamp: 1796464807 })
    expect(result.stderr).toContain('Read 9 lines, 1 error, 0 ignored')
  })

  test('a truncated traceback ends at the next log line, which keeps its own meaning', async () => {
    start()
    const result = await ingest([
      logFile(
        'INFO started',
        '',
        'Traceback (most recent call last):',
        '  File "/app/job.py", line 3, in run',
        '2026-12-05 10:00:00 INFO next job',
        PINO_ERROR,
      ),
      '--dry-run',
    ])
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as SentEvent)
    expect(events.map((event) => event.platform)).toEqual(['python', 'node'])
    expect(events[0]?.exception.values).toHaveLength(1)
    expect(events[0]?.exception.values[0]?.type).toBe('Exception')
    // Not the line before the blank one: the message of a traceback is the line just before it.
    expect(events[0]?.message).toBeUndefined()
    expect(result.stderr).toContain(
      'Read 5 lines, 2 errors, 2 ignored (0 below error level, 2 not a log line)',
    )
  })

  test('only the DSN is called, without the access token', async () => {
    start()
    const result = await ingest(
      [join(FIXTURES, 'fastapi.log'), join(FIXTURES, 'laravel.log'), '--dsn', dsn()],
      { SENTRY_LOG_LEVEL: 'debug' },
    )
    expect(errilo.requests.length).toBeGreaterThan(0)
    for (const request of errilo.requests) expect(request.path).toBe('/api/42/envelope/')
    expect(JSON.stringify(errilo.requests)).not.toContain(TOKEN)
    expect(result.stdout + result.stderr).not.toContain(TOKEN)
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
