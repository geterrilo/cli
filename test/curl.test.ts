import { afterEach, describe, expect, test } from 'bun:test'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const LATEST = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const OLDER = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

/** As Errilo gives it: the host was an IP address, filtered at ingestion. */
const REQUEST = {
  method: 'POST',
  url: 'http://[Filtered]:3000/orders?debug=1',
  query_string: 'debug=1',
  headers: [
    ['host', '[Filtered]:3000'],
    ['content-type', 'application/json'],
    ['authorization', '[Filtered]'],
    ['cookie', '[Filtered]'],
    ['x-request-id', "r-'42'"],
    ['content-length', '25'],
    ['accept-encoding', 'gzip'],
  ],
  cookies: '[Filtered]',
  data: { item: 'apple', qty: 42 },
  truncated: false,
}

let errilo: ReturnType<typeof startMockErrilo> | undefined
afterEach(() => {
  errilo?.stop()
  errilo = undefined
})

function start(
  requests: Record<string, unknown> = { [LATEST]: REQUEST },
  options: MockErriloOptions = {},
) {
  errilo = startMockErrilo({ issues: { 12: { events: [LATEST, OLDER], requests } }, ...options })
  return errilo
}

const curl = (args: string[], env: Record<string, string> = {}) =>
  runCli(['curl', ...args], {
    env: {
      SENTRY_URL: errilo?.url ?? 'http://127.0.0.1:9',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      ...env,
    },
  })

describe('curl', () => {
  test('the request of the latest event, on --base-url, with the filtered values shown as such', async () => {
    const mock = start()
    const result = await curl(['12', '--base-url', 'http://localhost:3000'])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      [
        'curl',
        '  -g',
        "  -X 'POST'",
        "  'http://localhost:3000/orders?debug=1'",
        "  -H 'content-type: application/json'",
        "  -H 'authorization: [Filtered]'",
        "  -H 'cookie: [Filtered]'",
        "  -H 'x-request-id: r-'\\''42'\\'''",
        `  --data-raw '{"item":"apple","qty":42}'`,
        '  --compressed\n',
      ].join(' \\\n'),
    )
    expect(result.stderr).toContain(
      "authorization, cookie: '[Filtered]' in the command, put your own value",
    )
    expect(
      mock.requests.map((request) =>
        request.query ? `${request.path}?${request.query}` : request.path,
      ),
    ).toEqual([
      '/api/v1/organizations/acme/issues/12/events?limit=1',
      `/api/v1/organizations/acme/issues/12/events/${LATEST}/request`,
    ])
  })

  test('--event, and a URL that is known: the original server, its Host kept', async () => {
    const mock = start({
      [OLDER]: {
        method: 'GET',
        url: 'https://shop.example.com/users/42',
        query_string: 'expand=orders',
        headers: [['Host', 'shop.example.com']],
        cookies: null,
        data: null,
        truncated: true,
      },
    })
    const result = await curl(['12', '--event', OLDER])
    expect(result.stdout).toBe(
      "curl \\\n  -g \\\n  'https://shop.example.com/users/42?expand=orders' \\\n  -H 'Host: shop.example.com'\n",
    )
    expect(result.stderr).toContain('Errilo kept part of the request only')
    expect(result.stderr).toContain(
      'the command calls https://shop.example.com, the server of the event',
    )
    expect(mock.requests).toHaveLength(1)
  })

  test('a form is sent back as a form; a JSON body gets its Content-Type', async () => {
    start({
      [LATEST]: {
        ...REQUEST,
        headers: [['Content-Type', 'application/x-www-form-urlencoded']],
        data: { name: 'Ada Lovelace', password: '[Filtered]' },
        cookies: null,
      },
      [OLDER]: { ...REQUEST, headers: [], cookies: null },
    })
    const form = await curl(['12', '--base-url', 'http://localhost:3000'])
    expect(form.stdout).toContain("--data-raw 'name=Ada%20Lovelace&password=[Filtered]'")
    expect(form.stderr).toContain("body: '[Filtered]' in the command")
    const json = await curl(['12', '--event', OLDER, '--base-url', 'http://localhost:3000'])
    expect(json.stdout).toContain("-H 'Content-Type: application/json'")
  })

  test('without the server of the request, --base-url is needed', async () => {
    start()
    const result = await curl(['12'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('the server of the request is not known')
    expect(result.stderr).toContain('give --base-url')
  })

  test('an event without a request, an issue without events, not found', async () => {
    start({})
    const none = await curl(['12'])
    expect(none.stderr).toContain(`event ${LATEST} has no HTTP request`)
    errilo?.stop()
    errilo = startMockErrilo({ issues: { 12: { events: [] } } })
    expect((await curl(['12'])).stderr).toContain('issue 12 has no event')
    expect((await curl(['99'])).stderr).toContain('issue 99 not found in acme')
    expect((await curl(['12', '--event', OLDER])).stderr).toContain(
      `event ${OLDER} not found in issue 12 of acme`,
    )
  })

  test.each([
    [[], 'curl needs one issue'],
    [['12', '--base-url', 'localhost:3000'], "invalid --base-url 'localhost:3000'"],
    [['12', '--base-url', 'ftp://x'], "invalid --base-url 'ftp://x'"],
    [['12', '--event', 'x'], "invalid --event 'x'"],
  ])('%p', async (args, message) => {
    start()
    const result = await curl(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })
})

describe('forbidden cases', () => {
  test('credentials never reach the command, even when ingestion did not filter them', async () => {
    start({
      [LATEST]: {
        ...REQUEST,
        url: 'https://shop.example.com/orders',
        headers: [
          ['Authorization', 'Bearer real-user-token'],
          ['Proxy-Authorization', 'Basic cHJveHk6c2VjcmV0'],
          ['Cookie', 'session=real-session'],
          ['X-Api-Key', 'real-api-key'],
          ['X-Auth-Token', 'real-auth-token'],
        ],
        cookies: 'session=real-session',
      },
    })
    const result = await curl(['12'])
    expect(result.code).toBe(0)
    for (const secret of [
      'real-user-token',
      'cHJveHk6c2VjcmV0',
      'real-session',
      'real-api-key',
      'real-auth-token',
    ]) {
      expect(result.stdout).not.toContain(secret)
    }
    expect(result.stdout).toContain("-H 'Authorization: [Filtered]'")
    expect(result.stdout).toContain("-H 'Cookie: [Filtered]'")
    expect(result.stdout).not.toContain(' -b ')
  })

  test('with --base-url, the path of the event never chooses the server', async () => {
    const urls = [
      'http://x//evil.example/p',
      '//evil.example/p',
      '/\\evil.example/p',
      'http://[Filtered]:3000//evil.example/p?a=1',
      '/%2F%2Fevil.example/p',
      'http://user:pass@evil.example/p',
    ]
    const ids = urls.map((_, index) => `${LATEST.slice(0, -1)}${index}`)
    errilo = startMockErrilo({
      issues: {
        12: {
          events: ids,
          requests: Object.fromEntries(
            ids.map((id, index) => [id, { ...REQUEST, url: urls[index] }]),
          ),
        },
      },
    })
    for (const id of ids) {
      const result = await curl(['12', '--event', id, '--base-url', 'http://localhost:3000'])
      expect(result.code).toBe(0)
      const url = /^ {2}'(http[^']*)'/m.exec(result.stdout)?.[1] as string
      expect(new URL(url).origin).toBe('http://localhost:3000')
      expect(result.stdout).not.toContain('pass@')
    }
  })

  test('HEAD, a query string with its ?, credentials in the URL, a .. out of --base-url', async () => {
    const ids = [0, 1, 2].map((index) => `${LATEST.slice(0, -1)}${index}`)
    errilo = startMockErrilo({
      issues: {
        12: {
          events: ids,
          requests: {
            [ids[0] as string]: {
              ...REQUEST,
              method: 'HEAD',
              data: null,
              url: '/health',
              query_string: '?full=1',
            },
            [ids[1] as string]: {
              ...REQUEST,
              url: 'https://ada:s3cret@shop.example.com/orders',
              headers: [],
            },
            [ids[2] as string]: { ...REQUEST, url: '/../admin' },
          },
        },
      },
    })
    const head = await curl([
      '12',
      '--event',
      ids[0] as string,
      '--base-url',
      'http://localhost:3000',
    ])
    expect(head.stdout).toContain('  --head \\')
    expect(head.stdout).not.toContain('-X')
    expect(head.stdout).toContain("'http://localhost:3000/health?full=1'")
    const credentials = await curl(['12', '--event', ids[1] as string])
    expect(credentials.stdout).toContain("'https://shop.example.com/orders?debug=1'")
    expect(credentials.stdout).not.toContain('s3cret')
    expect(credentials.stderr).toContain('the credentials in the URL of the request were removed')
    const escape = await curl([
      '12',
      '--event',
      ids[2] as string,
      '--base-url',
      'http://localhost:3000/api',
    ])
    expect(escape.code).toBe(1)
    expect(escape.stderr).toContain('the path of the request leaves the path of --base-url')
  })

  test('without --base-url, only an HTTP server of the event', async () => {
    start({ [LATEST]: { ...REQUEST, url: 'file:///etc/passwd' } })
    const result = await curl(['12'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('the request is not an HTTP one (file:)')
  })

  test('warnings and errors never carry the control characters of the event', async () => {
    start({
      [LATEST]: {
        ...REQUEST,
        url: 'http://[Filtered]/\u001b[2J',
        headers: [['X-\u001b[2AEvil', '[Filtered]']],
      },
    })
    const warned = await curl(['12', '--base-url', 'http://localhost:3000'])
    const failed = await curl(['12'])
    for (const output of [warned.stdout, warned.stderr, failed.stderr]) {
      expect(output).not.toContain('\u001b')
    }
  })

  test('control characters of the request are replaced', async () => {
    start({ [LATEST]: { ...REQUEST, headers: [['X-Evil', 'a\u001b]0;pwned\u0007b']] } })
    const result = await curl(['12', '--base-url', 'http://localhost:3000'])
    expect(result.stdout).not.toContain('\u001b')
    expect(result.stdout).toContain("-H 'X-Evil: a?]0;pwned?b'")
    expect(result.stderr).toContain('control characters of the request were replaced')
  })

  test('the access token never appears, and nothing is sent elsewhere than Errilo', async () => {
    const mock = start()
    const outputs = [
      await curl(['12', '--base-url', 'http://localhost:3000']),
      await curl(['99']),
      await runCli(['--log-level', 'debug', 'curl', '12', '--base-url', 'http://localhost:3000'], {
        env: { SENTRY_URL: mock.url, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
      }),
    ]
    for (const output of outputs) expect(output.stdout + output.stderr).not.toContain(TOKEN)
    expect(mock.requests.every((request) => request.path.startsWith('/api/v1/'))).toBe(true)
  })
})
