import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { scrubEventPayload, scrubFeedbackPayload } from '@errilo/scrub'
import packageJson from '../package.json' with { type: 'json' }
import { credentialsPath } from '../src/credentials.ts'
import { diffScrubbed } from '../src/scrub/diff.ts'
import { runCli } from './helpers.ts'

const EVENT = {
  event_id: '0f1e2d3c4b5a496887786950a4b3c2d1',
  release: '1.2.3.4',
  message: 'Payment failed for jane@example.com',
  request: {
    url: 'https://shop.example/pay?token=tok-abc&step=2',
    headers: { Authorization: 'Bearer tok-abc', Accept: 'text/html' },
  },
  user: { id: '42', ip_address: '203.0.113.9' },
  extra: { password: 'hunter2', attempts: 3, 'jane@example.com': 'x', list: ['a', '10.0.0.1'] },
}
const SECRETS = ['jane@example.com', 'tok-abc', 'hunter2', '10.0.0.1']
const FEEDBACK = {
  type: 'feedback',
  contexts: {
    feedback: { message: 'write to bob@example.com', contact_email: 'jane@example.com' },
  },
}

const envelope = (...items: [type: string, payload: unknown, withLength?: boolean][]) =>
  [
    '{"event_id":"0f1e2d3c4b5a496887786950a4b3c2d1"}',
    ...items.flatMap(([type, payload, withLength]) => {
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
      const length = withLength ? { length: Buffer.byteLength(body) } : {}
      return [JSON.stringify({ type, ...length }), body]
    }),
  ].join('\n')

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'errilo-scrub-'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function write(content: string | Uint8Array, name = 'event.json'): string {
  writeFileSync(join(directory, name), content)
  return name
}

const scrub = (...args: string[]) => runCli(['scrub', ...args], { cwd: directory })

describe('scrub', () => {
  test('lists what is filtered, without showing the values, and changes nothing', async () => {
    const content = JSON.stringify(EVENT)
    const { code, stdout, stderr } = await scrub('--dry-run', write(content))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(stdout.split('\n').map((line) => line.trim().replace(/ {2,}/, '  '))).toEqual([
      'event: 6 changes',
      '',
      'message  Payment failed for [Filtered]',
      'request.url  https://shop.example/pay?token=[Filtered]&step=2',
      'request.headers.Authorization  [Filtered]',
      'extra.password  [Filtered]',
      'extra["[Filtered]"] (name)  [Filtered]',
      'extra.list[1]  [Filtered]',
      '',
      `Rules: @errilo/scrub ${packageJson.dependencies['@errilo/scrub']}, the ones of Errilo's ingestion. Nothing was sent.`,
      '',
    ])
    for (const secret of SECRETS) expect(stdout).not.toContain(secret)
    expect(readFileSync(join(directory, 'event.json'), 'utf8')).toBe(content)
  })

  test('--show-values adds each value before filtering', async () => {
    const { stdout } = await scrub('-n', write(JSON.stringify(EVENT)), '--show-values')
    expect(stdout).toContain('was: Payment failed for jane@example.com')
    expect(stdout).toContain('was: hunter2')
  })

  test('--json prints exactly what ingestion stores', async () => {
    const { code, stdout } = await scrub('--dry-run', '--json', write(JSON.stringify(EVENT)))
    expect(code).toBe(0)
    // Written out, not computed: the text Errilo's ingestion gives for this event.
    expect(stdout).toBe(
      '{"event_id":"0f1e2d3c4b5a496887786950a4b3c2d1","release":"1.2.3.4","message":"Payment failed for [Filtered]","request":{"url":"https://shop.example/pay?token=[Filtered]&step=2","headers":{"Authorization":"[Filtered]","Accept":"text/html"}},"user":{"id":"42","ip_address":"203.0.113.9"},"extra":{"password":"[Filtered]","attempts":3,"[Filtered]":"x","list":["a","[Filtered]"]}}\n',
    )
  })

  test('--truncate-ip truncates the address of the user', async () => {
    const { stdout } = await scrub('--json', '--truncate-ip', write(JSON.stringify(EVENT)))
    expect(stdout).toBe(`${scrubEventPayload(EVENT, { truncateIp: true }).json}\n`)
    expect(JSON.parse(stdout).user.ip_address).toBe('203.0.113.0')
  })

  test('reads every event and feedback of an envelope, plain or gzip', async () => {
    const text = envelope(
      ['event', EVENT, true],
      ['attachment', 'line 1'],
      ['feedback', FEEDBACK],
      ['session', { sid: 'x' }],
    )
    const expected = `${scrubEventPayload(EVENT).json}\n${scrubFeedbackPayload(FEEDBACK).json}\n`
    for (const content of [text, gzipSync(text)]) {
      const { code, stdout, stderr } = await scrub('--json', write(content))
      expect({ code, stdout }).toEqual({ code: 0, stdout: expected })
      expect(stderr).toContain('not shown: attachment, session')
    }
  })

  test('keeps the contact details of a feedback, alone or in an envelope', async () => {
    const { feedback } = FEEDBACK.contexts
    // The kept fields come back at the end: whatever their order, they are not a change.
    const reordered = {
      contact_email: feedback.contact_email,
      name: 'Jane',
      message: feedback.message,
    }
    for (const content of [
      JSON.stringify(FEEDBACK),
      JSON.stringify({ type: 'feedback', contexts: { feedback: reordered } }),
      envelope(['feedback', { contexts: { feedback: reordered } }]),
    ]) {
      const { stdout } = await scrub(write(content))
      expect(stdout).toContain('feedback: 1 change\n')
      expect(stdout).toContain('contexts.feedback.message')
      expect(stdout).not.toContain('Truncated')
    }
    const { stdout } = await scrub(write(JSON.stringify(FEEDBACK)))
    expect(stdout).toContain('contexts.feedback.message  write to [Filtered]')
  })

  test('reads the file that > writes in Windows PowerShell (UTF-16), and a byte order mark', async () => {
    const text = `﻿${JSON.stringify({ message: 'é jane@example.com' })}\r\n`
    for (const content of [Buffer.from(text, 'utf16le'), Buffer.from(text)]) {
      expect((await scrub('--json', write(content))).stdout).toBe('{"message":"é [Filtered]"}\n')
    }
  })

  test('says when there is nothing to filter', async () => {
    const { code, stdout } = await scrub(write('{"message":"plain"}'))
    expect(code).toBe(0)
    expect(stdout).toContain('event: nothing to filter\n')
  })

  test('replaces control characters and cuts long values around what was filtered', async () => {
    const event = {
      message: `${'x'.repeat(5000)} jane@example.com \u001b[31mred`,
      extra: { 'a\u001b]0;title\u0007': { password: '1' } },
    }
    const { stdout } = await scrub(write(JSON.stringify(event)), '--show-values')
    // oxlint-disable-next-line no-control-regex -- none may reach the terminal.
    expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    expect(stdout).toContain('x [Filtered] ?[31mred')
    for (const line of stdout.split('\n')) expect(line.length).toBeLessThan(420)
  })

  test('refuses what is not an event, without showing its content', async () => {
    mkdirSync(join(directory, 'folder'))
    const cases: [string, string][] = [
      [write('[{"password":"hunter2"}]', 'array.json'), 'not the JSON of an event'],
      [write('password=hunter2', 'text.txt'), 'not the JSON of an event'],
      [write('', 'empty.json'), 'not the JSON of an event'],
      [
        write(envelope(['session', {}]), 'session'),
        'no event nor feedback in this envelope, only: session',
      ],
      [write('{"type":"transaction","password":"hunter2"}', 'transaction.json'), 'a transaction'],
      [write(envelope(['event', 'hunter2']), 'broken'), 'the event of the envelope is not'],
      [write(new Uint8Array([0x1f, 0x8b, 1, 2, 3]), 'broken.gz'), 'gzip'],
      ['missing.json', 'cannot read missing.json (ENOENT)'],
      ['folder', 'cannot read folder'],
    ]
    for (const [file, message] of cases) {
      const { code, stdout, stderr } = await scrub('--dry-run', file)
      expect({ file, code, stdout }).toEqual({ file, code: 1, stdout: '' })
      expect(stderr).toContain(message)
      expect(stderr).not.toContain('hunter2')
    }
  })

  test('names the exact version of the rules', async () => {
    const version = packageJson.dependencies['@errilo/scrub']
    // A range would make the help and the result lie about the rules applied.
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect((await scrub('--help')).stdout).toContain(`@errilo/scrub ${version}\n`)
  })

  test('a wrong command line is a usage error', async () => {
    const file = write('{}')
    for (const args of [[], [file, file], ['--json', '--show-values', file], ['--unknown', file]]) {
      expect((await scrub(...args)).code).toBe(2)
    }
  })

  test('forbidden: makes no network request, and reads neither the configuration nor the login', async () => {
    const requests: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(request.url)
        return new Response('{}')
      },
    })
    const realFetch = globalThis.fetch
    globalThis.fetch = (() => {
      requests.push('fetch')
      throw new Error('no network')
    }) as unknown as typeof fetch
    try {
      // A configuration and a login that any command reading them refuses.
      write('[auth]\ntoken', '.sentryclirc')
      const env = {
        SENTRY_URL: server.url.href,
        SENTRY_AUTH_TOKEN: 'errilo_x',
        SENTRY_DSN: `http://key@127.0.0.1:${server.port}/1`,
        ERRILO_URL: 'not a url',
        ERRILO_CREDENTIALS_STORE: 'file',
        APPDATA: directory,
        XDG_CONFIG_HOME: directory,
      }
      mkdirSync(join(directory, 'errilo-cli'))
      write('broken', credentialsPath(env, directory).slice(directory.length + 1))
      expect((await runCli(['info'], { cwd: directory, homeDir: directory, env })).code).toBe(1)
      for (const options of [[], ['--json'], ['--show-values']]) {
        const { code } = await runCli(
          ['scrub', '--dry-run', write(JSON.stringify(EVENT)), ...options],
          { cwd: directory, homeDir: directory, env },
        )
        expect(code).toBe(0)
      }
    } finally {
      globalThis.fetch = realFetch
      await server.stop(true)
    }
    expect(requests).toEqual([])
  })

  test('reads the standard input', async () => {
    const cli = Bun.spawn(
      [process.execPath, join(import.meta.dirname, '..', 'src', 'main.ts'), 'scrub', '--json', '-'],
      { stdin: new Blob([JSON.stringify(EVENT)]), stdout: 'pipe', stderr: 'pipe' },
    )
    expect(await new Response(cli.stdout).text()).toBe(`${scrubEventPayload(EVENT).json}\n`)
    expect(await cli.exited).toBe(0)
  })
})

const paths = (event: Record<string, unknown>) =>
  diffScrubbed(event, scrubEventPayload(event).payload).map(({ path }) => path)

describe('diffScrubbed', () => {
  test('follows keys renamed by the scrubbing, whatever their order and collisions', () => {
    expect(
      paths({
        extra: { 2: 'a@b.fr', 'x@y.fr': { n: '1.2.3.4' }, 'z@y.fr': 1, ok: 1, 1: 'c', b: 'q@w.fr' },
      }),
    ).toEqual([
      'extra["2"]',
      'extra["[Filtered]"] (name)',
      'extra["[Filtered]"].n',
      'extra["[Filtered]#2"] (name)',
      'extra.b',
    ])
    expect(paths(JSON.parse('{"__proto__":{"token":"x"},"a":[[{"pin":1}]]}'))).toEqual([
      '__proto__.token',
      'a[0][0].pin',
    ])
  })

  test('says where a huge event is cut', () => {
    const wide = Object.fromEntries(Array.from({ length: 120_000 }, (_, index) => [`k${index}`, 1]))
    expect(paths({ list: Array.from({ length: 120_000 }, () => 1) })).toEqual(['list[99998...]'])
    expect(paths({ wide })).toEqual(['wide["[Truncated]"]'])
  })
})
