import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { distance } from '../src/compat.ts'
import { runCli } from './helpers.ts'
import { startMockErrilo } from './mock-errilo.ts'

let errilo: ReturnType<typeof startMockErrilo>

beforeEach(() => {
  errilo = startMockErrilo()
})
afterEach(() => errilo.stop())

const cli = (args: string[]) =>
  runCli(args, {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: 'errilo_token_for_tests_0123456789',
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    },
  })

const DOCS = 'docs/differences-from-sentry-cli.md'

describe('Sentry CLI v3 syntax', () => {
  test('releases new 1.0: an error that gives the v4 command, and nothing is run', async () => {
    const result = await cli(['releases', 'new', '1.0'])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(
      "error: 'releases new' is the Sentry CLI v3 syntax: run: errilo-cli release create 1.0\n",
    )
    expect(errilo.requests).toHaveLength(0)
  })

  test.each([
    [
      ['releases', 'finalize', '1.0', '--url', 'https://x y'],
      "run: errilo-cli release finalize 1.0 --url 'https://x y'\n",
    ],
    [
      ['releases', 'set-commits', '1.0', '--auto'],
      'run: errilo-cli release set-commits 1.0 --auto',
    ],
    [['releases', 'info', '1.0'], 'run: errilo-cli release view 1.0'],
    [['releases', 'propose-version'], 'run: errilo-cli release propose-version'],
    [['releases'], "Sentry CLI v4 and errilo-cli use 'release'"],
    [
      ['releases', 'deploys', '1.0', 'new', '-e', 'prod'],
      "with errilo-cli: 'errilo-cli release deploy <version> <environment> [name]",
    ],
    [['deploys', 'new', '-e', 'prod'], "'errilo-cli release deploy <version> <environment> [name]"],
    [
      ['upload-dif', '.'],
      "its v4 equivalent is 'sentry debug-files upload', not covered by errilo-cli yet",
    ],
    [['login'], "'login' is the Sentry CLI v3 syntax: run: errilo-cli auth login"],
    [['organizations', 'list'], "its v4 equivalent is 'sentry org'"],
    [
      ['releases', 'files', '1.0', 'upload-sourcemaps', '.'],
      "with errilo-cli: 'errilo-cli sourcemap upload <directory> --release <version>'",
    ],
  ])('%p', async (args, message) => {
    const result = await cli(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(errilo.requests).toHaveLength(0)
  })

  test('the value of an unknown option is never shown, whatever the command', async () => {
    const before = [
      ...['release', 'sourcemap', 'event', 'auth', 'deploy', 'deps', 'info', 'help'].map((name) => [
        name,
      ]),
      ...['ship', 'run', 'context', 'curl', 'doctor', 'dev', 'ingest', 'scrub'].map((name) => [
        name,
      ]),
      ['release', 'create'],
      ['sourcemap', 'upload'],
      ['deps', 'upload'],
      ['dev', '--'],
      ['doctor', '--'],
      ['deps', 'upload', '--'],
      [],
    ]
    for (const words of before) {
      for (const option of ['--token=hunter2', '-phunter2']) {
        const result = await cli([...words, option])
        expect([words, result.code]).toEqual([words, 2])
        expect(result.stdout + result.stderr).not.toContain('hunter2')
      }
    }
  })

  test('a token passed the v3 way is never shown back', async () => {
    const secret = 'sntrys_SECRET_TOKEN_VALUE'
    for (const args of [
      ['releases', 'new', '1.0', '--auth-token', secret, '--finalize'],
      ['releases', 'new', '1.0', `--auth-token=${secret}`],
      ['releases', 'info', '1.0', '--api-key', secret],
      ['releases', 'info', '1.0', `--api_key=${secret}`],
      ['releases', 'info', '1.0', '--stripe-key', secret],
      ['releases', 'info', '1.0', '--sort-key', '--auth-token', secret],
      ['release', 'info', '1.0', '--auth-token', secret],
    ]) {
      const result = await cli(args)
      expect(result.code).toBe(2)
      expect(result.stderr).not.toContain(secret)
      expect(result.stderr).toContain('set SENTRY_AUTH_TOKEN')
    }
    const result = await cli(['releases', 'new', '1.0', '--auth-token', secret, '--finalize'])
    expect(result.stderr).toContain('run: errilo-cli release create 1.0 --finalize;')
    const author = await cli(['releases', 'new', '1.0', '--author', 'Dev One'])
    expect(author.stderr).toContain("run: errilo-cli release create 1.0 --author 'Dev One'\n")
  })

  test('release info does not exist in v4: the message names release view', async () => {
    const result = await cli(['release', 'info', '1.0'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      "'release info' does not exist in Sentry CLI v4 ('releases info' in v3): run: errilo-cli release view 1.0",
    )
  })

  test('sourcemaps explain: removed in v4', async () => {
    const result = await cli(['sourcemaps', 'explain', 'abc'])
    expect(result.stderr).toContain("its v4 equivalent 'sentry sourcemap resolve' is not covered")
  })
})

describe('aliases that Sentry CLI v4 itself accepts', () => {
  test('release new runs release create', async () => {
    const result = await cli(['release', 'new', '1.0'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Created release 1.0 for web')
    expect(errilo.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /api/0/organizations/acme/releases/',
    ])
  })
})

describe('Sentry CLI v4 commands not covered', () => {
  test.each([
    [['issue', 'list'], "'issue' is a Sentry CLI command that errilo-cli does not cover yet"],
    [['debug-files', 'upload', '.'], "'debug-files' is a Sentry CLI command"],
    [
      ['release', 'list'],
      "'release list' is a Sentry CLI command that errilo-cli does not cover yet",
    ],
    [['release', 'archive', '1.0'], "'release archive' is a Sentry CLI command"],
    [['sourcemap', 'resolve', '.'], "'sourcemap resolve' is a Sentry CLI command"],
  ])('%p', async (args, message) => {
    const result = await cli(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(result.stderr).toContain(DOCS)
    expect(errilo.requests).toHaveLength(0)
  })
})

describe('typos', () => {
  test.each([
    [['releasse', 'create', '1.0'], "unknown command 'releasse', did you mean 'release'?"],
    [['sourcemap', 'uplaod', '.'], "unknown subcommand 'sourcemap uplaod', did you mean 'upload'?"],
    [['release', 'fianlize', '1.0'], "did you mean 'finalize'?"],
    [['sourcemapps', 'upload'], "did you mean 'sourcemaps'?"],
  ])('%p', async (args, message) => {
    const result = await cli(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test('nothing close: no suggestion', async () => {
    const result = await cli(['zzz'])
    expect(result.stderr).toContain("error: unknown command 'zzz'\n")
  })

  test('distance counts a transposition as one edit', () => {
    expect(distance('uplaod', 'upload')).toBe(1)
    expect(distance('release', 'release')).toBe(0)
    expect(distance('', 'abc')).toBe(3)
    expect(distance('info', 'inject')).toBe(4)
  })
})
