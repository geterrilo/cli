import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const FIXTURES = join(import.meta.dir, 'fixtures', 'deps')
const PUT_PATH = '/api/v1/organizations/acme/projects/web/releases/1.0.0/packages'

let errilo: ReturnType<typeof startMockErrilo>
const temporary: string[] = []

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

beforeEach(() => start())
afterEach(() => {
  errilo.stop()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** A new directory, removed after the test; `files` are written in it. */
function directory(files: Record<string, string> = {}): string {
  const path = mkdtempSync(join(tmpdir(), 'errilo-deps-'))
  temporary.push(path)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), content)
  }
  return path
}

/** A copy of a fixture directory. */
function copyFixture(name: string): string {
  const path = directory()
  cpSync(join(FIXTURES, name), path, { recursive: true })
  return path
}

const fixtureText = (name: string, file: string) => Bun.file(join(FIXTURES, name, file)).text()

const upload = (args: string[], env: Record<string, string> = {}, cwd?: string) =>
  runCli(['deps', 'upload', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
      ...env,
    },
    ...(cwd ? { cwd } : {}),
  })

type Sent = { ecosystem: string; name: string; version: string }[]

const sent = () => (errilo.requests[0] as { json: { packages: Sent } }).json.packages

const lines = (packages: Sent) =>
  packages.map((entry) => `${entry.ecosystem} ${entry.name} ${entry.version}`)

const NPM_COMPOSER = [
  'npm @scope/util 2.1.0',
  'npm devopt 0.4.0',
  'npm left-pad 1.1.0',
  'npm left-pad 1.3.0',
  'packagist monolog/monolog 3.5.0',
  'packagist symfony/console 6.4.1',
]

describe('deps upload: npm and Composer', () => {
  test('sends the production dependencies of public registries only', async () => {
    const result = await upload(['--dir', join(FIXTURES, 'npm-composer'), '--release', '1.0.0'])
    expect(result).toEqual({
      code: 0,
      stdout:
        "Sent 6 packages (npm 4, packagist 2) for release 1.0.0: Errilo stored 6 packages, release created, no runtime declared (Errilo's previous one is removed).\n" +
        'Left out: 2 development, 3 private (--include-private sends them), 2 local, 1 invalid\n',
      stderr: 'WARN 1 entry without a usable name or version left out\n',
    })
    expect(errilo.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `PUT ${PUT_PATH}`,
    ])
    expect(errilo.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`)
    expect(errilo.requests[0]?.json).toEqual({
      packages: [
        { ecosystem: 'npm', name: '@scope/util', version: '2.1.0', direct: true, via: [] },
        { ecosystem: 'npm', name: 'devopt', version: '0.4.0' },
        { ecosystem: 'npm', name: 'left-pad', version: '1.1.0' },
        { ecosystem: 'npm', name: 'left-pad', version: '1.3.0', direct: true, via: [] },
        { ecosystem: 'packagist', name: 'monolog/monolog', version: '3.5.0' },
        { ecosystem: 'packagist', name: 'symfony/console', version: '6.4.1' },
      ],
    })
  })

  test('--include-private also sends private registries and git dependencies, never local code', async () => {
    const result = await upload([
      '--dir',
      join(FIXTURES, 'npm-composer'),
      '--release',
      '1.0.0',
      '--include-private',
    ])
    expect(result.code).toBe(0)
    expect(lines(sent())).toEqual([
      'npm @scope/util 2.1.0',
      'npm devopt 0.4.0',
      'npm git-lib 3.0.0',
      'npm left-pad 1.1.0',
      'npm left-pad 1.3.0',
      'npm private-lib 1.0.0',
      'packagist acme/internal 1.2.0',
      'packagist monolog/monolog 3.5.0',
      'packagist symfony/console 6.4.1',
    ])
    expect(result.stdout).toContain('Left out: 2 development, 2 local, 1 invalid\n')
  })

  test('the directory defaults to the current one', async () => {
    const result = await upload(['--release', '1.0.0'], {}, join(FIXTURES, 'npm-composer'))
    expect(result.code).toBe(0)
    expect(lines(sent())).toEqual(NPM_COMPOSER)
  })

  test('lock files with no production dependency: nothing is sent, a warning, exit 0', async () => {
    const dir = directory({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'x' },
          'node_modules/vitest': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/vitest/-/vitest-1.0.0.tgz',
            dev: true,
          },
        },
      }),
    })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(0)
    expect(errilo.requests).toEqual([])
    expect(result.stderr).toBe(
      'WARN no production dependency found in package-lock.json; Yarn and npm workspaces are not followed\n',
    )
    expect(result.stdout).toBe(
      "Nothing sent for release 1.0.0: Errilo's list for it is unchanged.\nLeft out: 1 development\n",
    )
    const dry = await upload(['--dry-run', '--dir', dir, '--release', '1.0.0'])
    expect(dry.stderr).toContain('no production dependency found')
    expect(dry.stdout).toContain('Packages: 0')
  })

  test('a name with surrounding spaces is trimmed, not dropped', async () => {
    const dir = directory({
      'composer.lock': JSON.stringify({
        packages: [
          {
            name: ' acme/spaced ',
            version: '1.0.0',
            'notification-url': 'https://packagist.org/downloads/',
          },
        ],
      }),
    })
    await upload(['--dir', dir, '--release', '1.0.0'])
    expect(lines(sent())).toEqual(['packagist acme/spaced 1.0.0'])
  })

  test('a version Errilo would refuse is left out and counted', async () => {
    const dir = directory({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/odd': {
            version: 'not a version!',
            resolved: 'https://registry.npmjs.org/odd/-/odd-1.tgz',
          },
          'node_modules/fine': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/fine/-/fine-1.0.0.tgz',
          },
        },
      }),
    })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(lines(sent())).toEqual(['npm fine 1.0.0'])
    expect(result.stdout).toContain('Left out: 1 invalid')
    expect(result.stderr).toBe('WARN 1 entry without a usable name or version left out\n')
  })
})

describe('deps upload --dry-run', () => {
  test('sends no request and needs no token, no organization, no project', async () => {
    const result = await runCli(
      [
        'deps',
        'upload',
        '--dry-run',
        '--dir',
        join(FIXTURES, 'npm-composer'),
        '--release',
        '1.0.0',
      ],
      { env: { SENTRY_URL: errilo.url } },
    )
    expect(result).toEqual({
      code: 0,
      stdout: `${[
        'Release: 1.0.0',
        'Files read: package-lock.json, composer.lock',
        'Packages: 6 (npm 4, packagist 2)',
        ...NPM_COMPOSER.map((line) => `  ${line}`),
        'Left out: 2 development, 3 private (--include-private sends them), 2 local, 1 invalid',
        'Runtime: none',
        'Dry run: nothing was sent.',
      ].join('\n')}\n`,
      stderr: 'WARN 1 entry without a usable name or version left out\n',
    })
    expect(errilo.requests).toEqual([])
  })

  test('-n is the short form', async () => {
    const result = await upload(['-n', '--dir', join(FIXTURES, 'cargo'), '--release', 'r'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Dry run: nothing was sent.')
    expect(errilo.requests).toEqual([])
  })
})

const cargoLockOf = (names: string[]) =>
  `version = 3\n\n${names.map((name) => crate(name, name === 'serde' ? '1.0.193' : '1.0.0')).join('')}`

const crate = (name: string, version: string) =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n`

describe('deps upload: the format of each lock file', () => {
  const families = [
    {
      fixture: 'pnpm',
      files: 'pnpm-lock.yaml',
      expected: [
        'npm body-parser 1.20.1',
        'npm express 4.18.2',
        'npm loose-envify 1.4.0',
        'npm react 18.2.0',
        'npm react-dom 18.2.0',
      ],
      left: 'Left out: 2 development, 1 private (--include-private sends them)',
    },
    {
      fixture: 'yarn-v1',
      files: 'yarn.lock, package.json',
      expected: ['npm @babel/core 7.23.0', 'npm @babel/types 7.23.1', 'npm lodash 4.17.21'],
      left: 'Left out: 2 development',
    },
    {
      fixture: 'yarn-berry',
      files: 'yarn.lock, package.json',
      expected: ['npm ansi-styles 6.2.1', 'npm chalk 5.3.0', 'npm lodash 4.17.21'],
      left: 'Left out: 1 development, 1 private (--include-private sends them)',
    },
    {
      fixture: 'bun',
      files: 'bun.lock',
      expected: ['npm hono 4.0.1', 'npm nested 2.0.0', 'npm zod 3.22.4'],
      left: 'Left out: 2 development, 1 private (--include-private sends them), 1 local',
    },
    {
      fixture: 'poetry',
      files: 'poetry.lock',
      expected: ['pypi Charset_Normalizer 3.3.2', 'pypi requests 2.31.0'],
      left: 'Left out: 1 development, 1 private (--include-private sends them), 1 local',
    },
    {
      fixture: 'uv',
      files: 'uv.lock',
      expected: ['pypi certifi 2024.2.2', 'pypi httpx 0.27.0', 'pypi orjson 3.9.15'],
      left: 'Left out: 2 development, 1 private (--include-private sends them)',
    },
    {
      fixture: 'cargo',
      files: 'Cargo.lock, Cargo.toml',
      expected: [
        'crates.io cc 1.0.83',
        'crates.io serde 1.0.193',
        'crates.io serde_derive 1.0.193',
        'crates.io tokio 1.35.0',
        'crates.io winapi 0.3.9',
      ],
      left: 'Left out: 2 development, 1 private (--include-private sends them)',
    },
  ]

  for (const family of families) {
    test(`${family.fixture}: production kept, development and private left out`, async () => {
      const dry = await upload([
        '--dry-run',
        '--dir',
        join(FIXTURES, family.fixture),
        '--release',
        '1.0.0',
      ])
      expect(dry.code).toBe(0)
      expect(dry.stdout).toContain(`Files read: ${family.files}\n`)
      expect(dry.stdout).toContain(`${family.left}\n`)
      const result = await upload(['--dir', join(FIXTURES, family.fixture), '--release', '1.0.0'])
      expect(result.code).toBe(0)
      expect(result.stderr).toBe('')
      expect(lines(sent())).toEqual(family.expected)
    })
  }

  test('pnpm 11: only the project document of a multi-document lock file is read', async () => {
    // The first document pins pnpm itself (packageManagerDependencies): never the project's.
    const result = await upload(['--dir', join(FIXTURES, 'pnpm-documents'), '--release', '1.0.0'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(lines(sent())).toEqual([
      'npm @adonisjs/assembler 8.6.2',
      'npm @adonisjs/core 7.7.2',
      'npm pino-pretty 13.2.0',
      'npm typescript 6.0.3',
      'npm zod 4.6.7',
    ])
  })

  test('the local code is never sent, even with --include-private', async () => {
    for (const fixture of ['bun', 'poetry', 'cargo', 'yarn-berry', 'pnpm']) {
      errilo.requests.length = 0
      await upload(['--include-private', '--dir', join(FIXTURES, fixture), '--release', '1.0.0'])
      const all = lines(sent()).join('\n')
      expect(all).not.toContain('demo-lib')
      expect(all).not.toContain('local-lib')
      expect(all).not.toContain('ui-lib')
      expect(all).not.toMatch(/ demo /)
    }
  })

  test('--include-private sends the private packages of every format', async () => {
    const expected: Record<string, string> = {
      pnpm: 'npm private-git 1.0.0',
      'yarn-berry': 'npm internal 1.0.0',
      bun: 'npm private-pkg 2.0.0',
      poetry: 'pypi internal-lib 1.0.0',
      uv: 'pypi mylib 1.0.0',
      cargo: 'crates.io internal 0.1.0',
    }
    for (const [fixture, line] of Object.entries(expected)) {
      errilo.requests.length = 0
      await upload(['--include-private', '--dir', join(FIXTURES, fixture), '--release', '1.0.0'])
      expect(lines(sent())).toContain(line)
    }
  })

  test('yarn.lock without a package.json lists everything, with a warning', async () => {
    const dir = directory({ 'yarn.lock': await fixtureText('yarn-v1', 'yarn.lock') })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.stderr).toContain('WARN yarn.lock needs a package.json')
    expect(lines(sent())).toContain('npm jest 29.7.0')
  })

  test('Cargo.lock without a Cargo.toml lists everything, with a warning', async () => {
    const dir = directory({ 'Cargo.lock': await fixtureText('cargo', 'Cargo.lock') })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.stderr).toContain('WARN Cargo.lock needs a Cargo.toml')
    expect(lines(sent())).toContain('crates.io criterion 0.5.1')
  })

  test('poetry.lock that marks no development package lists everything, with a warning', async () => {
    const dir = directory({ 'poetry.lock': '[[package]]\nname = "requests"\nversion = "2.31.0"\n' })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.stderr).toContain('WARN poetry.lock does not mark development packages')
    expect(lines(sent())).toEqual(['pypi requests 2.31.0'])
  })

  test('Cargo workspace: the members decide, a member that is a link is not read', async () => {
    const outside = directory({
      'Cargo.toml': '[package]\nname = "evil"\n[dependencies]\nleaked-dep = "1"\n',
    })
    const dir = directory({
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/a/Cargo.toml':
        '[package]\nname = "a"\n[dependencies]\nserde = "1"\n[dev-dependencies]\ncriterion = "0.5"\n',
      'Cargo.lock': `version = 3\n\n[[package]]\nname = "a"\nversion = "0.1.0"\ndependencies = ["criterion", "serde"]\n\n${crate('criterion', '0.5.1')}${crate('leaked-dep', '1.0.0')}${crate('serde', '1.0.193')}`,
    })
    symlinkSync(outside, join(dir, 'crates', 'b'))
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(0)
    expect(lines(sent())).toEqual(['crates.io serde 1.0.193'])
    expect(result.stdout).toContain('Left out: 2 development')
  })
})

async function pnpmWith(
  files: Record<string, string>,
  env: Record<string, string> = {},
  args: string[] = [],
) {
  const dir = copyFixture('pnpm')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return await upload(['--dir', dir, '--release', '1.0.0', ...args], env)
}

const poetrySource = (name: string, type: string) =>
  `[[package]]\nname = "${name}"\nversion = "1.0.0"\ngroups = ["main"]\n[package.source]\ntype = "${type}"\nurl = "https://example.com/x"\n\n`

describe('deps upload: sources and members', () => {
  test('poetry sources file, url and directory are local; git and other registries are private', async () => {
    const dir = directory({
      'poetry.lock': ['file', 'url', 'directory', 'git', 'legacy']
        .map((type) => poetrySource(`from-${type}`, type))
        .join(''),
    })
    const result = await upload(['--dir', dir, '--release', '1.0.0', '--include-private'])
    expect(lines(sent())).toEqual(['pypi from-git 1.0.0', 'pypi from-legacy 1.0.0'])
    expect(result.stdout).toContain('3 local')
  })

  test('Cargo members: unsupported globs are skipped with a warning, a dot segment is normalised', async () => {
    const dir = directory({
      'Cargo.toml': '[workspace]\nmembers = ["crates/**", "a?/*", "x/*/y", "b/./*", "./c"]\n',
      'b/one/Cargo.toml': '[package]\nname = "one"\n[dependencies]\nserde = "1"\n',
      'c/Cargo.toml': '[package]\nname = "c"\n[dependencies]\nleaked = "1"\n',
      'Cargo.lock': cargoLockOf(['serde', 'leaked']),
    })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(0)
    for (const member of ['crates/**', 'a?/*', 'x/*/y']) {
      expect(result.stderr).toContain(
        `Cargo workspace member '${member}' skipped: only 'dir/*' patterns are supported`,
      )
    }
    expect(lines(sent())).toEqual(['crates.io leaked 1.0.0', 'crates.io serde 1.0.193'].toSorted())
  })
})

describe('deps upload: public, private and the registry settings of the directory', () => {
  const SECRET = 'SECRET_NPM_TOKEN_123'

  test('a private registry in .npmrc makes the packages that note no registry private', async () => {
    const npmrc = `registry=https://npm.internal.example/\n//npm.internal.example/:_authToken=${SECRET}\n`
    const result = await pnpmWith({ '.npmrc': npmrc })
    expect(result.code).toBe(0)
    expect(errilo.requests).toEqual([])
    expect(result.stderr).toBe(
      'WARN 5 packages of the lock files do not note their registry, and a private registry is configured in .npmrc: they count as private\n' +
        'WARN no public production dependency found in pnpm-lock.yaml; private packages are left out unless --include-private\n',
    )
    for (const text of [result.stdout, result.stderr]) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain('npm.internal.example')
    }
    expect(JSON.stringify(errilo.requests)).not.toContain(SECRET)
  })

  test('with --include-private they are sent', async () => {
    const result = await pnpmWith({ '.npmrc': 'registry=https://npm.internal.example/\n' }, {}, [
      '--include-private',
    ])
    expect(lines(sent())).toHaveLength(6)
    expect(result.stdout).not.toContain('npm.internal.example')
  })

  test('the public registry in .npmrc changes nothing', async () => {
    const result = await pnpmWith({ '.npmrc': 'registry=https://registry.npmjs.org/\n' })
    expect(lines(sent())).toHaveLength(5)
    expect(result.stderr).toBe('')
  })

  test('a private registry for one scope only makes that scope private', async () => {
    const dir = directory({
      'pnpm-lock.yaml': [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        "      '@acme/lib':",
        '        specifier: ^1.0.0',
        '        version: 1.0.0',
        '      plain:',
        '        specifier: ^2.0.0',
        '        version: 2.0.0',
        'packages:',
        "  '@acme/lib@1.0.0':",
        '    resolution: {integrity: sha512-AAAA}',
        '  plain@2.0.0:',
        '    resolution: {integrity: sha512-BBBB}',
        'snapshots:',
        "  '@acme/lib@1.0.0': {}",
        '  plain@2.0.0: {}',
        '',
      ].join('\n'),
      '.npmrc': `@acme:registry=https://npm.internal.example/\n//npm.internal.example/:_authToken=${SECRET}\n`,
    })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(lines(sent())).toEqual(['npm plain 2.0.0'])
    expect(result.stderr).toContain('private registry is configured in .npmrc')
    expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET)
  })

  test('.yarnrc.yml, .yarnrc and bunfig.toml are read for their registry keys only', async () => {
    const cases: Record<string, string> = {
      '.yarnrc.yml': `npmRegistryServer: "https://npm.internal.example"\nnpmAuthToken: ${SECRET}\n`,
      '.yarnrc': `registry "https://npm.internal.example"\n"//npm.internal.example/:_authToken" "${SECRET}"\n`,
      'bunfig.toml': `[install]\nregistry = { url = "https://npm.internal.example", token = "${SECRET}" }\n`,
    }
    for (const [name, content] of Object.entries(cases)) {
      errilo.requests.length = 0
      const result = await pnpmWith({ [name]: content })
      expect(errilo.requests).toEqual([])
      expect(result.stderr).toContain(`configured in ${name}`)
      expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET)
      expect(`${result.stdout}${result.stderr}`).not.toContain('npm.internal.example')
    }
  })

  test('the environment sets a registry too', async () => {
    for (const env of [
      { npm_config_registry: 'https://npm.internal.example/' },
      { NPM_CONFIG_REGISTRY: 'https://npm.internal.example/' },
      { YARN_NPM_REGISTRY_SERVER: 'https://npm.internal.example/' },
      { BUN_CONFIG_REGISTRY: 'https://npm.internal.example/' },
    ]) {
      errilo.requests.length = 0
      const result = await pnpmWith({}, env)
      expect(errilo.requests).toEqual([])
      expect(result.stderr).toContain('configured in the environment')
    }
    errilo.requests.length = 0
    await pnpmWith({}, { 'npm_config_@scope:registry': 'https://npm.internal.example/' })
    expect(lines(sent())).toHaveLength(5)
  })

  test('a setting that cannot be known (an unset variable) counts as private', async () => {
    const result = await pnpmWith({ '.npmrc': 'registry=${NPM_REGISTRY_FROM_CI}\n' })
    expect(errilo.requests).toEqual([])
    expect(result.stderr).toContain('configured in .npmrc')
    errilo.requests.length = 0
    const expanded = await pnpmWith(
      { '.npmrc': 'registry=${NPM_REGISTRY_FROM_CI}\n' },
      { NPM_REGISTRY_FROM_CI: 'https://registry.npmjs.org/' },
    )
    expect(lines(sent())).toHaveLength(5)
    expect(expanded.stderr).toBe('')
  })

  test('a settings file that is a link is not read: the packages count as private', async () => {
    const outside = directory({ rc: 'registry=https://registry.npmjs.org/\n' })
    const dir = copyFixture('pnpm')
    symlinkSync(join(outside, 'rc'), join(dir, '.npmrc'))
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(errilo.requests).toEqual([])
    expect(result.stderr).toContain('.npmrc is a symbolic link')
  })

  test('a package that its lock file notes as public does not read the settings', async () => {
    const dir = copyFixture('npm-composer')
    writeFileSync(join(dir, '.npmrc'), 'registry=https://npm.internal.example/\n')
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(lines(sent())).toEqual(NPM_COMPOSER)
    expect(result.stdout).not.toContain('npm.internal.example')
  })

  test('a settings file that is not valid is an error that names it, not its content', async () => {
    const result = await pnpmWith({ 'bunfig.toml': `[install\ntoken = "${SECRET}"\n` })
    expect(result.code).toBe(1)
    expect(result.stderr).toBe('error: cannot read bunfig.toml: it is not valid\n')
    expect(errilo.requests).toEqual([])
  })
})

describe('deps upload: files', () => {
  test('a lock file that is a link is not read: a warning, and nothing of it is sent', async () => {
    const outside = directory({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/outside-secret': {
            version: '9.9.9',
            resolved: 'https://registry.npmjs.org/outside-secret/-/outside-secret-9.9.9.tgz',
          },
        },
      }),
    })
    const dir = directory({ 'composer.lock': await fixtureText('npm-composer', 'composer.lock') })
    symlinkSync(join(outside, 'package-lock.json'), join(dir, 'package-lock.json'))
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain(
      'WARN package-lock.json is a symbolic link or not a regular file: not read (links are never followed)\n',
    )
    expect(JSON.stringify(errilo.requests)).not.toContain('outside-secret')
    expect(lines(sent())).toEqual(NPM_COMPOSER.slice(4))
  })

  test('only a link as lock file: nothing found, nothing sent', async () => {
    const outside = directory({ 'package-lock.json': '{"lockfileVersion":3,"packages":{}}' })
    const dir = directory()
    symlinkSync(join(outside, 'package-lock.json'), join(dir, 'package-lock.json'))
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('error: no lock file found in the directory')
    expect(errilo.requests).toEqual([])
  })

  test('a package.json that is a link is not read', async () => {
    const outside = directory({ 'package.json': '{"dependencies":{"lodash":"^4.17.0"}}' })
    const dir = directory({ 'yarn.lock': await fixtureText('yarn-v1', 'yarn.lock') })
    symlinkSync(join(outside, 'package.json'), join(dir, 'package.json'))
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.stderr).toContain('WARN package.json is a symbolic link')
    expect(lines(sent())).toContain('npm jest 29.7.0')
  })

  test('the directory itself may be a link: it is the choice of the user', async () => {
    const holder = directory()
    symlinkSync(join(FIXTURES, 'cargo'), join(holder, 'project'))
    const result = await upload(['--dir', join(holder, 'project'), '--release', '1.0.0'])
    expect(result.code).toBe(0)
    expect(lines(sent())).toContain('crates.io serde 1.0.193')
  })

  test('a lock file that is not valid is an error that names it, not its content', async () => {
    const dir = directory({ 'package-lock.json': '{ "secret": "SHOULD_NOT_BE_ECHOED"' })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stderr).toBe('error: cannot read package-lock.json: it is not valid\n')
    expect(errilo.requests).toEqual([])
  })

  test('no lock file: exit 1 and nothing is sent (an empty list would empty the inventory)', async () => {
    const result = await upload(['--dir', directory(), '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('error: no lock file found in the directory (looked for ')
    expect(errilo.requests).toEqual([])
  })

  test('a directory that does not exist', async () => {
    const result = await upload(['--dir', join(directory(), 'missing'), '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('does not exist')
    expect(errilo.requests).toEqual([])
  })

  test('more packages than Errilo accepts: an error before any request', async () => {
    const packages: Record<string, unknown> = {}
    for (let index = 0; index < 20_001; index++) {
      packages[`node_modules/p${index}`] = {
        version: '1.0.0',
        resolved: `https://registry.npmjs.org/p${index}/-/p${index}-1.0.0.tgz`,
      }
    }
    const dir = directory({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }) })
    const result = await upload(['--dir', dir, '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('20001 packages is more than the 20000 Errilo accepts')
    expect(errilo.requests).toEqual([])
  })
})

describe('deps upload: the token and the network', () => {
  const failures: [number, string][] = [
    [401, 'check the auth token'],
    [403, 'the token needs the project:releases scope'],
    [422, 'invalid'],
  ]
  for (const [status, hint] of failures) {
    test(`an answer ${status} never shows the token`, async () => {
      errilo.stop()
      start({ failWith: { status, detail: `invalid, token ${TOKEN} refused` } })
      const result = await runCli(
        [
          '--log-level',
          'debug',
          'deps',
          'upload',
          '--dir',
          join(FIXTURES, 'cargo'),
          '--release',
          '1.0.0',
        ],
        {
          env: {
            SENTRY_URL: errilo.url,
            SENTRY_AUTH_TOKEN: TOKEN,
            SENTRY_ORG: 'acme',
            SENTRY_PROJECT: 'web',
          },
        },
      )
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(`Errilo answered ${status} on ${PUT_PATH}`)
      expect(result.stderr).toContain(hint)
      expect(result.stderr).toContain('********')
      expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN)
    })
  }

  test('without a token nothing is requested', async () => {
    const result = await runCli(
      ['deps', 'upload', '--dir', join(FIXTURES, 'cargo'), '--release', '1.0.0'],
      { env: { SENTRY_URL: errilo.url, SENTRY_ORG: 'acme', SENTRY_PROJECT: 'web' } },
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('missing auth token')
    expect(errilo.requests).toEqual([])
  })

  test('without a project or an organization nothing is requested', async () => {
    const args = ['deps', 'upload', '--dir', join(FIXTURES, 'cargo'), '--release', '1.0.0']
    const project = await runCli(args, {
      env: { SENTRY_URL: errilo.url, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: 'acme' },
    })
    expect(project.stderr).toContain('missing project')
    const org = await runCli(args, {
      env: { SENTRY_URL: errilo.url, SENTRY_AUTH_TOKEN: TOKEN, SENTRY_PROJECT: 'web' },
    })
    expect(org.stderr).toContain('missing organization')
    expect(errilo.requests).toEqual([])
  })

  test('the only request goes to the configured Errilo: no registry, no other host', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch')
    try {
      // Lock files full of registry URLs, and a registry set in the settings.
      const dir = copyFixture('npm-composer')
      writeFileSync(join(dir, '.npmrc'), 'registry=https://npm.internal.example/\n')
      const result = await upload(['--dir', dir, '--release', '1.0.0', '--include-private'])
      expect(result.code).toBe(0)
      const origins = fetchSpy.mock.calls.map(
        ([input]) => new URL(input instanceof Request ? input.url : String(input)).origin,
      )
      expect(origins).toEqual([errilo.url])
      expect(errilo.requests).toHaveLength(1)
      expect(errilo.requests[0]?.path).toBe(PUT_PATH)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('the release is encoded in the path', async () => {
    const result = await upload(['--dir', join(FIXTURES, 'cargo'), '--release', 'v1/rc 2'])
    expect(result.code).toBe(0)
    expect(errilo.requests[0]?.path).toBe(
      '/api/v1/organizations/acme/projects/web/releases/v1%2Frc%202/packages',
    )
  })

  test('an answer that is not the expected one is refused without being shown', async () => {
    errilo.stop()
    start({ failWith: { status: 200, detail: 'x' } })
    const result = await upload(['--dir', join(FIXTURES, 'cargo'), '--release', '1.0.0'])
    expect(result.code).toBe(1)
    expect(result.stderr).toBe('error: Errilo answered something errilo-cli does not understand\n')
  })
})

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      'git',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, stdout: 'pipe', stderr: 'pipe' },
  )
  expect(result.exitCode).toBe(0)
  return result.stdout.toString().trim()
}

describe('deps upload: the release', () => {
  test('SENTRY_RELEASE when there is no --release', async () => {
    const result = await upload(['--dir', join(FIXTURES, 'cargo')], { SENTRY_RELEASE: '1.0.0' })
    expect(result.code).toBe(0)
    expect(errilo.requests[0]?.path).toBe(PUT_PATH)
  })

  test('a blank SENTRY_RELEASE counts as unset: the commit is used', async () => {
    const dir = copyFixture('cargo')
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'init')
    const sha = git(dir, 'rev-parse', 'HEAD')
    for (const blank of ['', '  ']) {
      errilo.requests.length = 0
      const result = await upload([], { SENTRY_RELEASE: blank }, dir)
      expect(result.code).toBe(0)
      expect(errilo.requests[0]?.path).toContain(`/releases/${sha}/packages`)
    }
  })

  test('--release wins over SENTRY_RELEASE', async () => {
    await upload(['--dir', join(FIXTURES, 'cargo'), '--release', '1.0.0'], {
      SENTRY_RELEASE: '9.9.9',
    })
    expect(errilo.requests[0]?.path).toBe(PUT_PATH)
  })

  test('else the commit of the checkout', async () => {
    const dir = copyFixture('cargo')
    git(dir, 'init', '-q')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'init')
    const sha = git(dir, 'rev-parse', 'HEAD')
    const result = await upload([], {}, dir)
    expect(result.code).toBe(0)
    expect(errilo.requests[0]?.path).toBe(
      `/api/v1/organizations/acme/projects/web/releases/${sha}/packages`,
    )
  })

  test('no release at all: a usage error, nothing is sent', async () => {
    const result = await upload(['--dir', join(FIXTURES, 'cargo')], {}, directory())
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('deps upload needs a release: pass --release')
    expect(errilo.requests).toEqual([])
  })

  test('a repository without a commit has no release either', async () => {
    const dir = directory()
    git(dir, 'init', '-q')
    const result = await upload(['--dir', join(FIXTURES, 'cargo')], {}, dir)
    expect(result.code).toBe(2)
    expect(errilo.requests).toEqual([])
  })

  test('an empty or impossible release is a usage error', async () => {
    for (const release of ['', '  ', '.', '..']) {
      const result = await upload(['--dir', join(FIXTURES, 'cargo'), '--release', release])
      expect(result.code).toBe(2)
    }
    expect(errilo.requests).toEqual([])
  })
})

describe('deps: the command line', () => {
  test('--help of the command and of upload', async () => {
    const command = await runCli(['deps', '--help'])
    expect(command.code).toBe(0)
    expect(command.stdout).toContain('upload  Send the production dependencies')
    const sub = await runCli(['deps', 'upload', '--help'])
    expect(sub.code).toBe(0)
    expect(sub.stdout).toContain('Usage: errilo-cli deps upload [options]')
    expect(sub.stdout).toContain('--include-private')
    expect(sub.stdout).toContain('--dry-run')
  })

  test('is listed in the commands', async () => {
    const result = await runCli(['--help'])
    expect(result.stdout).toContain('deps')
  })

  test('a missing or unknown subcommand, an argument, an unknown option: exit 2', async () => {
    for (const args of [
      ['deps'],
      ['deps', 'download'],
      ['deps', 'upload', 'package-lock.json'],
      ['deps', 'upload', '--nope'],
    ]) {
      const result = await runCli(args)
      expect(result.code).toBe(2)
      expect(result.stdout).toBe('')
    }
    expect(errilo.requests).toEqual([])
  })
})

// oxlint-disable-next-line no-control-regex -- finding them is the point.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/

describe('deps upload: hostile files', () => {
  const cargoLock = `version = 3\n\n[[package]]\nname = "a"\nversion = "0.1.0"\ndependencies = ["serde", "leaked"]\n\n${crate('serde', '1.0.193')}${crate('leaked', '1.0.0')}`
  const options = ['--release', '1.0.0']

  test('a workspace member with control characters never reaches the terminal', async () => {
    const dir = directory({
      'Cargo.toml':
        '[workspace]\nmembers = ["\\u001b]0;pwned\\u0007\\\\/*", "\\u001b[31mred", "a"]\n',
      'a/Cargo.toml': '[package]\nname = "a"\n[dependencies]\nserde = "1"\n',
      'Cargo.lock': cargoLock,
    })
    const result = await upload(['--dir', dir, ...options])
    expect(result.code).toBe(0)
    expect(`${result.stdout}${result.stderr}`).not.toMatch(CONTROL_CHARACTERS)
    expect(lines(sent())).toEqual(['crates.io serde 1.0.193'])
  })

  test('a member with .. or an absolute path is never read', async () => {
    const outside = directory({
      'Cargo.toml': '[package]\nname = "evil"\n[dependencies]\nleaked = "1"\n',
    })
    const sibling = join(outside, 'Cargo.toml')
    const dir = directory({
      'Cargo.toml': `[workspace]\nmembers = ["../${outside.split(/[\\/]/).pop()}", ${JSON.stringify(outside)}, "${sibling.replaceAll('\\', '/')}"]\n[dependencies]\nserde = "1"\n`,
      'Cargo.lock': cargoLock,
    })
    const result = await upload(['--dir', dir, ...options])
    expect(result.code).toBe(0)
    expect(lines(sent())).toEqual(['crates.io serde 1.0.193'])
    expect(JSON.stringify(errilo.requests)).not.toContain('leaked')
  })

  test('a package name with a control character is left out, counted and never shown', async () => {
    const dir = directory({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/bad\u001b]0;pwned\u0007': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz',
          },
          'node_modules/fine': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/fine/-/fine-1.0.0.tgz',
          },
        },
      }),
    })
    const result = await upload(['--dir', dir, ...options])
    expect(lines(sent())).toEqual(['npm fine 1.0.0'])
    expect(result.stdout).toContain('Left out: 1 invalid')
    expect(`${result.stdout}${result.stderr}`).not.toMatch(CONTROL_CHARACTERS)
  })

  test('a __proto__ key in a JSON or a YAML lock file pollutes nothing and is not sent', async () => {
    const json = directory({
      'package-lock.json':
        '{"lockfileVersion":3,"packages":{"__proto__":{"polluted":true,"version":"9.9.9"},"node_modules/fine":{"version":"1.0.0","resolved":"https://registry.npmjs.org/fine/-/fine-1.0.0.tgz"}},"__proto__":{"polluted":true}}',
    })
    const yaml = directory({
      'pnpm-lock.yaml': [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      __proto__:',
        '        version: 1.0.0',
        '      fine:',
        '        version: 1.0.0',
        'packages:',
        '  __proto__@1.0.0: {}',
        '  fine@1.0.0: {}',
        'snapshots:',
        '  __proto__: {polluted: true}',
        '  __proto__@1.0.0: {}',
        '  fine@1.0.0: {}',
        '',
      ].join('\n'),
    })
    for (const dir of [json, yaml]) {
      errilo.requests.length = 0
      const result = await upload(['--dir', dir, ...options])
      expect(result.code).toBe(0)
      expect(lines(sent())).not.toContain('npm polluted 9.9.9')
      expect(lines(sent())).toContain('npm fine 1.0.0')
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    }
  })
})
