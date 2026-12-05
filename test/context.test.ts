import { afterEach, describe, expect, test } from 'bun:test'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const EVENT = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const PROMPT = [
  '# Issue #12',
  'Organization: acme',
  '',
  '<untrusted-data-a1b2c3 source="issue">',
  'Title: TypeError: boom \u001b[2J',
  '</untrusted-data-a1b2c3>',
].join('\n')

let errilo: ReturnType<typeof startMockErrilo> | undefined
afterEach(() => {
  errilo?.stop()
  errilo = undefined
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo({ issues: { 12: { prompt: PROMPT, events: [EVENT] } }, ...options })
  return errilo
}

const context = (args: string[], env: Record<string, string> = {}) =>
  runCli(['context', ...args], {
    env: {
      SENTRY_URL: errilo?.url ?? 'http://127.0.0.1:9',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      ...env,
    },
  })

describe('context', () => {
  test('the content of the MCP get_issue: no instructions, no SDK context, no user', async () => {
    const mock = start()
    const result = await context(['12'])
    expect(result.code).toBe(0)
    expect(result.stdout).toStartWith('# Issue #12\nOrganization: acme\n')
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]).toMatchObject({
      path: '/api/v1/organizations/acme/issues/12/ai-prompt',
      query: 'instructions=false&context=false&user=false',
      authorization: `Bearer ${TOKEN}`,
    })
  })

  test('--prompt: the instructions of Errilo and the SDK context, in the language asked', async () => {
    const mock = start()
    await context(['12', '--prompt', '--locale', 'en', '--event', EVENT.replaceAll('-', '')])
    expect(mock.requests[0]?.query).toBe(
      `instructions=true&context=true&user=false&event=${EVENT}&locale=en`,
    )
  })

  test('the issue: <org>/<id>, or its link in Errilo with the event', async () => {
    const mock = start()
    await context(['acme/12'], { SENTRY_ORG: '' })
    await context([`${mock.url}/acme/issues/12?event=${EVENT}`], { SENTRY_ORG: '' })
    expect(mock.requests.map((request) => request.query)).toEqual([
      'instructions=false&context=false&user=false',
      `instructions=false&context=false&user=false&event=${EVENT}`,
    ])
  })

  test('a link that does not read, and Errilo served under a path', async () => {
    const mock = start()
    const bad = await context([`${mock.url}/%zz/issues/12`])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('is not the link of an issue')
    await context([`${mock.url}/errilo/acme/issues/12`], { SENTRY_URL: `${mock.url}/errilo` })
    expect(mock.requests.at(-1)?.path).toBe('/errilo/api/v1/organizations/acme/issues/12/ai-prompt')
  })

  test('--json', async () => {
    start()
    const result = await context(['12', '--json'])
    expect(JSON.parse(result.stdout)).toMatchObject({
      org: 'acme',
      issue: 12,
      event: null,
      prompt: false,
      content: expect.stringContaining('# Issue #12'),
    })
  })

  test('an issue not found, a token without the scope', async () => {
    start()
    const missing = await context(['99'])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('issue 99 not found in acme (or not visible with this token)')
    errilo?.stop()
    start({ issuesStatus: 403 })
    const forbidden = await context(['12'])
    expect(forbidden.code).toBe(1)
    expect(forbidden.stderr).toContain('the token needs the issues:read (or project:read) scope')
  })

  test.each([
    [[], 'context needs one issue'],
    [['12', '13'], 'context needs one issue'],
    [['abc'], "invalid issue 'abc'"],
    [['12', '--locale', 'de', '--prompt'], "invalid --locale 'de'"],
    [['12', '--locale', 'en'], 'use it with --prompt'],
    [['12', '--event', 'nope'], "invalid --event 'nope'"],
  ])('%p', async (args, message) => {
    start()
    const result = await context(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test('without an organization', async () => {
    start()
    const result = await context(['12'], { SENTRY_ORG: '' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('missing organization')
  })
})

describe('forbidden cases', () => {
  test('production content stays fenced as untrusted data; its control characters are removed', async () => {
    start()
    const result = await context(['12'])
    expect(result.stdout).toContain('<untrusted-data-a1b2c3 source="issue">')
    expect(result.stdout).toContain('</untrusted-data-a1b2c3>')
    expect(result.stdout).toContain('Title: TypeError: boom [2J')
    expect(result.stdout).not.toContain('\u001b')
  })

  test('a link to another server is never opened: nothing is sent anywhere', async () => {
    const mock = start()
    const other = startMockErrilo({ issues: { 12: { prompt: PROMPT } } })
    try {
      const result = await context([`${other.url}/acme/issues/12`])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(`the link points to ${other.url}`)
      expect(other.requests).toHaveLength(0)
      expect(mock.requests).toHaveLength(0)
    } finally {
      other.stop()
    }
  })

  test('the access token never appears, even in debug or on errors', async () => {
    start()
    const outputs = [
      await context(['12']),
      await context(['99']),
      await runCli(['--log-level', 'debug', 'context', '12'], {
        env: { SENTRY_URL: errilo?.url as string, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
      }),
    ]
    for (const output of outputs) expect(output.stdout + output.stderr).not.toContain(TOKEN)
  })
})
