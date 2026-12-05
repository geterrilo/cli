import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDebugIdComment } from '../src/sourcemap/debug-id.ts'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const FIXTURES = join(import.meta.dir, 'fixtures')
const VITE_JS = 'assets/index-BKk9B9tW.js'
const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const MAP = '{"version":3,"sources":["src/a.ts"],"names":[],"mappings":"AAAA"}'

let dir: string
let errilo: ReturnType<typeof startMockErrilo>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-upload-'))
})

afterEach(() => {
  errilo?.stop()
  rmSync(dir, { recursive: true, force: true })
})

function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  return errilo
}

const env = (extra: Record<string, string> = {}) => ({
  SENTRY_URL: errilo.url,
  SENTRY_AUTH_TOKEN: TOKEN,
  SENTRY_ORG: 'acme',
  SENTRY_PROJECT: 'web',
  ...extra,
})

const upload = (args: string[], extraEnv: Record<string, string> = {}) =>
  runCli(['sourcemap', 'upload', ...args], { env: env(extraEnv), cwd: dir, sleep: async () => {} })

function write(path: string, content: string) {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), content)
}

const read = (path: string) => readFileSync(join(dir, path), 'utf8')

describe('sourcemap upload', () => {
  test('injects, then uploads a bundle as Sentry CLI v4 does', async () => {
    start()
    cpSync(join(FIXTURES, 'vite'), join(dir, 'dist'), { recursive: true })
    const result = await upload([join(dir, 'dist'), '--release', '1.0.0'])

    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      'Uploaded 2 files to acme/web (release 1.0.0)\nProcessed by Errilo: source maps are ready.\n',
    )
    expect(errilo.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'GET /api/0/organizations/acme/chunk-upload/',
      'POST /api/0/organizations/acme/artifactbundle/assemble/',
      'POST /api/0/organizations/acme/chunk-upload/',
      'POST /api/0/organizations/acme/artifactbundle/assemble/',
    ])
    expect(errilo.requests.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(
      true,
    )

    const debugId = readDebugIdComment(read(`dist/${VITE_JS}`)) as string
    expect(debugId).toBeDefined()
    const [bundle] = errilo.bundles
    expect(bundle?.manifest).toEqual({
      org: 'acme',
      project: 'web',
      release: '1.0.0',
      files: {
        '_/_/assets/index-BKk9B9tW.js': {
          url: '~/assets/index-BKk9B9tW.js',
          type: 'minified_source',
          headers: { 'debug-id': debugId, Sourcemap: 'index-BKk9B9tW.js.map' },
        },
        '_/_/assets/index-BKk9B9tW.js.map': {
          url: '~/assets/index-BKk9B9tW.js.map',
          type: 'source_map',
          headers: { 'debug-id': debugId },
        },
      },
    })
    expect(bundle?.files['_/_/assets/index-BKk9B9tW.js']).toBe(read(`dist/${VITE_JS}`))
    expect(bundle?.files['_/_/assets/index-BKk9B9tW.js.map']).toBe(read(`dist/${VITE_JS}.map`))
    expect(errilo.requests[1]?.json).toEqual({
      checksum: bundle?.checksum,
      chunks: [bundle?.checksum],
      projects: ['web'],
      version: '1.0.0',
    })
  })

  test('the same files give the same bundle: chunks already on the server are not sent again', async () => {
    start()
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    await upload([dir])
    const sent = errilo.requests.length
    const result = await upload([dir])
    expect(result.code).toBe(0)
    expect(errilo.requests.slice(sent).map((request) => request.method + request.path)).toEqual([
      'GET/api/0/organizations/acme/chunk-upload/',
      'POST/api/0/organizations/acme/artifactbundle/assemble/',
    ])
  })

  test('only the JavaScript files and their maps are sent, never other files', async () => {
    start()
    write('app.js', 'var a=1;')
    write('app.js.map', MAP)
    write('.env', 'SECRET=1')
    write('notes.txt', 'private')
    write('lonely.js', 'var b=1;')
    // A JavaScript file of the build names other files as its source map: they are never sent.
    write('steal-env.js', 'var c=1;\n//# sourceMappingURL=.env\n')
    write('steal-config.js', 'var d=1;\n//# sourceMappingURL=secrets.json\n')
    write('secrets.json', '{"version":3,"mappings":"","token":"x"}')
    write('steal-txt.js', 'var e=1;\n//# sourceMappingURL=notes.map\n')
    write('notes.map', 'private')
    await upload([dir])
    expect(Object.keys(errilo.bundles[0]?.files ?? {}).toSorted()).toEqual([
      '_/_/app.js',
      '_/_/app.js.map',
      'manifest.json',
    ])
  })

  test('--dist, --url-prefix and --strip-prefix (sources stripped in the bundle only)', async () => {
    start()
    write('build/js/app.js', 'var a=1;')
    write(
      'build/js/app.js.map',
      '{"version":3,"sources":["build/src/a.ts","lib/b.ts"],"names":[],"mappings":"AAAA"}',
    )
    await upload([dir, '--dist', '42', '--url-prefix', '~/static', '--strip-prefix', 'build/'])
    const bundle = errilo.bundles[0]
    expect(bundle?.manifest.dist).toBe('42')
    expect(bundle?.manifest.files['_/_/static/js/app.js']?.url).toBe('~/static/js/app.js')
    expect(JSON.parse(bundle?.files['_/_/static/js/app.js.map'] as string).sources).toEqual([
      'src/a.ts',
      'lib/b.ts',
    ])
    expect(JSON.parse(read('build/js/app.js.map')).sources).toEqual(['build/src/a.ts', 'lib/b.ts'])
    expect(errilo.requests[1]?.json).toMatchObject({ dist: '42' })
  })

  test('--strip-common-prefix and an absolute --url-prefix', async () => {
    start()
    write('out/static/js/app.js', 'var a=1;')
    write('out/static/js/app.js.map', MAP)
    write('out/static/css/x.mjs', 'var b=1;')
    write('out/static/css/x.mjs.map', MAP)
    await upload([dir, '--strip-common-prefix', '--url-prefix', 'https://cdn.example.com/app'])
    expect(Object.keys(errilo.bundles[0]?.manifest.files ?? {})).toEqual([
      'https/cdn.example.com/app/css/x.mjs',
      'https/cdn.example.com/app/css/x.mjs.map',
      'https/cdn.example.com/app/js/app.js',
      'https/cdn.example.com/app/js/app.js.map',
    ])
    expect(errilo.bundles[0]?.manifest.files['https/cdn.example.com/app/js/app.js']?.url).toBe(
      'https://cdn.example.com/app/js/app.js',
    )
  })

  test('a glob selects the files', async () => {
    start()
    write('dist/a.js', 'var a=1;')
    write('dist/a.js.map', MAP)
    write('dist/legacy/b.js', 'var b=1;')
    write('dist/legacy/b.js.map', MAP)
    await upload([`${dir}/dist/*.js`])
    expect(Object.keys(errilo.bundles[0]?.manifest.files ?? {})).toEqual([
      '_/_/a.js',
      '_/_/a.js.map',
    ])
  })

  test('--no-rewrite uploads the files as they are, with a warning', async () => {
    start()
    write('app.js', 'var a=1;')
    write('app.js.map', MAP)
    const result = await upload([dir, '--no-rewrite'])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('1 JavaScript file(s) have no debug ID')
    expect(read('app.js')).toBe('var a=1;')
    expect(errilo.bundles[0]?.manifest.files['_/_/app.js']?.headers).toEqual({
      Sourcemap: 'app.js.map',
    })
  })

  test('splits the bundle into chunks, in batches, uncompressed when the server asks so', async () => {
    start({ chunkSize: 512, chunksPerRequest: 2, compression: [] })
    cpSync(join(FIXTURES, 'vite'), dir, { recursive: true })
    const result = await upload([dir])
    expect(result.code).toBe(0)
    const posts = errilo.requests.filter((request) => request.parts)
    expect(posts.length).toBeGreaterThan(1)
    expect(posts.every((request) => (request.parts?.length ?? 0) <= 2)).toBe(true)
    expect(
      posts.flatMap((request) => request.parts ?? []).every((part) => part.field === 'file'),
    ).toBe(true)
    expect(errilo.bundles).toHaveLength(1)
  })
})

describe('waiting for the processing', () => {
  const states = ['created', 'assembling', 'ok']

  test('in CI, waits until Errilo has processed the bundle', async () => {
    start({ assembleStates: states })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await upload([dir], { CI: 'true' })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Processed by Errilo: source maps are ready.')
    const assembles = errilo.requests.filter((request) => request.path.endsWith('/assemble/'))
    expect(assembles).toHaveLength(4)
  })

  test('--no-wait does not wait, even in CI', async () => {
    start({ assembleStates: states })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await upload([dir, '--no-wait'], { GITHUB_ACTIONS: 'true' })
    expect(result.stdout).toContain('Accepted by Errilo')
  })

  test('--wait=<seconds> fails when the processing takes longer', async () => {
    start({ assembleStates: ['created', 'assembling'] })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await runCli(['sourcemap', 'upload', dir, '--wait=1'], {
      env: env(),
      sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 100))),
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('did not finish processing the bundle within 1 s')
  })

  test('a bundle in error fails with the reason', async () => {
    start({ assembleStates: ['error'] })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await upload([dir, '--wait'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('could not process the bundle: bundle_invalid_manifest')
  })
})

describe('forbidden cases', () => {
  test('the token never appears in the output, even in debug logs and errors', async () => {
    start({ failWith: { status: 401, detail: `invalid token ${TOKEN}` } })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await upload([dir, '--log-level', 'trace'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo answered 401')
    expect(result.stderr).toContain('check the auth token')
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(TOKEN)
      expect(output).not.toContain(TOKEN.slice(0, 16))
    }
  })

  test('never sends the token to another server named by Errilo', async () => {
    const other = startMockErrilo()
    start({ chunkUploadUrl: `${other.url}/api/0/organizations/acme/chunk-upload/` })
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await upload([dir])
    other.stop()
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo answered with a URL on another server')
    expect(other.requests).toHaveLength(0)
  })

  test('without a token, organization or project, sends nothing', async () => {
    start()
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const result = await runCli(['sourcemap', 'upload', dir], { env: { SENTRY_URL: errilo.url } })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('missing auth token (SENTRY_AUTH_TOKEN), organization')
    expect(errilo.requests).toHaveLength(0)
  })

  test('--allow-empty on an empty directory sends nothing', async () => {
    start()
    const result = await upload([dir, '--allow-empty'])
    expect(result).toEqual({ code: 0, stdout: 'Uploaded: 0 files\n', stderr: '' })
    expect(errilo.requests).toHaveLength(0)
  })
})

describe('usage', () => {
  test.each([
    [[], 'takes exactly one directory or glob'],
    [['.', '--wait', '--no-wait'], 'cannot be used together'],
    [['.', '--wait=soon'], "invalid --wait 'soon'"],
    [['.', '--validate'], "Unknown option '--validate'"],
  ])('%p', async (args, message) => {
    start()
    const result = await upload(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(errilo.requests).toHaveLength(0)
  })
})
