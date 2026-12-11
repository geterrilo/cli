import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const ID = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const HEX = ID.replaceAll('-', '').toUpperCase()
const EXPIRED = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const JSON_PATH = `/api/v1/organizations/acme/projects/web/events/${ID}/json`

/** As the server sends it: odd spacing, 1.0, non-ASCII, escaped controls, no final newline. */
const RAW = `{ "event_id" :"${ID}",\t"level":"error" ,"n":1.0,"big":12345678901234567890,
  "message":"café ☃ 🚀 \\u001b[31mred\\u0007 \\u009b",   "empty":{ } }`

let errilo: ReturnType<typeof startMockErrilo> | undefined
afterEach(() => {
  errilo?.stop()
  errilo = undefined
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo({
    eventPayloads: { [ID]: RAW, [EXPIRED]: { expired: true } },
    issues: { 12: { events: [ID] } },
    ...options,
  })
  return errilo
}

const event = (args: string[], env: Record<string, string> = {}) =>
  runCli(['event', ...args], {
    env: {
      SENTRY_URL: errilo?.url ?? 'http://127.0.0.1:9',
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ...env,
    },
  })

const paths = () => errilo?.requests.map((request) => request.path)

/** A payload as an SDK sends it, with control characters in every displayed field. */
const EVIL = '\u001b[31mred\u001b[0m\u0007\u009b\u0000'
const SDK_EVENT = {
  event_id: ID,
  timestamp: 1_796_000_000.5,
  level: 'error',
  platform: 'javascript',
  release: `web@1.2.3${EVIL}`,
  environment: `production${EVIL}`,
  message: `boom${EVIL}`,
  exception: {
    values: [
      { type: `Error${EVIL}`, value: `cause${EVIL}`, stacktrace: { frames: [] } },
      {
        type: `TypeError${EVIL}`,
        value: `x is not a function${EVIL}`,
        stacktrace: {
          frames: [
            { filename: `node_modules/lib/index.js${EVIL}`, function: 'dep', lineno: 1, colno: 2 },
            {
              filename: `app/main.js${EVIL}`,
              function: `run${EVIL}`,
              lineno: 10,
              colno: 4,
              in_app: true,
            },
            {
              filename: 'app/util.js',
              function: 'helper',
              lineno: '7',
              colno: '9',
              in_app: true,
            },
          ],
        },
      },
    ],
  },
}

describe('event view --json', () => {
  test('prints the payload byte for byte, nothing added', async () => {
    const mock = start()
    const result = await event(['view', ID, '--json'])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(RAW)
    expect(result.stderr).toBe('')
    expect(mock.requests).toEqual([
      { method: 'GET', path: JSON_PATH, query: '', authorization: `Bearer ${TOKEN}` },
    ])
  })

  test('keeps a byte order mark and does not touch a payload that is not an object', async () => {
    start({ eventPayloads: { [ID]: '﻿[1, 2 ]\n\n' } })
    const result = await event(['view', ID, '--json'])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe('﻿[1, 2 ]\n\n')
  })

  test('a payload that is not valid UTF-8 fails instead of being altered', async () => {
    start({ eventPayloads: { [ID]: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]) } })
    const result = await event(['view', ID, '--json'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('not valid UTF-8')
  })

  test('the real process writes the same bytes to a file', async () => {
    start()
    const directory = mkdtempSync(join(tmpdir(), 'errilo-event-'))
    try {
      const out = join(directory, 'event.json')
      const child = Bun.spawn([process.execPath, 'src/main.ts', 'event', 'view', ID, '--json'], {
        cwd: `${import.meta.dir}/..`,
        stdout: Bun.file(out),
        stderr: 'pipe',
        env: {
          ...process.env,
          HOME: directory,
          USERPROFILE: directory,
          ERRILO_CREDENTIALS_STORE: 'file',
          SENTRY_URL: errilo?.url,
          SENTRY_AUTH_TOKEN: TOKEN,
          SENTRY_ORG: 'acme',
          SENTRY_PROJECT: 'web',
        },
      })
      expect(await child.exited).toBe(0)
      expect(readFileSync(out)).toEqual(Buffer.from(RAW, 'utf8'))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('event view targets', () => {
  test('<org>/<project> <event-id> and <org>/<project>/<event-id>', async () => {
    const mock = start()
    for (const args of [['acme/web', ID], [`acme/web/${ID}`]]) {
      const result = await event(['view', ...args, '--json'], {
        SENTRY_ORG: '',
        SENTRY_PROJECT: '',
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe(RAW)
    }
    expect(paths()).toEqual([JSON_PATH, JSON_PATH])
    expect(mock.requests).toHaveLength(2)
  })

  test('32 hexadecimal characters, upper case, with the organization and project of the configuration', async () => {
    start()
    const result = await event(['view', HEX, '--json'])
    expect(result.code).toBe(0)
    expect(paths()).toEqual([JSON_PATH])
  })

  test('a global --project org/project keeps its project part', async () => {
    start()
    const result = await runCli(['event', 'view', ID, '--json', '--project', 'acme/web'], {
      env: { SENTRY_URL: errilo?.url, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
    })
    expect(result.code).toBe(0)
    expect(paths()).toEqual([JSON_PATH])
  })

  test('the link of an event: the project is read from the issue', async () => {
    const mock = start()
    const result = await event(['view', `${errilo?.url}/acme/issues/12?event=${HEX}`, '--json'], {
      SENTRY_PROJECT: '',
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(RAW)
    expect(paths()).toEqual(['/api/v1/organizations/acme/issues/12', JSON_PATH])
    expect(mock.requests.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true)
  })

  test('the project answered for a link is encoded, never a path segment of its own', async () => {
    start({ issues: { 12: { events: [ID], project: 'we b/ü?x' } } })
    const result = await event(['view', `${errilo?.url}/acme/issues/12?event=${ID}`, '--json'])
    expect(result.code).toBe(1)
    expect(paths()?.[1]).toBe(
      `/api/v1/organizations/acme/projects/we%20b%2F%C3%BC%3Fx/events/${ID}/json`,
    )
  })

  test.each([['.'], [''], ['..'], [7], [null], [['web']], [{ slug: 'web' }]])(
    'the project %p answered for a link is refused, nothing more requested',
    async (project) => {
      start({ issues: { 12: { events: [ID], project } } })
      const result = await event(['view', `${errilo?.url}/acme/issues/12?event=${ID}`, '--json'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('did not say which project')
      expect(paths()).toEqual(['/api/v1/organizations/acme/issues/12'])
    },
  )

  test('a link without ?event= is a usage error, nothing requested', async () => {
    const mock = start()
    const result = await event(['view', `${errilo?.url}/acme/issues/12`])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('open an event in Errilo')
    expect(mock.requests).toEqual([])
  })

  test('a missing organization or project names how to give it', async () => {
    const mock = start()
    const noOrg = await event(['view', ID], { SENTRY_ORG: '' })
    expect(noOrg.code).toBe(1)
    expect(noOrg.stderr).toContain('SENTRY_ORG')
    const noProject = await event(['view', ID], { SENTRY_PROJECT: '' })
    expect(noProject.code).toBe(1)
    expect(noProject.stderr).toContain('SENTRY_PROJECT')
    expect(mock.requests).toEqual([])
  })

  test.each([['./web'], ['../web'], ['/web'], ['acme/']])(
    'the slugs of %p never change the route',
    async (target) => {
      const mock = start()
      const result = await event(['view', target, ID])
      expect(result.code).toBe(2)
      expect(mock.requests).toEqual([])
    },
  )

  test('the segments are encoded', async () => {
    start()
    const result = await event(['view', 'ac me/we%b', ID, '--json'])
    expect(result.code).toBe(1)
    expect(paths()).toEqual([`/api/v1/organizations/ac%20me/projects/we%25b/events/${ID}/json`])
  })
})

describe('event view summary', () => {
  test('exception, causes, frames newest first (the app first), release, environment, id and time', async () => {
    start({ eventPayloads: { [ID]: JSON.stringify({ ...SDK_EVENT, message: 'boom' }) } })
    const result = await event(['view', ID])
    expect(result.code).toBe(0)
    const lines = result.stdout.split('\n')
    expect(lines[0]).toStartWith('✗ TypeError')
    expect(result.stdout).toContain('  from Error')
    const util = result.stdout.indexOf('at helper (app/util.js:7:9)')
    const main = result.stdout.indexOf('at run')
    expect(util).toBeGreaterThan(0)
    expect(main).toBeGreaterThan(util)
    expect(result.stdout).toContain('… 1 more frame (dependencies)')
    expect(result.stdout).not.toContain('node_modules/lib')
    expect(result.stdout).toContain(`Event       ${ID}`)
    expect(result.stdout).toContain('Time        2026-')
    expect(result.stdout).toMatch(/Release {5}web@1\.2\.3/)
    expect(result.stdout).toMatch(/Environment production/)
    expect(result.stdout).toContain('as sent by the SDK')
  })

  test('control characters of every displayed field never reach the terminal', async () => {
    start({ eventPayloads: { [ID]: JSON.stringify(SDK_EVENT) } })
    const result = await event(['view', ID])
    expect(result.code).toBe(0)
    // oxlint-disable-next-line no-control-regex -- finding them is the point.
    expect(result.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
    expect(result.stdout).toContain('red')
    expect(result.stderr).toBe('')
  })

  test('a message only, with an escape sequence', async () => {
    start({ eventPayloads: { [ID]: JSON.stringify({ message: `a\u001b]0;pwned\u0007b\nc` }) } })
    const result = await event(['view', ID])
    expect(result.code).toBe(0)
    expect(result.stdout.startsWith('✗ a')).toBe(true)
    expect(result.stdout).not.toContain('\u001b')
    expect(result.stdout).not.toContain('\u0007')
  })

  test.each([
    ['exception as an array', { exception: [{ type: 'E', value: 'v' }, null, 3] }],
    ['a single exception', { exception: { type: 'E', value: 'v' } }],
    ['values null', { exception: { values: null } }],
    ['exception a string', { exception: 'boom' }],
    ['frames null', { exception: { values: [{ type: 'E', stacktrace: { frames: null } }] } }],
    ['stacktrace a string', { exception: { values: [{ type: 'E', stacktrace: 'x' }] } }],
    [
      'frames that are not objects',
      { exception: { values: [{ type: 'E', stacktrace: { frames: [null, 1, 'x', []] } }] } },
    ],
    [
      'numbers as strings and objects as values',
      {
        release: 12,
        environment: { a: 1 },
        timestamp: '2026-12-11T10:00:00Z',
        exception: {
          values: [
            { type: { a: 1 }, value: 7, stacktrace: { frames: [{ lineno: {}, colno: '1' }] } },
          ],
        },
      },
    ],
    ['a timestamp that is not a date', { timestamp: 'later', message: { formatted: 'hi' } }],
    ['nothing', {}],
  ])('does not fail on odd shapes: %s', async (_name, payload) => {
    start({ eventPayloads: { [ID]: JSON.stringify(payload) } })
    const result = await event(['view', ID])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('✗ ')
    expect(result.stderr).toBe('')
  })

  test.each([['[1,2]'], ['null'], ['"text"'], ['42']])(
    'a payload that is not a JSON object (%s): a clear error',
    async (body) => {
      start({ eventPayloads: { [ID]: body } })
      const result = await event(['view', ID])
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('not a JSON object')
    },
  )

  test('a payload that is not JSON', async () => {
    start({ eventPayloads: { [ID]: '{nope' } })
    const result = await event(['view', ID])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('not JSON')
  })
})

describe('event view errors', () => {
  test('an expired payload: a clear error, exit 1', async () => {
    start()
    const result = await event(['view', EXPIRED, '--json'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`the JSON of event ${EXPIRED} has expired`)
    expect(result.stderr).toContain('retention of the plan')
  })

  test('an unknown event, project or organization: not found, exit 1', async () => {
    start()
    const unknown = await event(['view', '9f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'])
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain(
      'event 9f1e2d3c-4b5a-4968-8778-695a4b3c2d1e not found in acme/web (or not visible with this token)',
    )
    const project = await event(['view', 'acme/nope', ID])
    expect(project.code).toBe(1)
    expect(project.stderr).toContain(`event ${ID} not found in acme/nope`)
    expect(project.stderr).not.toContain('expired')
    const org = await event(['view', 'nope/web', ID])
    expect(org.code).toBe(1)
    expect(org.stderr).toContain('not found in nope/web')
  })

  test('a link to an unknown issue', async () => {
    start()
    const result = await event(['view', `${errilo?.url}/acme/issues/99?event=${ID}`])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('not found in issue 99 of acme')
  })

  test('a token without the scope: the scope is named', async () => {
    start({ issuesStatus: 403 })
    const result = await event(['view', ID])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('project:read')
  })

  test('a missing token', async () => {
    const mock = start()
    const result = await event(['view', ID], { SENTRY_AUTH_TOKEN: '' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('missing auth token')
    expect(mock.requests).toEqual([])
  })
})

describe('event view not covered', () => {
  test.each([
    [['-w'], '-w/--web'],
    [['--web'], '-w/--web'],
    [['--spans', '3'], '--spans'],
    [['--spans=all'], '--spans'],
    [['-f'], '-f/--fresh'],
    [['--fresh'], '-f/--fresh'],
    [['--fields', 'id'], '--fields'],
  ])('the option %p: a usage error that names it, nothing requested', async (options, name) => {
    const mock = start()
    const result = await event(['view', ID, ...options])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(name)
    expect(result.stderr).toContain('docs/differences-from-sentry-cli.md')
    expect(result.stdout).toBe('')
    expect(mock.requests).toEqual([])
  })

  test.each([
    [['@latest'], 'selector'],
    [['@most_frequent'], 'selector'],
    [['acme/web/@latest'], 'selector'],
    [['web'], 'project alone'],
    [['acme/web'], 'project alone'],
    [['WEB-1A'], 'short ID'],
    [[ID, ID], 'several'],
    [[ID, ID, ID], 'several'],
    [['acme/web', ID, ID], 'several'],
    [['acme/web', 'nope'], 'event id'],
    [[], 'needs an event id'],
  ])('the target %p: a usage error, nothing requested', async (args) => {
    const mock = start()
    const result = await event(['view', ...args])
    expect(result.code).toBe(2)
    expect(result.stderr).not.toBe('')
    expect(mock.requests).toEqual([])
  })

  test('an unknown option', async () => {
    const mock = start()
    const result = await event(['view', ID, '--nope'])
    expect(result.code).toBe(2)
    expect(mock.requests).toEqual([])
  })

  test('the other subcommands of v4 say they are not covered; the others are unknown', async () => {
    for (const name of ['list', 'send', 'analytics']) {
      const result = await event([name])
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(
        `'event ${name}' is a Sentry CLI command that errilo-cli does not cover yet`,
      )
    }
    const unknown = await event(['vew'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain("unknown subcommand 'event vew', did you mean 'view'?")
    const none = await event([])
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('needs a subcommand')
  })

  test('the help', async () => {
    const view = await event(['view', '--help'])
    expect(view.code).toBe(0)
    expect(view.stdout).toContain('Usage: errilo-cli event view')
    expect(view.stdout).toContain('before any source map')
    const group = await event(['--help'])
    expect(group.code).toBe(0)
    expect(group.stdout).toContain('Usage: errilo-cli event <subcommand>')
    const help = await runCli(['help', 'event'])
    expect(help.code).toBe(0)
  })
})

describe('event view forbidden cases', () => {
  test.each([
    ['another server', 'https://elsewhere.example.com/acme/issues/12?event='],
    ['another port', 'http://127.0.0.1:1/acme/issues/12?event='],
  ])('a link to %s is refused, nothing requested', async (_name, link) => {
    const mock = start()
    const result = await event(['view', `${link}${ID}`, '--json'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('errilo-cli is configured for')
    expect(result.stdout).toBe('')
    expect(mock.requests).toEqual([])
    expect(result.stderr).not.toContain(TOKEN)
  })

  test('the token is in no output, with debug logs, on success and on errors', async () => {
    start()
    for (const args of [
      ['view', ID, '--json'],
      ['view', ID],
      ['view', EXPIRED],
      ['view', '9f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'],
      ['view', `${errilo?.url}/acme/issues/12?event=${ID}`],
    ]) {
      const result = await runCli(['--log-level', 'debug', 'event', ...args], {
        env: {
          SENTRY_URL: errilo?.url,
          SENTRY_AUTH_TOKEN: TOKEN,
          SENTRY_ORG: 'acme',
          SENTRY_PROJECT: 'web',
        },
      })
      expect(result.stderr).toContain('GET /api/v1/')
      expect(result.stdout + result.stderr).not.toContain(TOKEN)
    }
  })

  test('an error that echoes the token does not show it', async () => {
    errilo = startMockErrilo({ failWith: { status: 403, detail: `forbidden for ${TOKEN}` } })
    const result = await event(['view', ID, '--json'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('********')
    expect(result.stdout + result.stderr).not.toContain(TOKEN)
  })
})

describe('event and the older syntax', () => {
  test('v3 `events list` names its v4 equivalent, which is not covered', async () => {
    const result = await runCli(['events', 'list'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("its v4 equivalent is 'sentry event list'")
    expect(result.stderr).toContain('not covered by errilo-cli yet')
  })

  test('v3 `send-envelope` still names `sentry event send --raw`', async () => {
    const result = await runCli(['send-envelope', 'file'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("'sentry event send --raw'")
  })

  test('`events` alone and `send-event` are not mistaken for the v3 `events list`', async () => {
    const events = await runCli(['events'])
    expect(events.code).toBe(2)
    expect(events.stderr).toContain("did you mean 'event'")
    const sendEvent = await runCli(['send-event'])
    expect(sendEvent.code).toBe(2)
    expect(sendEvent.stderr).toContain('does not cover yet')
  })
})
