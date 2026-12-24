import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDebugIdComment } from '../src/sourcemap/debug-id.ts'
import { runCli } from './helpers.ts'

const FIXTURES = join(import.meta.dir, 'fixtures')
const VITE_JS = 'assets/index-BKk9B9tW.js'
const MAP = '{"version":3,"sources":["a.ts"],"names":[],"mappings":"AAAA"}'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-inject-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const inject = (...args: string[]) => runCli(['sourcemap', 'inject', ...args], { cwd: dir })

function write(path: string, content: string) {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), content)
}

const read = (path: string) => readFileSync(join(dir, path), 'utf8')

describe('sourcemap inject', () => {
  test.each([
    ['vite', VITE_JS],
    ['webpack', 'main.js'],
  ])('injects the %s fixture', async (bundler, file) => {
    cpSync(join(FIXTURES, bundler), join(dir, bundler), { recursive: true })
    const result = await inject(join(dir, bundler))
    expect(result.code).toBe(0)
    const debugId = readDebugIdComment(read(`${bundler}/${file}`))
    expect(debugId).toBeDefined()
    expect(JSON.parse(read(`${bundler}/${file}.map`))).toMatchObject({ debugId, debug_id: debugId })
    expect(result.stdout).toBe(`injected ${file} → ${debugId}\nInjected: 1, unchanged: 0\n`)
  })

  test('a second run changes nothing', async () => {
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    await inject(dir)
    const before = [read('main.js'), read('main.js.map')]
    const result = await inject(dir)
    expect(result.stdout).toBe('Injected: 0, unchanged: 1\n')
    expect([read('main.js'), read('main.js.map')]).toEqual(before)
  })

  test('--dry-run writes nothing', async () => {
    cpSync(join(FIXTURES, 'webpack'), dir, { recursive: true })
    const before = read('main.js')
    const result = await inject(dir, '--dry-run')
    expect(result.stdout).toMatch(
      /^would inject main\.js → [0-9a-f-]{36}\nWould inject: 1, unchanged: 0\n$/,
    )
    expect(read('main.js')).toBe(before)
  })

  test('finds the map named by sourceMappingURL, in another directory', async () => {
    write('js/app.js', 'var a=1;\n//# sourceMappingURL=../maps/app.map\n')
    write('maps/app.map', MAP)
    const result = await inject(dir)
    expect(result.stdout).toContain('injected js/app.js')
    expect(JSON.parse(read('maps/app.map')).debugId).toBeDefined()
  })

  test('default extensions: .js, .cjs, .mjs; --ext replaces them', async () => {
    for (const ext of ['js', 'cjs', 'mjs', 'jsx']) {
      write(`a.${ext}`, 'var a=1;')
      write(`a.${ext}.map`, MAP)
    }
    expect((await inject(dir, '--dry-run')).stdout).toContain('Would inject: 3,')
    const only = await inject(dir, '--dry-run', '--ext', 'jsx', '--ext=.cjs,mjs')
    expect(only.stdout).toContain('would inject a.cjs')
    expect(only.stdout).toContain('would inject a.jsx')
    expect(only.stdout).not.toContain('a.js ')
  })

  test('--ignore and --ignore-file exclude gitignore-style patterns', async () => {
    for (const path of ['keep.js', 'vendor/lib.js', 'legacy/old.js', 'deep/x/skip.js']) {
      write(path, 'var a=1;')
      write(`${path}.map`, MAP)
    }
    write('../patterns', '# comment\nlegacy/\n')
    const result = await inject(
      dir,
      '--ignore',
      'vendor/,skip.js',
      '--ignore-file',
      join(dir, '../patterns'),
    )
    expect(result.stdout).toContain('injected keep.js')
    expect(result.stdout).toContain('Injected: 1,')
    rmSync(join(dir, '../patterns'))
  })

  test('never writes a map outside the directory', async () => {
    write('outside.map', MAP)
    write('build/app.js', 'var a=1;\n//# sourceMappingURL=../outside.map\n')
    const result = await inject(join(dir, 'build'))
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("source map '../outside.map' is outside the directory")
    expect(read('outside.map')).toBe(MAP)
    expect(read('build/app.js')).toBe('var a=1;\n//# sourceMappingURL=../outside.map\n')
  })

  test('never follows a symbolic link', async () => {
    write('outside/lib.js', 'var a=1;')
    write('outside/lib.js.map', MAP)
    write('build/app.js', 'var b=1;')
    write('build/app.js.map', MAP)
    try {
      symlinkSync(join(dir, 'outside'), join(dir, 'build/linked'), 'junction')
      symlinkSync(join(dir, 'outside/lib.js'), join(dir, 'build/lib.js'))
    } catch {
      // Creating links needs a privilege on some Windows setups: the directory junction may exist.
    }
    const result = await inject(join(dir, 'build'))
    expect(result.stdout).toContain('Injected: 1,')
    expect(read('outside/lib.js')).toBe('var a=1;')
    expect(read('outside/lib.js.map')).toBe(MAP)
  })

  test('inline source maps are left aside with a warning', async () => {
    write('a.js', 'var a=1;\n//# sourceMappingURL=data:application/json;base64,e30=\n')
    const result = await inject(dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('a.js: inline source maps are not supported')
  })

  test('JavaScript without source maps is an error that names the bundler settings', async () => {
    write('a.js', 'var a=1;')
    const result = await inject(dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("found 1 JavaScript file(s) in '")
    expect(result.stderr).toContain('hidden-source-map')
  })

  test('an empty directory is an error, unless --allow-empty', async () => {
    expect((await inject(dir)).code).toBe(1)
    expect(await inject(dir, '--allow-empty')).toEqual({
      code: 0,
      stdout: 'Injected: 0, unchanged: 0\n',
      stderr: '',
    })
  })

  test('a missing directory is an error, unless --allow-empty', async () => {
    const missing = join(dir, 'missing')
    expect((await inject(missing)).stderr).toContain('does not exist')
    const result = await inject(missing, '--allow-empty')
    expect(result.code).toBe(0)
    expect(existsSync(missing)).toBe(false)
  })

  test('a broken source map is skipped with a warning', async () => {
    write('a.js', 'var a=1;')
    write('a.js.map', '{')
    write('b.js', 'var b=1;')
    write('b.js.map', MAP)
    const result = await inject(dir)
    expect(result.code).toBe(0)
    expect(result.stderr).toContain("a.js: 'a.js.map' is not a source map, ignored")
    expect(read('a.js')).toBe('var a=1;')
    expect(read('a.js.map')).toBe('{')
  })

  test('never rewrites another file that a JavaScript file names as its map', async () => {
    const config = '{"version":3,"mappings":"AAAA","apiKey":"x"}'
    write('a.js', 'var a=1;\n//# sourceMappingURL=config.json\n')
    write('config.json', config)
    write('b.js', 'var b=1;\n//# sourceMappingURL=.env\n')
    write('.env', 'SECRET=1')
    const result = await inject(dir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("a.js: 'config.json' is not a .map file")
    expect(result.stderr).toContain("b.js: '.env' is not a .map file")
    expect(read('config.json')).toBe(config)
    expect(read('.env')).toBe('SECRET=1')
  })

  test.each([
    [[], 'sourcemap inject takes exactly one directory'],
    [['a', 'b'], 'sourcemap inject takes exactly one directory'],
    [['a', '--url-prefix', '~/'], "Unknown option '--url-prefix'"],
  ])('usage error for %p', async (args, message) => {
    const result = await inject(...args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  test('--help', async () => {
    const result = await inject('--help')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Usage: errilo-cli sourcemap inject <directory>')
  })
})

describe('sourcemap', () => {
  test('sourcemaps is an alias, as in Sentry CLI v4', async () => {
    const build = mkdtempSync(join(tmpdir(), 'errilo-cli-alias-'))
    cpSync(join(FIXTURES, 'webpack'), build, { recursive: true })
    const result = await runCli(['sourcemaps', 'inject', build])
    rmSync(build, { recursive: true, force: true })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Injected: 1,')
  })

  test('needs a known subcommand', async () => {
    expect((await runCli(['sourcemap'])).stderr).toContain('sourcemap needs a subcommand')
    expect((await runCli(['sourcemap', 'nope'])).stderr).toContain(
      "unknown subcommand 'sourcemap nope'",
    )
  })
})
