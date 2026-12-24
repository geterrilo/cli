import { afterEach, describe, expect, test } from 'bun:test'
import { maskedCommand, parseRunArgs } from '../src/commands/run.ts'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const BUN = process.execPath

let errilo: ReturnType<typeof startMockErrilo> | undefined
afterEach(() => {
  errilo?.stop()
  errilo = undefined
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

const dsnOf = (url: string) => `${url.replace('://', `://${KEY}@`)}/42`

const run = (args: string[], env: Record<string, string> = {}) =>
  runCli(['run', ...args], { env: { SENTRY_AUTH_TOKEN: TOKEN, ...env } })

/** A script run by Bun itself: exits with `code` after writing to stderr. */
const script = (body: string) => ['--', BUN, '-e', body]

describe('run', () => {
  test('a command that succeeds sends nothing, exit code 0', async () => {
    const mock = start()
    const result = await run(['--dsn', dsnOf(mock.url), ...script('process.exit(0)')])
    expect(result.code).toBe(0)
    expect(mock.requests).toHaveLength(0)
  })

  test('a failing command keeps its exit code and sends one event', async () => {
    const mock = start()
    const result = await run([
      '--dsn',
      dsnOf(mock.url),
      '--release',
      '1.0.0',
      '--environment',
      'ci',
      ...script("console.error('step 1'); console.error('migration failed'); process.exit(3)"),
    ])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain('migration failed')
    expect(mock.envelopes).toHaveLength(1)
    const event = mock.envelopes[0]?.event as Record<string, unknown>
    expect(mock.envelopes[0]?.auth).toContain(`sentry_key=${KEY}`)
    expect(event).toMatchObject({
      level: 'error',
      release: '1.0.0',
      environment: 'ci',
      tags: { exit_code: '3' },
      extra: { exit_code: 3, stderr_tail: 'step 1\nmigration failed' },
    })
    expect(event.message).toContain('(exit code 3)')
    expect((event.extra as { duration_ms: number }).duration_ms).toBeGreaterThanOrEqual(0)
    expect((event.extra as { command: string[] }).command[0]).toBe(BUN)
  })

  test('a Node.js stack trace in stderr becomes the exception', async () => {
    const mock = start()
    await run([
      '--dsn',
      dsnOf(mock.url),
      ...script(
        "console.error('TypeError: boom\\n    at work (/app/job.js:3:9)\\n    at main (/app/job.js:10:1)'); process.exit(1)",
      ),
    ])
    expect(mock.envelopes[0]?.event).toMatchObject({
      platform: 'node',
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'boom',
            stacktrace: {
              frames: [
                { function: 'main', filename: '/app/job.js' },
                { function: 'work', lineno: 3 },
              ],
            },
          },
        ],
      },
    })
  })

  test('a Python traceback in stderr becomes the exception', async () => {
    const mock = start()
    const traceback = [
      'Traceback (most recent call last):',
      '  File "/app/migrate.py", line 8, in <module>',
      '    main()',
      '  File "/app/migrate.py", line 5, in main',
      '    raise RuntimeError("table locked")',
      'RuntimeError: table locked',
    ].join('\\n')
    await run([
      '--dsn',
      dsnOf(mock.url),
      ...script(`console.error('${traceback}'); process.exit(1)`),
    ])
    const event = mock.envelopes[0]?.event as Record<string, unknown>
    expect(event).toMatchObject({
      platform: 'python',
      logger: 'errilo-cli.run',
      exception: {
        values: [
          {
            type: 'RuntimeError',
            value: 'table locked',
            stacktrace: {
              frames: [
                { function: '<module>', filename: '/app/migrate.py', lineno: 8 },
                { function: 'main', lineno: 5 },
              ],
            },
          },
        ],
      },
    })
    expect(event.fingerprint).toBeUndefined()
  })

  test('--lines keeps the last lines of stderr', async () => {
    const mock = start()
    await run([
      '--dsn',
      dsnOf(mock.url),
      '--lines',
      '2',
      ...script("console.error('a\\nb\\nc\\nd'); process.exit(1)"),
    ])
    expect(mock.envelopes[0]?.event).toMatchObject({ extra: { stderr_tail: 'c\nd' } })
  })

  test('--dry-run prints the event and sends nothing', async () => {
    const mock = start()
    const result = await run(['--dsn', dsnOf(mock.url), '-n', ...script('process.exit(2)')])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('"exit_code":2')
    expect(mock.requests).toHaveLength(0)
  })

  test('without a DSN the command still runs, with a warning', async () => {
    const result = await run(script('process.exit(4)'))
    expect(result.code).toBe(4)
    expect(result.stderr).toContain('no DSN')
  })

  test('a wrong DSN in the environment never stops the command', async () => {
    const result = await run(script('process.exit(7)'), { SENTRY_DSN: 'not a dsn' })
    expect(result.code).toBe(7)
    expect(result.stderr).toContain('invalid DSN (SENTRY_DSN)')
  })

  test('a command that cannot run exits with 127 and is reported', async () => {
    const mock = start()
    const result = await run(['--dsn', dsnOf(mock.url), '--', 'errilo-cli-no-such-command-42'])
    expect(result.code).toBe(127)
    expect(mock.envelopes[0]?.event).toMatchObject({ extra: { exit_code: 127 } })
  })
})

describe('forbidden cases', () => {
  test.each([
    ['DB_PASSWORD=hunter2', 'DB_PASSWORD=********'],
    ['API_TOKEN=/srv/hunter2', 'API_TOKEN=********'],
    ['API_KEY=hunter2', 'API_KEY=********'],
    ['DATABASE_URL=postgres://app:hunter2@db', 'DATABASE_URL=postgres://app:********@db'],
  ])('a secret in the first word shows nowhere: %s', async (first, masked) => {
    const mock = start()
    const sent = await run(['--dsn', dsnOf(mock.url), '--', first, './migrate.sh'])
    const printed = await run(['--dry-run', '--', first, './migrate.sh'])
    const event = mock.envelopes[0]?.event
    for (const text of [JSON.stringify(event), sent.stdout, sent.stderr, printed.stdout]) {
      expect(text).not.toContain('hunter2')
    }
    expect(printed.stderr).not.toContain('hunter2')
    expect([sent.code, printed.code]).toEqual([127, 127])
    expect(sent.stderr).toContain(`cannot run ${masked}: not found, or cannot be run\n`)
    expect(sent.stderr).toContain("'env NAME=value <command>'")
    expect(event).toMatchObject({
      extra: { command: [masked, './migrate.sh'], error: 'not found, or cannot be run' },
    })
  })

  test('the mask does not depend on the secret; one in another word hides the error too', async () => {
    const mock = start()
    const report = async (...command: string[]) => {
      await run(['--dsn', dsnOf(mock.url), '--', ...command])
      const event = mock.envelopes.at(-1)?.event as Record<string, unknown>
      return [
        event.message,
        event.fingerprint,
        event.tags,
        (event.extra as { error: string }).error,
      ]
    }
    expect(await report('DB_PASSWORD=a')).toEqual(await report(`DB_PASSWORD=${'long'.repeat(20)}`))
    const [, , , error] = await report('no-such-command-errilo', '--password', 'hunter2')
    expect(error).toBe('not found, or cannot be run')
  })

  test('without a secret, the command that cannot start is named as before', async () => {
    const mock = start()
    const { stderr } = await run(['--dsn', dsnOf(mock.url), '--', 'bin/no-such-command-errilo'])
    const event = mock.envelopes[0]?.event as { extra: { error: string } }
    expect(event).toMatchObject({
      fingerprint: ['errilo-cli-run', 'no-such-command-errilo', '127'],
      tags: { command: 'no-such-command-errilo', exit_code: '127' },
    })
    expect(event.extra.error).toContain('no-such-command-errilo')
    expect(stderr).toContain(`cannot run bin/no-such-command-errilo: ${event.extra.error}\n`)
    expect(stderr).not.toContain('env NAME=value')
  })

  test('the environment of the command is never sent', async () => {
    const mock = start()
    process.env.ERRILO_RUN_TEST_SECRET = 'value-that-must-stay-local'
    try {
      await run(['--dsn', dsnOf(mock.url), ...script('process.exit(1)')])
    } finally {
      delete process.env.ERRILO_RUN_TEST_SECRET
    }
    const sent = JSON.stringify(mock.envelopes)
    expect(sent).not.toContain('value-that-must-stay-local')
    expect(sent).not.toContain('ERRILO_RUN_TEST_SECRET')
  })

  test('secret-looking options are masked in the command sent', async () => {
    const mock = start()
    await run([
      '--dsn',
      dsnOf(mock.url),
      '--',
      BUN,
      '-e',
      'process.exit(1)',
      '--password=hunter2',
      '--token',
      'tok_123',
    ])
    const sent = JSON.stringify(mock.envelopes)
    expect(sent).not.toContain('hunter2')
    expect(sent).not.toContain('tok_123')
    expect(sent).toContain('--password=********')
  })

  test('a down Errilo changes neither the exit code nor waits more than a few seconds', async () => {
    const down = startMockErrilo()
    const dsn = dsnOf(down.url)
    down.stop()
    const startedAt = Date.now()
    const result = await run(['--dsn', dsn, ...script('process.exit(5)')])
    expect(result.code).toBe(5)
    expect(Date.now() - startedAt).toBeLessThan(8000)
    expect(result.stderr).toContain('failure not reported')
  })

  test('a refusal of Errilo is not retried and keeps the exit code', async () => {
    const mock = start({
      envelopeResponses: [{ status: 429, error: 'rate_limited', retryAfter: 30 }],
    })
    const result = await run(['--dsn', dsnOf(mock.url), ...script('process.exit(6)')])
    expect(result.code).toBe(6)
    expect(mock.envelopes).toHaveLength(1)
    expect(result.stderr).toContain('did not take the failure report (rate_limited)')
  })

  test('the access token never appears and is never sent', async () => {
    const mock = start()
    const result = await run(['--dsn', dsnOf(mock.url), ...script('process.exit(1)')])
    const debug = await runCli(
      ['--log-level', 'debug', 'run', '--dsn', dsnOf(mock.url), ...script('process.exit(1)')],
      {
        env: { SENTRY_AUTH_TOKEN: TOKEN },
      },
    )
    for (const output of [result.stdout, result.stderr, debug.stdout, debug.stderr]) {
      expect(output).not.toContain(TOKEN)
    }
    expect(JSON.stringify(mock.envelopes)).not.toContain(TOKEN)
  })
})

describe('arguments', () => {
  test('options first, then the command after -- or at the first word', () => {
    expect(parseRunArgs(['--lines=5', '--', 'node', '--inspect', 'a.js'])).toMatchObject({
      lines: 5,
      command: ['node', '--inspect', 'a.js'],
    })
    expect(parseRunArgs(['--release', '1', 'make', 'test'])).toMatchObject({
      release: '1',
      command: ['make', 'test'],
    })
  })

  test.each([
    [[], 'run needs a command'],
    [['--'], 'run needs a command'],
    [['--verbose-mode', 'node'], "unknown option '--verbose-mode'"],
    [['--token=hunter2', 'node'], "unknown option '--token' (put"],
    [['-phunter2', 'node'], "unknown option '-p…' (put"],
    [['--lines', 'many', '--', 'node'], "invalid --lines 'many'"],
    [['--dsn'], '--dsn needs a value'],
  ])('%p', async (args, message) => {
    const result = await run(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test('maskedCommand: option values, URLs, headers, NAME=value, user:password', () => {
    expect(
      maskedCommand([
        'psql',
        '--password',
        'x',
        '--api-key=y',
        '-v',
        'v',
        '--auth',
        'z',
        '--pass',
        'p',
        'postgres://app:S3cret@db.example.com/prod',
        'https://x:ghp_abc@github.com/acme/app.git',
        'Authorization: Bearer abc',
        'X-Api-Key: k',
        'DB_PASSWORD=hunter2',
        '-u',
        'admin:secret',
        '--author',
        'Dev One',
        'https://example.com/path',
        'OPENAI_API_KEY=k',
        '--api_key',
        'k',
        'PRIVATE_KEY=k',
        'AWS_ACCESS_KEY_ID=k',
        '--accessKey=k',
        'STRIPE_KEY=k',
        '--encryption-key',
        'k',
        // Nothing in these names says that the value is a secret.
        '--key',
        'file.pem',
        '--keyboard=fr',
        '--monkey=1',
        'KEY=v',
        // An option taken for the value of another one hides its own value too.
        '--sort-key',
        '--password',
        'x',
        '--primary-key',
        '-u',
        'app:x',
        '-u',
        'API_TOKEN=a:x',
      ]),
    ).toEqual([
      'psql',
      '--password',
      '********',
      '--api-key=********',
      '-v',
      'v',
      '--auth',
      '********',
      '--pass',
      '********',
      'postgres://app:********@db.example.com/prod',
      'https://x:********@github.com/acme/app.git',
      'Authorization: ********',
      'X-Api-Key: ********',
      'DB_PASSWORD=********',
      '-u',
      'admin:********',
      '--author',
      '********',
      'https://example.com/path',
      'OPENAI_API_KEY=********',
      '--api_key',
      '********',
      'PRIVATE_KEY=********',
      'AWS_ACCESS_KEY_ID=********',
      '--accessKey=********',
      'STRIPE_KEY=********',
      '--encryption-key',
      '********',
      '--key',
      'file.pem',
      '--keyboard=fr',
      '--monkey=1',
      'KEY=v',
      '--sort-key',
      '********',
      '********',
      '--primary-key',
      '********',
      'app:********',
      '-u',
      'API_TOKEN=********',
    ])
  })
})
