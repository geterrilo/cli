import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from './helpers.ts'
import { startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const FIXTURES = join(import.meta.dir, 'fixtures', 'deps')
const MONOREPO = join(FIXTURES, 'pnpm-workspace')
// oxlint-disable-next-line no-control-regex -- finding them is the point.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/

let errilo: ReturnType<typeof startMockErrilo>
const temporary: string[] = []

beforeEach(() => {
  errilo = startMockErrilo()
})
afterEach(() => {
  errilo.stop()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** A new directory, removed after the test; `files` are written in it. */
function directory(files: Record<string, string> = {}): string {
  const path = mkdtempSync(join(tmpdir(), 'errilo-workspace-'))
  temporary.push(path)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), content)
  }
  return path
}

/** A copy of the monorepo fixture, to add files or links to. */
function copyMonorepo(): string {
  const path = directory()
  cpSync(MONOREPO, path, { recursive: true })
  return path
}

const upload = (args: string[], dir = MONOREPO) =>
  runCli(['deps', 'upload', '--dir', dir, '--release', '1.0.0', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    },
  })

type Body = { packages: { ecosystem: string; name: string; version: string }[]; runtime?: unknown }

const body = () => (errilo.requests[0] as { json: Body }).json

const sentNames = () => body().packages.map((entry) => `${entry.name} ${entry.version}`)

/** What `apps/api` reaches: its own production packages and those of its members. */
const API = [
  '@adonisjs/core 7.7.2',
  'dotenv 17.2.0',
  'drizzle-orm 0.45.0',
  'pg 8.16.0',
  'pg-types 4.0.2',
  'youch 4.1.1',
  'youch-core 0.3.3',
  'zod 4.6.7',
]

/** What `--dry-run` adds to the transitive packages of `API`: the provenance. */
const TRANSITIVE: Record<string, string> = {
  'pg-types 4.0.2': '  via pg: pg',
  'youch 4.1.1': '  via @adonisjs/core: @adonisjs/core',
  'youch-core 0.3.3': '  via @adonisjs/core: @adonisjs/core > youch',
}

/** What `apps/web` reaches. */
const WEB = [
  'dotenv 17.2.0',
  'drizzle-orm 0.45.0',
  'loose-envify 1.4.0',
  'react 19.2.0',
  'react-dom 19.2.0',
  'zod 4.6.7',
]

describe('deps upload --workspace: one importer of a pnpm monorepo', () => {
  test('apps/api: its packages and those of its members, never those of apps/web', async () => {
    const result = await upload(['--workspace', 'apps/api'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(sentNames()).toEqual(API)
    // The root .nvmrc, since apps/api declares no runtime.
    expect(body().runtime).toEqual({ name: 'node', version: '26.15.1' })
    expect(result.stdout).toBe(
      'Sent 8 packages (npm 8) for release 1.0.0, workspace apps/api: Errilo stored 8 packages, release created, runtime node 26.15.1 (from .nvmrc).\nLeft out: 4 development, 3 of other workspaces only\n',
    )
  })

  test('apps/web: its packages only, and the runtime its own directory declares', async () => {
    const result = await upload(['--workspace', 'apps/web'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(sentNames()).toEqual(WEB)
    expect(body().runtime).toEqual({ name: 'node', version: '26.14.0' })
    expect(result.stdout).toContain('runtime node 26.14.0 (from apps/web/.node-version)')
  })

  test('a workspace member is followed: its production packages are sent, never itself', async () => {
    await upload(['--workspace', 'apps/api'])
    const names = sentNames().join('\n')
    // packages/shared brings zod and drizzle-orm, packages/config (linked by shared) dotenv.
    expect(names).toContain('zod 4.6.7')
    expect(names).toContain('dotenv 17.2.0')
    expect(names).not.toContain('@acme/')
    // Their development packages are not.
    expect(names).not.toContain('vitest')
    // A link that leaves the lock file's directory is local code, not followed.
    expect(names).not.toContain('outside-lib')
  })

  test('an optional peer that is a development package is cut, a required peer is kept', async () => {
    for (const workspace of [['--workspace', 'apps/api'], []]) {
      errilo.requests.length = 0
      await upload(workspace)
      const names = sentNames().join('\n')
      // @adonisjs/assembler: optional peer of @adonisjs/core, a devDependency of apps/api.
      expect(names).not.toContain('@adonisjs/assembler')
      expect(names).not.toContain('typescript')
      // youch: a required peer of @adonisjs/core, needed at run time.
      expect(names).toContain('youch 4.1.1')
    }
    // pg: an optional peer of drizzle-orm that packages/shared only has for development.
    errilo.requests.length = 0
    await upload(['--workspace', 'apps/web'])
    expect(sentNames().join('\n')).not.toContain('pg')
  })

  test('--dry-run shows the workspace and its members, and sends nothing', async () => {
    const result = await upload(['--workspace', 'apps/api', '--dry-run'])
    expect(result).toEqual({
      code: 0,
      stdout: `${[
        'Release: 1.0.0',
        'Workspace: apps/api (members followed: packages/shared, packages/config)',
        'Files read: pnpm-lock.yaml, .nvmrc',
        'Packages: 8 (npm 8)',
        ...API.map((line) => `  npm ${line}${TRANSITIVE[line] ?? ''}`),
        'Left out: 4 development, 3 of other workspaces only',
        'Runtime: node 26.15.1 (from .nvmrc)',
        'Dry run: nothing was sent.',
      ].join('\n')}\n`,
      stderr: '',
    })
    expect(errilo.requests).toEqual([])
  })

  test('a leading ./ and a trailing / are accepted', async () => {
    const result = await upload(['--workspace', './apps/api/'])
    expect(result.code).toBe(0)
    expect(sentNames()).toEqual(API)
  })

  test('without --workspace every importer is read, as before', async () => {
    const result = await upload([])
    expect(result.code).toBe(0)
    expect(sentNames()).toEqual([...new Set([...API, ...WEB])].toSorted())
    expect(result.stdout).toContain('Left out: 4 development\n')
    expect(result.stdout).not.toContain('workspace')
  })

  test('--runtime and --no-runtime still decide over the files', async () => {
    await upload(['--workspace', 'apps/web', '--runtime', '26.0.0'])
    expect(body().runtime).toEqual({ name: 'node', version: '26.0.0' })
    errilo.requests.length = 0
    await upload(['--workspace', 'apps/web', '--no-runtime'])
    expect(body().runtime).toBeUndefined()
  })

  test('a workspace with no production package sends nothing: the list of the release is kept', async () => {
    const result = await upload(['--workspace', 'apps/tools'])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe(
      'WARN no production dependency found in pnpm-lock.yaml for workspace apps/tools\nWARN a runtime was found, but it is never sent without packages\n',
    )
    expect(result.stdout).toContain(
      "Nothing sent for release 1.0.0: Errilo's list for it is unchanged.",
    )
    expect(errilo.requests).toEqual([])
  })

  test('pnpm 11: the workspace is found in the project document', async () => {
    const result = await upload(['--workspace', 'apps/api'], join(FIXTURES, 'pnpm-documents'))
    expect(result.code).toBe(0)
    expect(sentNames()).toContain('zod 4.6.7')
    expect(sentNames().join('\n')).not.toContain('pnpm')
  })
})

describe('deps upload --workspace: refused, nothing sent', () => {
  test('an unknown or misspelled importer fails and names the known ones', async () => {
    for (const workspace of ['apps/apii', 'Apps/Api', 'apps', '__proto__', 'constructor']) {
      const result = await upload(['--workspace', workspace])
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(
        `error: no workspace '${workspace}' in pnpm-lock.yaml (its importers: ., apps/api, apps/tools, apps/web, packages/config, packages/shared); nothing sent`,
      )
    }
    expect(errilo.requests).toEqual([])
  })

  test('the same with --dry-run: an error, not a list', async () => {
    const result = await upload(['--workspace', 'apps/apii', '--dry-run'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
  })

  test("'..', an absolute path, a backslash, a drive or a control character: a usage error", async () => {
    for (const workspace of [
      '',
      ' ',
      '..',
      '../outside',
      'apps/../..',
      'apps/./api',
      'apps//api',
      '/etc',
      '/',
      'C:/Windows',
      'C:',
      'apps\\api',
      'apps/api\u001b[31m',
      'apps/api\n',
    ]) {
      const result = await upload(['--workspace', workspace])
      expect(result.code).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).not.toMatch(CONTROL_CHARACTERS)
    }
    expect(errilo.requests).toEqual([])
  })

  test('a workspace directory that is a link, or under a link, is refused', async () => {
    const outside = directory({ '.nvmrc': '20.0.0\n' })
    const linked = copyMonorepo()
    symlinkSync(outside, join(linked, 'apps', 'api'), 'dir')
    const underLink = copyMonorepo()
    rmSync(join(underLink, 'apps'), { recursive: true })
    symlinkSync(join(linked, 'apps'), join(underLink, 'apps'), 'dir')
    for (const dir of [linked, underLink]) {
      const result = await upload(['--workspace', 'apps/api'], dir)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(
        'error: --workspace apps/api is a symbolic link or not a directory (links are never followed); nothing sent',
      )
    }
    expect(errilo.requests).toEqual([])
  })

  test('a runtime file of the workspace that is a link is not read: the root decides', async () => {
    const outside = directory({ '.node-version': '20.0.0\n' })
    const dir = copyMonorepo()
    rmSync(join(dir, 'apps', 'web', '.node-version'))
    symlinkSync(join(outside, '.node-version'), join(dir, 'apps', 'web', '.node-version'))
    const result = await upload(['--workspace', 'apps/web'], dir)
    expect(result.code).toBe(0)
    expect(body().runtime).toEqual({ name: 'node', version: '26.15.1' })
    expect(result.stderr).toContain(
      'WARN apps/web/.node-version is a symbolic link or not a regular file: not read (links are never followed)',
    )
    expect(result.stdout).toContain(
      'Runtime not taken from apps/web/.node-version: not read (link or not a regular file)',
    )
  })

  test('a workspace that is a file is refused', async () => {
    const dir = copyMonorepo()
    writeFileSync(join(dir, 'apps', 'api'), 'not a directory')
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(1)
    expect(errilo.requests).toEqual([])
  })

  test('no pnpm-lock.yaml: an error, even with another lock file', async () => {
    const dir = directory({ 'package-lock.json': '{"lockfileVersion":3,"packages":{}}' })
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'error: --workspace reads the pnpm-lock.yaml at the root of the directory, and there is none (a link is never followed); nothing sent',
    )
    expect(errilo.requests).toEqual([])
  })

  test('a pnpm-lock.yaml that is a link is not read', async () => {
    const dir = directory()
    symlinkSync(join(MONOREPO, 'pnpm-lock.yaml'), join(dir, 'pnpm-lock.yaml'))
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(1)
    expect(errilo.requests).toEqual([])
  })

  test('a lock file of pnpm 8 (no snapshots) is refused', async () => {
    const dir = directory({
      'pnpm-lock.yaml': [
        "lockfileVersion: '6.0'",
        'importers:',
        '  apps/api:',
        '    dependencies:',
        '      left-pad:',
        '        specifier: 1.3.0',
        '        version: 1.3.0',
        'packages:',
        '  /left-pad@1.3.0:',
        '    resolution: {integrity: sha512-AAAA}',
        '    dev: false',
        '  /react@19.2.0:',
        '    resolution: {integrity: sha512-BBBB}',
        '    dev: false',
        '',
      ].join('\n'),
    })
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'error: --workspace needs a lock file of pnpm 9 or later (lockfileVersion 9.0); nothing sent',
    )
    expect(errilo.requests).toEqual([])
  })

  test('the other lock files of the root are not read, with a warning', async () => {
    const dir = copyMonorepo()
    writeFileSync(
      join(dir, 'composer.lock'),
      JSON.stringify({ packages: [{ name: 'monolog/monolog', version: '3.5.0' }] }),
    )
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe(
      'WARN --workspace reads pnpm-lock.yaml only: composer.lock not read\n',
    )
    expect(sentNames()).toEqual(API)
  })

  test('importers with control characters never reach the terminal', async () => {
    const dir = directory({
      'pnpm-lock.yaml': [
        "lockfileVersion: '9.0'",
        'importers:',
        '  "apps/\\e]0;pwned\\a":',
        '    dependencies:',
        '      left-pad:',
        '        specifier: 1.3.0',
        '        version: 1.3.0',
        'packages:',
        '  left-pad@1.3.0:',
        '    resolution: {integrity: sha512-AAAA}',
        'snapshots:',
        '  left-pad@1.3.0: {}',
        '',
      ].join('\n'),
    })
    const result = await upload(['--workspace', 'apps/api'], dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      "no workspace 'apps/api' in pnpm-lock.yaml (its importers: apps/",
    )
    expect(result.stderr).not.toMatch(CONTROL_CHARACTERS)
    expect(errilo.requests).toEqual([])
  })
})
