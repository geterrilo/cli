import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialsPath } from '../src/credentials.ts'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const LOGIN_TOKEN = 'errilo_device.TOKEN_FROM_LOGIN'
const ENV_TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const POSIX = process.platform !== 'win32'

let home: string
let errilo: ReturnType<typeof startMockErrilo> | undefined
let waits: number[]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'errilo-cli-auth-'))
  waits = []
})
afterEach(() => {
  errilo?.stop()
  errilo = undefined
  rmSync(home, { recursive: true, force: true })
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

/** A home of its own, the credentials in a file (never the keychain of the machine running the tests). */
const baseEnv = () => ({
  ERRILO_CREDENTIALS_STORE: 'file',
  XDG_CONFIG_HOME: join(home, '.config'),
  APPDATA: join(home, 'AppData'),
  CI: 'true',
})

const cli = (args: string[], env: Record<string, string> = {}, line = '') =>
  runCli(args, {
    cwd: home,
    homeDir: home,
    env: { ...baseEnv(), ...env },
    sleep: async (ms) => {
      waits.push(ms)
    },
    readLine: async () => line,
  })

const path = () => credentialsPath(baseEnv(), home)

describe('auth login', () => {
  test('device flow: the code and the link, the waits asked by Errilo, the token kept, info shows the user', async () => {
    const mock = start({ device: { steps: ['pending', 'slow_down', 'pending', 'approved'] } })
    const result = await cli(['auth', 'login', '--url', mock.url])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain(
      `To log in, open ${mock.url}/device and enter the code BCDF-GHJK`,
    )
    expect(result.stderr).toContain(`or open ${mock.url}/device?code=BCDFGHJK`)
    expect(result.stdout).toBe(
      `Logged in to ${mock.url} as ada@example.com. Token saved in ${path()}.\n`,
    )
    // 5 s, then 5 s more after slow_down.
    expect(waits).toEqual([5000, 5000, 10_000, 10_000])
    const [begin, ...polls] = mock.requests.filter((request) => request.path.startsWith('/oauth/'))
    expect(begin?.json).toEqual({
      client_id: 'errilo-cli',
      scope: 'project:releases project:read issues:read',
    })
    expect(polls[0]?.json).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'errilo_odc_DEVICE_CODE_SECRET',
      client_id: 'errilo-cli',
    })
    if (POSIX) expect(statSync(path()).mode & 0o777).toBe(0o600)

    // The Errilo of the login is the one used when none is configured.
    const info = await cli(['info', '--no-defaults'])
    expect(info.stdout).toContain(`URL:          ${mock.url} (errilo-cli auth login)`)
    expect(info.stdout).toContain(`Auth token:   ******** (${path()})`)
    expect(info.stdout).toContain('User:         ada@example.com (errilo-cli auth login)')

    // And the commands send its token.
    await cli(['release', 'create', 'acme/1.0.0', '--project', 'web'])
    expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${LOGIN_TOKEN}`)
  })

  test('as in Sentry CLI v4: the login comes before SENTRY_AUTH_TOKEN, unless SENTRY_FORCE_ENV_TOKEN', async () => {
    const mock = start()
    await cli(['auth', 'login', '--url', mock.url])
    const env = { SENTRY_URL: mock.url, SENTRY_AUTH_TOKEN: ENV_TOKEN }
    await cli(['release', 'create', 'acme/1.0.0', '-p', 'web'], env)
    expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${LOGIN_TOKEN}`)
    await cli(['release', 'create', 'acme/1.0.1', '-p', 'web'], {
      ...env,
      SENTRY_FORCE_ENV_TOKEN: '1',
    })
    expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${ENV_TOKEN}`)
  })

  test('--token: an existing token, checked by Errilo, or read from the input with -', async () => {
    const mock = start()
    const given = await cli(['auth', 'login', '--url', mock.url, '--token', 'errilo_given.TOKEN'])
    expect(given.code).toBe(0)
    expect(given.stdout).toContain('as ada@example.com')
    expect(JSON.parse(readFileSync(path(), 'utf8')).logins[mock.url].token).toBe(
      'errilo_given.TOKEN',
    )
    const typed = await cli(
      ['auth', 'login', '--url', mock.url, '--token', '-', '--json'],
      {},
      '  errilo_typed.TOKEN  ',
    )
    expect(typed.stderr).toContain(`Paste an access token of ${mock.url}`)
    expect(JSON.parse(typed.stdout)).toEqual({
      url: mock.url,
      user: 'ada@example.com',
      storage: 'file',
    })
    expect(JSON.parse(readFileSync(path(), 'utf8')).logins[mock.url].token).toBe(
      'errilo_typed.TOKEN',
    )
  })

  test('a token Errilo refuses is not kept', async () => {
    const mock = start({ rejectToken: true })
    const result = await cli(['auth', 'login', '--url', mock.url, '--token', 'errilo_wrong.TOKEN'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo refused this token')
    expect(existsSync(path())).toBe(false)
  })

  test('denied, expired, throttled, timeout', async () => {
    let mock = start({ device: { steps: ['pending', 'denied'] } })
    expect((await cli(['auth', 'login', '--url', mock.url])).stderr).toContain(
      'the login was denied in the browser',
    )
    mock.stop()
    mock = start({ device: { steps: ['expired'] } })
    expect((await cli(['auth', 'login', '--url', mock.url])).stderr).toContain('the code expired')
    mock.stop()
    mock = start({ device: { steps: ['throttled', 'approved'] } })
    waits = []
    expect((await cli(['auth', 'login', '--url', mock.url])).code).toBe(0)
    expect(waits).toEqual([5000, 7000])
    mock.stop()
    mock = start({ device: { steps: ['pending'] } })
    rmSync(path())
    const timeout = await cli(['auth', 'login', '--url', mock.url, '--timeout', '12'])
    expect(timeout.stderr).toContain('no approval within 12 seconds')
    expect(existsSync(path())).toBe(false)
  })

  test('scopes: --scope, --read-only, unknown ones refused', async () => {
    const mock = start()
    await cli([
      'auth',
      'login',
      '--url',
      mock.url,
      '--scope',
      'project:read,issues:write',
      '-s',
      'org:read',
    ])
    expect(
      mock.requests.find((request) => request.path === '/oauth/device_authorization')?.json,
    ).toMatchObject({
      scope: 'project:read issues:write org:read',
    })
    await cli(['auth', 'login', '--url', mock.url, '--read-only'])
    expect(
      mock.requests.filter((request) => request.path === '/oauth/device_authorization').at(-1)
        ?.json,
    ).toMatchObject({
      scope: 'org:read project:read issues:read',
    })
    const unknown = await cli(['auth', 'login', '--url', mock.url, '--scope', 'event:write'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain("unknown scope 'event:write'")
  })

  test('never in clear text to another machine; the origin of the URL is said', async () => {
    const result = await cli(['auth', 'login', '--url', 'http://errilo.example.com'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('is not https: logging in would send the token in clear text')
    const mock = start()
    const fromEnv = await cli(['auth', 'login'], { SENTRY_URL: mock.url })
    expect(fromEnv.stderr).toContain(`Logging in to ${mock.url} (from SENTRY_URL)`)
  })

  test('the text of the server never takes a line of its own', async () => {
    const mock = start({ device: { steps: ['expired'] } })
    const result = await cli(['auth', 'login', '--url', mock.url])
    expect(result.stderr.split('\n').filter((line) => line.startsWith('error:'))).toHaveLength(1)
  })

  test.each([
    [['auth', 'login', 'ada@example.com'], 'auth login <email> is not supported'],
    [['auth', 'login', '--url', 'ftp://x'], "invalid --url 'ftp://x'"],
    [['auth', 'login', '--timeout', 'soon'], "invalid --timeout 'soon'"],
    [['auth', 'login', '--fields', 'url'], '--fields is not supported'],
    [['auth'], 'auth needs a subcommand'],
    [['auth', 'whoami'], 'auth whoami'],
    [['login'], "'login' is the Sentry CLI v3 syntax: run: errilo-cli auth login"],
  ])('%p', async (args, message) => {
    start()
    const result = await cli(args as string[])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })
})

describe('auth logout', () => {
  test('revokes the token on Errilo, then forgets it', async () => {
    const mock = start()
    await cli(['auth', 'login', '--url', mock.url])
    const result = await cli(['auth', 'logout'])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`Logged out of ${mock.url}: the token is revoked and forgotten.\n`)
    expect(mock.revoked.has(LOGIN_TOKEN)).toBe(true)
    expect(mock.requests.find((request) => request.path === '/oauth/revoke')?.json).toEqual({
      token: LOGIN_TOKEN,
      client_id: 'errilo-cli',
    })
    expect(existsSync(path())).toBe(false)
    expect((await cli(['info', '--no-defaults'], { SENTRY_URL: mock.url })).stdout).toContain(
      'Auth token:   (not set)',
    )
    expect((await cli(['auth', 'logout'], { SENTRY_URL: mock.url })).stdout).toContain(
      'nothing to do',
    )
  })

  test('a token Errilo did not revoke is kept; --local forgets it without revoking', async () => {
    const mock = start({ device: { revokeStatus: 503 } })
    await cli(['auth', 'login', '--url', mock.url])
    const failed = await cli(['auth', 'logout'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('did not revoke the token (HTTP 503): it is kept')
    expect(existsSync(path())).toBe(true)
    const local = await cli(['auth', 'logout', '--local'])
    expect(local.stdout).toContain(
      'The token was not revoked: if it is still valid, revoke it in Errilo',
    )
    expect(existsSync(path())).toBe(false)
  })

  test('<account> and all; --json', async () => {
    const one = start()
    const two = startMockErrilo()
    try {
      await cli(['auth', 'login', '--url', one.url])
      await cli(['auth', 'login', '--url', two.url])
      const byEmail = await cli(['auth', 'logout', 'ada@example.com', '--url', one.url, '--json'])
      expect(JSON.parse(byEmail.stdout)).toEqual({ loggedOut: [{ url: one.url, revoked: true }] })
      const all = await cli(['auth', 'logout', 'all'])
      expect(all.stdout).toContain(`Logged out of ${two.url}`)
      expect(two.revoked.has(LOGIN_TOKEN)).toBe(true)
      expect((await cli(['auth', 'logout', 'bob@example.com'])).stderr).toContain(
        'no login of errilo-cli matches',
      )
    } finally {
      two.stop()
    }
  })
})

describe('forbidden cases', () => {
  test('the token of a login is never sent to another server than its own', async () => {
    const mock = start()
    const other = startMockErrilo()
    try {
      await cli(['auth', 'login', '--url', mock.url])
      const result = await cli(['release', 'create', 'acme/1.0.0', '-p', 'web'], {
        SENTRY_URL: other.url,
      })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('missing auth token')
      expect(other.requests).toHaveLength(0)
    } finally {
      other.stop()
    }
  })

  test('a login link outside the Errilo is refused, and the code is never asked for', async () => {
    const mock = start({ device: { verificationUri: 'https://evil.example/device' } })
    const result = await cli(['auth', 'login', '--url', mock.url])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`login link outside ${mock.url}: refused`)
    expect(result.stderr).not.toContain('evil.example/device and enter')
    expect(mock.requests.some((request) => request.path === '/oauth/token')).toBe(false)
  })

  test('tokens and device codes never appear, even in debug or on errors', async () => {
    const mock = start({ device: { steps: ['pending', 'approved'] } })
    const outputs = [
      await cli(['--log-level', 'debug', 'auth', 'login', '--url', mock.url]),
      await cli(['--log-level', 'debug', 'info', '--no-defaults']),
      await cli(['--log-level', 'debug', 'release', 'create', 'acme/1.0.0', '-p', 'web']),
      await cli([
        '--log-level',
        'debug',
        'auth',
        'login',
        '--url',
        mock.url,
        '--token',
        'errilo_pasted.TOKEN_FROM_LOGIN',
      ]),
      await cli(['--log-level', 'debug', 'auth', 'logout']),
    ]
    mock.stop()
    const refused = start({ rejectToken: true })
    outputs.push(
      await cli(
        ['--log-level', 'debug', 'auth', 'login', '--url', refused.url, '--token', '-'],
        {},
        'errilo_refused.TOKEN_FROM_LOGIN',
      ),
    )
    for (const output of outputs) {
      expect(output.stdout + output.stderr).not.toContain('TOKEN_FROM_LOGIN')
      expect(output.stdout + output.stderr).not.toContain('DEVICE_CODE_SECRET')
    }
  })

  test('a credentials file that cannot be read never stops auth login, which writes it again', async () => {
    const mock = start()
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(path(), '..'), { recursive: true })
    writeFileSync(path(), 'not json', { mode: 0o600 })
    expect((await cli(['info', '--no-defaults'])).stderr).toContain(
      'is not a credentials file of errilo-cli',
    )
    expect((await cli(['auth', 'login', '--url', mock.url])).code).toBe(0)
    expect((await cli(['info', '--no-defaults'])).stdout).toContain('User:         ada@example.com')
    if (POSIX) {
      chmodSync(path(), 0o644)
      expect((await cli(['auth', 'login', '--url', mock.url])).code).toBe(0)
      expect(statSync(path()).mode & 0o777).toBe(0o600)
    }
  })

  test.skipIf(process.platform !== 'linux' || !process.env.CI)(
    'without a keychain (CI), the token goes to the file',
    async () => {
      const mock = start()
      const result = await cli(['auth', 'login', '--url', mock.url, '--json'], {
        ERRILO_CREDENTIALS_STORE: '',
      })
      expect(JSON.parse(result.stdout)).toMatchObject({ storage: 'file' })
      expect(statSync(path()).mode & 0o777).toBe(0o600)
    },
  )

  test.skipIf(!POSIX)(
    'a credentials file other users can read stops every command that reads the configuration',
    async () => {
      const mock = start()
      await cli(['auth', 'login', '--url', mock.url])
      chmodSync(path(), 0o644)
      const result = await cli(['info', '--no-defaults'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('can be read by other users')
      expect(result.stdout).not.toContain('TOKEN_FROM_LOGIN')
      expect((await cli(['--version'])).code).toBe(0)
    },
  )

  test('nothing is requested anywhere but the Errilo of the login', async () => {
    const mock = start()
    await cli(['auth', 'login', '--url', mock.url])
    await cli(['auth', 'logout'])
    expect(mock.requests.map((request) => request.path)).toEqual([
      '/oauth/device_authorization',
      '/oauth/token',
      '/oauth/token',
      '/api/v1/auth/me',
      '/oauth/revoke',
    ])
  })
})
