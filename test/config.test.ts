import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ConfigInput, DEFAULT_URL, parseIni, resolveConfig } from '../src/config.ts'

let root: string
let home: string
let project: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'errilo-cli-config-'))
  home = join(root, 'home')
  project = join(root, 'work', 'monorepo', 'packages', 'web')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function resolveIn(overrides: Partial<ConfigInput> = {}) {
  return resolveConfig({ flags: {}, env: {}, cwd: project, homeDir: home, ...overrides })
}

function value(setting: { value: string; source: string } | undefined) {
  return setting && { value: setting.value, source: setting.source }
}

describe('defaults', () => {
  test('nothing configured: Errilo URL, no token, org or project', () => {
    const config = resolveIn()
    expect(value(config.url)).toEqual({ value: DEFAULT_URL, source: 'default' })
    expect(config.authToken).toBeUndefined()
    expect(config.org).toBeUndefined()
    expect(config.project).toBeUndefined()
  })

  test('the default URL is never sentry.io', () => {
    expect(DEFAULT_URL).toBe('https://app.errilo.com')
  })
})

describe('environment variables', () => {
  test('reads the SENTRY_* variables of Sentry CLI v4', () => {
    const config = resolveIn({
      env: {
        SENTRY_URL: 'https://errilo.example.com/',
        SENTRY_AUTH_TOKEN: 'sntrys_token',
        SENTRY_ORG: 'acme',
        SENTRY_PROJECT: 'web',
      },
    })
    expect(value(config.url)).toEqual({ value: 'https://errilo.example.com', source: 'SENTRY_URL' })
    expect(value(config.authToken)).toEqual({ value: 'sntrys_token', source: 'SENTRY_AUTH_TOKEN' })
    expect(value(config.org)).toEqual({ value: 'acme', source: 'SENTRY_ORG' })
    expect(value(config.project)).toEqual({ value: 'web', source: 'SENTRY_PROJECT' })
  })

  test('SENTRY_HOST wins over SENTRY_URL, SENTRY_AUTH_TOKEN over SENTRY_TOKEN', () => {
    const config = resolveIn({
      env: {
        SENTRY_HOST: 'https://host.example.com',
        SENTRY_URL: 'https://url.example.com',
        SENTRY_AUTH_TOKEN: 'auth',
        SENTRY_TOKEN: 'legacy',
      },
    })
    expect(config.url.source).toBe('SENTRY_HOST')
    expect(config.authToken?.source).toBe('SENTRY_AUTH_TOKEN')
  })

  test('SENTRY_TOKEN is read when SENTRY_AUTH_TOKEN is not set', () => {
    expect(resolveIn({ env: { SENTRY_TOKEN: 'legacy' } }).authToken?.source).toBe('SENTRY_TOKEN')
  })

  test('ERRILO_* variables win over SENTRY_*', () => {
    const config = resolveIn({
      env: {
        ERRILO_URL: 'https://errilo.example.com',
        SENTRY_URL: 'https://sentry.example.com',
        ERRILO_AUTH_TOKEN: 'errilo',
        SENTRY_AUTH_TOKEN: 'sentry',
        ERRILO_ORG: 'errilo-org',
        SENTRY_ORG: 'sentry-org',
        ERRILO_PROJECT: 'errilo-project',
        SENTRY_PROJECT: 'sentry-project',
      },
    })
    expect(config.url.source).toBe('ERRILO_URL')
    expect(config.authToken?.value).toBe('errilo')
    expect(config.org?.value).toBe('errilo-org')
    expect(config.project?.value).toBe('errilo-project')
  })

  test('an empty variable counts as not set', () => {
    const config = resolveIn({ env: { ERRILO_ORG: '', SENTRY_ORG: 'acme' } })
    expect(config.org?.source).toBe('SENTRY_ORG')
  })
})

describe('command line', () => {
  test('--org and --project win over everything', () => {
    writeFileSync(
      join(project, '.sentryclirc'),
      '[defaults]\norg = file-org\nproject = file-project\n',
    )
    const config = resolveIn({
      flags: { org: 'flag-org', project: 'flag-project' },
      env: { ERRILO_ORG: 'env-org', ERRILO_PROJECT: 'env-project' },
    })
    expect(value(config.org)).toEqual({ value: 'flag-org', source: '--org' })
    expect(value(config.project)).toEqual({ value: 'flag-project', source: '--project' })
  })
})

describe('<org>/<project>', () => {
  test('SENTRY_PROJECT=org/project sets both, and wins over SENTRY_ORG', () => {
    const config = resolveIn({ env: { SENTRY_ORG: 'other', SENTRY_PROJECT: 'acme/web' } })
    expect(value(config.org)).toEqual({ value: 'acme', source: 'SENTRY_PROJECT' })
    expect(value(config.project)).toEqual({ value: 'web', source: 'SENTRY_PROJECT' })
  })

  test('--project org/project wins over SENTRY_ORG', () => {
    const config = resolveIn({ flags: { project: 'acme/web' }, env: { SENTRY_ORG: 'other' } })
    expect(config.org?.value).toBe('acme')
    expect(config.project?.value).toBe('web')
  })

  test('an organization with a higher priority is kept', () => {
    const config = resolveIn({ flags: { org: 'flag-org' }, env: { SENTRY_PROJECT: 'acme/web' } })
    expect(config.org?.value).toBe('flag-org')
    expect(config.project?.value).toBe('web')
  })

  test.each([['/web'], ['acme/']])('%s is invalid', (slug) => {
    expect(() => resolveIn({ env: { SENTRY_PROJECT: slug } })).toThrow('expected <org>/<project>')
  })
})

describe('.sentryclirc', () => {
  test('is read from the current directory', () => {
    writeFileSync(
      join(project, '.sentryclirc'),
      '[defaults]\nurl = https://errilo.example.com\norg = acme\nproject = web\n\n[auth]\ntoken = sntrys_file\n',
    )
    const config = resolveIn()
    const file = join(project, '.sentryclirc')
    expect(value(config.url)).toEqual({ value: 'https://errilo.example.com', source: file })
    expect(value(config.org)).toEqual({ value: 'acme', source: file })
    expect(value(config.project)).toEqual({ value: 'web', source: file })
    expect(value(config.authToken)).toEqual({ value: 'sntrys_file', source: file })
  })

  test('monorepo: the closest file wins, key by key, up to the root', () => {
    const monorepo = join(root, 'work', 'monorepo')
    writeFileSync(join(monorepo, '.sentryclirc'), '[defaults]\norg = acme\nproject = root\n')
    writeFileSync(join(project, '.sentryclirc'), '[defaults]\nproject = web\n')
    const config = resolveIn()
    expect(value(config.org)).toEqual({ value: 'acme', source: join(monorepo, '.sentryclirc') })
    expect(value(config.project)).toEqual({ value: 'web', source: join(project, '.sentryclirc') })
  })

  test('~/.sentryclirc is the last file read', () => {
    writeFileSync(
      join(home, '.sentryclirc'),
      '[defaults]\norg = home-org\n\n[auth]\ntoken = home\n',
    )
    writeFileSync(join(project, '.sentryclirc'), '[defaults]\norg = acme\n')
    const config = resolveIn()
    expect(config.org?.value).toBe('acme')
    expect(value(config.authToken)).toEqual({ value: 'home', source: join(home, '.sentryclirc') })
  })

  test('environment variables win over files', () => {
    writeFileSync(join(project, '.sentryclirc'), '[auth]\ntoken = file\n')
    expect(resolveIn({ env: { SENTRY_AUTH_TOKEN: 'env' } }).authToken?.value).toBe('env')
  })

  test('without any file, nothing is read', () => {
    expect(resolveIn().org).toBeUndefined()
  })
})

describe('URL', () => {
  test.each([['not a url'], ['ftp://errilo.example.com']])('rejects %p', (url) => {
    expect(() => resolveIn({ env: { SENTRY_URL: url } })).toThrow(
      `invalid URL '${url}' (SENTRY_URL)`,
    )
  })

  test('removes trailing slashes', () => {
    expect(resolveIn({ env: { SENTRY_URL: 'https://errilo.example.com/sub//' } }).url.value).toBe(
      'https://errilo.example.com/sub',
    )
  })
})

describe('parseIni', () => {
  test('sections, comments, quotes, case and unknown lines', () => {
    const values = parseIni(
      [
        '; comment',
        '# comment',
        'top = level',
        '[Defaults]',
        '  ORG = "acme"  ',
        "project='web'",
        'not a pair',
        '[auth]',
        'token = a=b',
        '',
      ].join('\r\n'),
    )
    expect([...values]).toEqual([
      ['top', 'level'],
      ['defaults.org', 'acme'],
      ['defaults.project', 'web'],
      ['auth.token', 'a=b'],
    ])
  })
})
