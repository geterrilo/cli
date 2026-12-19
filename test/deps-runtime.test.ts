import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { exactNodeVersion, lastFromImage, nodeImageVersion } from '../src/deps/runtime.ts'
import { runCli } from './helpers.ts'
import { startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'x' },
    'node_modules/left-pad': {
      version: '1.3.0',
      resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
    },
  },
})

let errilo: ReturnType<typeof startMockErrilo>
const temporary: string[] = []

beforeEach(() => {
  errilo = startMockErrilo()
})
afterEach(() => {
  errilo.stop()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function directory(files: Record<string, string> = {}, lock = true): string {
  const path = mkdtempSync(join(tmpdir(), 'errilo-runtime-'))
  temporary.push(path)
  for (const [name, content] of Object.entries({
    ...(lock ? { 'package-lock.json': LOCK } : {}),
    ...files,
  })) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), content)
  }
  return path
}

const upload = (dir: string, args: string[] = []) =>
  runCli(['deps', 'upload', '--dir', dir, '--release', '1.0.0', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    },
  })

const body = () => errilo.requests[0]?.json as Record<string, unknown>

describe('deps upload: declared runtime', () => {
  test('.nvmrc with v26.15.0 is sent as the runtime and shown', async () => {
    const result = await upload(directory({ '.nvmrc': 'v26.15.0\n' }))
    expect(result.code).toBe(0)
    expect(body().runtime).toEqual({ name: 'node', version: '26.15.0' })
    expect(result.stdout).toContain(', runtime node 26.15.0 (from .nvmrc).')
    const dry = await upload(directory({ '.node-version': '26.15.0' }), ['--dry-run'])
    expect(dry.stdout).toContain('Runtime: node 26.15.0 (from .node-version)\n')
    expect(dry.stdout).toContain('Files read: package-lock.json, .node-version\n')
  })

  test('order and fallbacks: the first exact version wins, skipped sources say why', async () => {
    const files = {
      '.nvmrc': '# the alias\nlts/*\n',
      'package.json': JSON.stringify({ engines: { node: '>=26' } }),
      Dockerfile: 'FROM node:20 AS build\nRUN x\nFROM --platform=linux/amd64 node:26.15.0-alpine\n',
    }
    const dir = directory(files)
    const result = await upload(dir)
    expect(body().runtime).toEqual({ name: 'node', version: '26.15.0' })
    expect(result.stdout).toContain('runtime node 26.15.0 (from Dockerfile)')
    const dry = await upload(dir, ['--dry-run'])
    expect(dry.stdout).toContain(
      "Runtime: node 26.15.0 (from Dockerfile)\n  .nvmrc: 'lts/*' is an alias, not an exact version\n  package.json: engines.node '>=26' is a range, not an exact version\n",
    )
  })

  test('ranges and aliases are never sent, and --dry-run says why', async () => {
    const dir = directory({
      '.nvmrc': '26',
      '.node-version': 'node',
      'package.json': JSON.stringify({ engines: { node: '^26.1.0' } }),
      Dockerfile: 'FROM node:26.x\n',
    })
    const result = await upload(dir)
    expect(result.code).toBe(0)
    expect(body()).toEqual({
      packages: [{ ecosystem: 'npm', name: 'left-pad', version: '1.3.0' }],
    })
    expect(result.stdout).toContain(", no runtime declared (Errilo's previous one is removed).")
    const dry = await upload(dir, ['--dry-run'])
    expect(dry.stdout).toContain('Runtime: none\n')
    for (const reason of [
      ".nvmrc: '26' is a range",
      ".node-version: 'node' is an alias",
      "package.json: engines.node '^26.1.0' is a range",
      'Dockerfile: the tag',
    ]) {
      expect(dry.stdout).toContain(reason)
    }
    expect(errilo.requests).toHaveLength(1)
  })

  test('--runtime overrides the files, --no-runtime sends none, bad use is exit 2', async () => {
    const dir = directory({ '.nvmrc': '26.15.0' })
    expect((await upload(dir, ['--runtime', 'v26.15.1'])).code).toBe(0)
    expect(body().runtime).toEqual({ name: 'node', version: '26.15.1' })
    errilo.requests.length = 0
    const none = await upload(dir, ['--no-runtime'])
    expect(none.code).toBe(0)
    expect('runtime' in body()).toBe(false)
    expect(none.stdout).toContain(", no runtime declared (Errilo's previous one is removed).")
    errilo.requests.length = 0
    const range = await upload(dir, ['--runtime', '>=26'])
    expect(range.code).toBe(2)
    expect(range.stderr).toContain('exact Node.js version')
    const both = await upload(dir, ['--runtime', '26.15.0', '--no-runtime'])
    expect(both.code).toBe(2)
    expect(errilo.requests).toEqual([])
  })

  test('a .nvmrc that is a symbolic link is not read', async () => {
    const outside = directory({ target: '26.15.0' }, false)
    const dir = directory()
    symlinkSync(join(outside, 'target'), join(dir, '.nvmrc'))
    const dry = await upload(dir, ['--dry-run'])
    expect(dry.stdout).toContain('Runtime: none\n  .nvmrc: not read (link or not a regular file)\n')
    expect(dry.stderr).toContain('WARN .nvmrc is a symbolic link')
    await upload(dir)
    expect('runtime' in body()).toBe(false)
  })

  test('a runtime alone is never sent: no package, nothing sent', async () => {
    const dir = directory({
      '.nvmrc': '26.15.0',
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    })
    const result = await upload(dir)
    expect(result.code).toBe(0)
    expect(errilo.requests).toEqual([])
    expect(result.stderr).toContain('never sent without packages')
  })
})

describe('runtime parsing', () => {
  test('exact versions only', () => {
    expect(exactNodeVersion(' v26.15.0 ')).toBe('26.15.0')
    for (const bad of ['26', '26.15', '>=26', '^26.1.0', '26.x', 'lts/*', '']) {
      expect(exactNodeVersion(bad)).toBeNull()
    }
    expect(exactNodeVersion('026.01.0')).toBe('26.1.0')
    expect(exactNodeVersion(`1.2.${'3'.repeat(100)}`)).toBeNull()
  })

  test('a pre-release is not called a range', async () => {
    const dry = await upload(directory({ '.nvmrc': '26.15.0-rc1' }), ['--dry-run'])
    expect(dry.stdout).toContain("'26.15.0-rc1' is a pre-release, not a release version")
  })

  test('Dockerfile: the last FROM, node images with an exact tag', () => {
    expect(lastFromImage('from a\nFROM --platform=$BUILDPLATFORM node:26.15.0\n')).toBe(
      'node:26.15.0',
    )
    expect(nodeImageVersion('docker.io/library/node:v26.15.0-alpine3.22')).toEqual({
      version: '26.15.0',
    })
    expect(nodeImageVersion('node:26.15.0@sha256:abc')).toEqual({ version: '26.15.0' })
    for (const image of ['node:26', 'node:lts', 'node:${NODE_VERSION}', 'node', 'alpine:3.22']) {
      expect('version' in nodeImageVersion(image)).toBe(false)
    }
  })
})
