import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './helpers.ts'

const TOKEN = 'sntrys_eyJpYXQiOjE3MDAwMDAwMDAsInVybCI6Imh0dHBzOi8vYXBwLmVycmlsby5jb20ifQ_secret'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-info-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const info = (argv: string[], env: Record<string, string> = {}) =>
  runCli(['info', ...argv], { env, cwd: dir, homeDir: dir })

describe('info', () => {
  test('prints each value with its source', async () => {
    const result = await info([], {
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    })
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(
      [
        'URL:          https://app.errilo.com (default)',
        'Organization: acme (SENTRY_ORG)',
        'Project:      web (SENTRY_PROJECT)',
        'Auth token:   ******** (SENTRY_AUTH_TOKEN)',
        '',
      ].join('\n'),
    )
  })

  test('never prints the token, not even in part, at any log level', async () => {
    const result = await info(['--log-level', 'trace'], {
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    })
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(TOKEN.slice(0, 8))
      expect(output).not.toContain(TOKEN.slice(-4))
    }
  })

  test('names the file a value comes from', async () => {
    writeFileSync(join(dir, '.sentryclirc'), '[defaults]\norg = acme\n')
    const result = await info(['--no-defaults'])
    expect(result.stdout).toContain(`Organization: acme (${join(dir, '.sentryclirc')})`)
  })

  test('--org and --project are global options', async () => {
    const result = await info(['--org', 'acme', '--project', 'web'], { SENTRY_AUTH_TOKEN: TOKEN })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Organization: acme (--org)')
    expect(result.stdout).toContain('Project:      web (--project)')
  })

  test('exits with 1 and names what is missing', async () => {
    const result = await info([])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('Auth token:   (not set)')
    expect(result.stderr).toBe(
      'error: missing auth token (SENTRY_AUTH_TOKEN), organization (SENTRY_ORG), project (SENTRY_PROJECT)\n',
    )
  })

  test('--no-defaults only requires the token', async () => {
    expect((await info(['--no-defaults'], { SENTRY_AUTH_TOKEN: TOKEN })).code).toBe(0)
    expect((await info(['--no-defaults'])).code).toBe(1)
  })

  test('an invalid URL exits with 1', async () => {
    const result = await info([], { SENTRY_URL: 'nope' })
    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr: "error: invalid URL 'nope' (SENTRY_URL)\n",
    })
  })

  test('rejects unknown arguments', async () => {
    expect((await info(['--json'])).code).toBe(2)
  })

  test('help does not read the configuration', async () => {
    const result = await runCli(['help'], { env: { SENTRY_URL: 'nope' } })
    expect(result.code).toBe(0)
  })
})
