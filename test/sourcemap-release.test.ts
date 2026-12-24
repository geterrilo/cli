import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { decode } from '@jridgewell/sourcemap-codec'
import { readDebugIdComment } from '../src/sourcemap/debug-id.ts'
import { injectReleaseMeta } from '../src/sourcemap/release.ts'
import { runCli } from './helpers.ts'

const FIXTURES = join(import.meta.dir, 'fixtures')
const MAP = '{"version":3,"sources":["a.ts"],"names":[],"mappings":"AAAA"}'
const NAME = '2026.52.32020+a1b2c3d'
const PAGE =
  '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>App</title>\n' +
  '<script type="module" src="/a.js"></script>\n</head>\n<body></body>\n</html>\n'
/** Breaks out of a string, a script, an attribute and a replacement pattern. */
const HOSTILE = `"';globalThis.pwned=1;<script>x"><img src=x onerror=pwned()>$&\u2028é😀`

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-release-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function write(path: string, content: string | Buffer) {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), content)
}

const read = (path: string) => readFileSync(join(dir, path), 'utf8')

/** Always the temporary directory: `inject` rewrites whatever it is given. */
async function inject(release: string, ...options: string[]) {
  const result = await runCli(
    ['sourcemap', 'inject', join(dir, 'build'), '--release', release, ...options],
    { cwd: dir },
  )
  if (result.code !== 0) throw new Error(result.stderr)
  return result.stdout
}

const injectIn = (directory: string, ...options: string[]) =>
  runCli(['sourcemap', 'inject', join(dir, directory), ...options])

/** Runs a script the way a browser or Node.js would; returns its globals. */
function runScript(code: string, globals: Record<string, unknown> = {}) {
  const context = createContext({ ...globals })
  runInContext(code, context)
  return context as Record<string, unknown> & { SENTRY_RELEASE?: { id: string } }
}

/** A `document` whose page has this release `<meta>`, or none. */
const pageWith = (content: string | undefined) => ({
  querySelector: (selector: string) =>
    selector === 'meta[name="sentry-release"]' && content !== undefined
      ? { getAttribute: () => content }
      : null,
})

/** Every release `<meta>` a real HTML parser finds, in order, and the scripts it sees. */
async function parsePage(html: string) {
  const metas: (string | null)[] = []
  const elements: string[] = []
  await new HTMLRewriter()
    .on('*', { element: (element) => void elements.push(element.tagName) })
    .on('meta[name="sentry-release"]', {
      element: (element) => void metas.push(element.getAttribute('content')),
    })
    .transform(new Response(html))
    .text()
  return { metas, elements }
}

describe('sourcemap inject --release', () => {
  test('writes the release into the files and the pages', async () => {
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    write('build/index.html', PAGE)
    const stdout = await inject(NAME)
    expect(stdout).toBe(
      `injected a.js → ${readDebugIdComment(read('build/a.js'))}\ninjected index.html → release\n` +
        `Injected: 1, unchanged: 0\nRelease ${NAME}: 1 JavaScript file(s), 1 HTML page(s)\n`,
    )
    expect(runScript(read('build/a.js')).SENTRY_RELEASE).toEqual({ id: NAME })
    // Before any script, and after the charset, which has to stay at the top of the page.
    expect(read('build/index.html')).toBe(
      PAGE.replace(
        '<meta charset="utf-8">',
        `<meta charset="utf-8"><meta name="sentry-release" content="${NAME}"/>`,
      ),
    )
  })

  test.each(['vite', 'webpack'])('the injected %s bundle gives the release', async (bundler) => {
    cpSync(join(FIXTURES, bundler), join(dir, 'build'), { recursive: true })
    await inject(NAME)
    const file = bundler === 'vite' ? 'assets/index-BKk9B9tW.js' : 'main.js'
    const check =
      `try { await import(${JSON.stringify(Bun.pathToFileURL(join(dir, 'build', file)).href)}) } catch {}\n` +
      'process.stdout.write(JSON.stringify(globalThis.SENTRY_RELEASE))'
    write('check.mjs', check)
    const result = Bun.spawnSync([process.execPath, join(dir, 'check.mjs')])
    expect(result.stdout.toString()).toBe(JSON.stringify({ id: NAME }))
  })

  test('another release replaces the name; the debug ID and the source map stay', async () => {
    write('build/a.js', '#!/usr/bin/env node\n"use strict";var a=1;')
    write('build/a.js.map', MAP.replace('"AAAA"', '";AAAA"'))
    write('build/index.html', PAGE)
    await inject('1.0.0')
    const [code, map] = [read('build/a.js'), read('build/a.js.map')]
    await inject(NAME)
    expect(read('build/a.js')).toBe(code.replace('"1.0.0"', `"${NAME}"`))
    expect(read('build/a.js.map')).toBe(map)
    expect((await parsePage(read('build/index.html'))).metas).toEqual([NAME])

    const after = [read('build/a.js'), read('build/index.html')]
    expect(await inject(NAME)).toStartWith('Injected: 0, unchanged: 1\n')
    expect([read('build/a.js'), read('build/index.html')]).toEqual(after)
  })

  test('source maps resolve to the same lines, and the debug ID ignores the release', async () => {
    const code = 'var a=1;\nvar b=2;'
    const map = MAP.replace('"AAAA"', '"AAAA;AACA"')
    for (const file of ['first', 'second', 'late']) {
      write(`${file}/a.js`, code)
      write(`${file}/a.js.map`, map)
    }
    await injectIn('first', '--release', '1.0.0')
    await injectIn('second', '--release', '2.0.0')
    // Injected without a release first, as `sourcemap upload` does: one more line, one more shift.
    await injectIn('late')
    await injectIn('late', '--release', '1.0.0')
    for (const file of ['first', 'second', 'late']) {
      const line = read(`${file}/a.js`).split('\n').indexOf('var b=2;')
      expect(decode(JSON.parse(read(`${file}/a.js.map`)).mappings)[line]).toEqual([[0, 0, 1, 0]])
      expect(readDebugIdComment(read(`${file}/a.js`))).toBe(
        readDebugIdComment(read('first/a.js')) as string,
      )
      expect(runScript(read(`${file}/a.js`)).SENTRY_RELEASE?.id).toBe(
        file === 'second' ? '2.0.0' : '1.0.0',
      )
    }
  })

  test('without --release, pages and an earlier release are left as they are', async () => {
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    write('build/index.html', PAGE)
    const plain = await runCli(['sourcemap', 'inject', join(dir, 'build')])
    expect(plain.stdout).toEndWith('Injected: 1, unchanged: 0\n')
    expect(read('build/a.js')).not.toContain('SENTRY_RELEASE')
    expect(read('build/index.html')).toBe(PAGE)

    await inject(NAME)
    const before = [read('build/a.js'), read('build/a.js.map'), read('build/index.html')]
    const again = await runCli(['sourcemap', 'inject', join(dir, 'build')])
    expect(again.stdout).toBe('Injected: 0, unchanged: 1\n')
    expect([read('build/a.js'), read('build/a.js.map'), read('build/index.html')]).toEqual(before)
  })

  test('warns when the build sets another release, which would win', async () => {
    const plugin = '!function(){var e=globalThis;e.SENTRY_RELEASE={id:"plugin"}}();'
    write('build/a.js', plugin)
    write('build/a.js.map', MAP)
    write('build/sdk.js', 'var r=globalThis.SENTRY_RELEASE&&globalThis.SENTRY_RELEASE.id;')
    write('build/sdk.js.map', MAP)
    for (const release of ['1.0.0', '2.0.0']) {
      const { stderr } = await injectIn('build', '--release', release)
      expect(stderr).toContain('a.js: the build already sets a release')
      expect(stderr).not.toContain('sdk.js')
    }
    expect((await injectIn('build')).stderr).toBe('')
  })

  test('--dry-run writes nothing', async () => {
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    write('build/index.html', PAGE)
    expect(await inject(NAME, '--dry-run')).toContain('would inject index.html → release\n')
    expect(read('build/a.js')).toBe('var a=1;')
    expect(read('build/index.html')).toBe(PAGE)
  })

  test.each([
    ['', 'the name is empty'],
    [' ', 'the name is empty'],
    ['a\nb', 'control character'],
    ['a/b', 'slash'],
    ['</script><script>pwned()</script>', 'slash'],
    ['latest', 'reserved'],
    ['x'.repeat(201), 'over 200'],
  ])('refuses the release %j and writes nothing', async (release, message) => {
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    const result = await runCli(['sourcemap', 'inject', join(dir, 'build'), '--release', release])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(read('build/a.js')).toBe('var a=1;')
  })
})

describe('forbidden cases', () => {
  test('a cached chunk of an older deploy never overrides the release of the page', async () => {
    write('build/chunk.js', 'var a=1;')
    write('build/chunk.js.map', MAP)
    await inject('old')
    const chunk = read('build/chunk.js')
    expect(runScript(chunk, { document: pageWith(NAME) }).SENTRY_RELEASE?.id).toBe(NAME)
    expect(runScript(chunk, { document: pageWith(undefined) }).SENTRY_RELEASE?.id).toBe('old')
  })

  test('a hostile name is only ever text, in JavaScript and in HTML', async () => {
    // `/` is refused in a name: `</script>` never gets there, `<script>` and `<!--` could.
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    write('build/index.html', PAGE)
    for (const name of [HOSTILE, `<!--${HOSTILE}`]) {
      await inject(name)
      const code = read('build/a.js')
      expect(runScript(code)).toMatchObject({ SENTRY_RELEASE: { id: name } })
      expect(runScript(code).pwned).toBeUndefined()
      expect(code).not.toMatch(/<script|<!--/)
      const html = read('build/index.html')
      const { elements } = await parsePage(html)
      expect(elements).toEqual(['html', 'head', 'meta', 'meta', 'title', 'script', 'body'])
      const content = /name="sentry-release" content="([^"]*)"/.exec(html)?.[1] as string
      expect(content).toMatch(/^[\x20-\x7e]*$/)
      const decoded = content.replace(/&#x([0-9a-f]+);/g, (_, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16)),
      )
      expect(decoded).toBe(name)
    }
  })

  test('nothing outside the directory or behind a link is modified', async () => {
    write('outside/page.html', PAGE)
    write('outside/lib.js', 'var a=1;')
    write('outside/lib.js.map', MAP)
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    symlinkSync(join(dir, 'outside'), join(dir, 'build/linked'), 'junction')
    // Hard links, as pnpm makes from its store: a copy is written, the other name keeps its content.
    linkSync(join(dir, 'outside/page.html'), join(dir, 'build/page.html'))
    linkSync(join(dir, 'outside/lib.js'), join(dir, 'build/lib.js'))
    linkSync(join(dir, 'outside/lib.js.map'), join(dir, 'build/lib.js.map'))
    await inject(NAME)
    expect(read('outside/page.html')).toBe(PAGE)
    expect(read('outside/lib.js')).toBe('var a=1;')
    expect(read('outside/lib.js.map')).toBe(MAP)
    expect(read('build/page.html')).toContain(NAME)
    expect(read('build/lib.js')).toContain(NAME)
  })

  test('the snippet never throws', async () => {
    write('build/a.js', 'globalThis.done=1;')
    write('build/a.js.map', MAP)
    await inject(NAME)
    const code = read('build/a.js')
    const throwing = {
      get querySelector() {
        throw new Error('no')
      },
    }
    expect(runScript(code, { document: throwing })).toMatchObject({
      done: 1,
      SENTRY_RELEASE: { id: NAME },
    })
    expect(runScript(code, { document: {} })).toMatchObject({ done: 1 })
    const locked = createContext({})
    runInContext(
      "Object.defineProperty(globalThis,'SENTRY_RELEASE',{get(){return 1},set(){throw new Error('no')}})",
      locked,
    )
    runInContext(`"use strict";${code}`, locked)
    expect((locked as { done?: number }).done).toBe(1)
  })
})

describe('injectReleaseMeta', () => {
  const META = '<meta name="sentry-release" content="1.0.0"/>'

  test.each([
    ['no charset', '<!DOCTYPE html><html><head><title>', '<!DOCTYPE html><html><head>|<title>'],
    ['optional tags left out', '<!doctype html><title>a', '<!doctype html>|<title>a'],
    ['no doctype', '<html data-a=">"><body>', '<html data-a=">">|<body>'],
    ['a header element', '<!doctype html><html><header>', '<!doctype html><html>|<header>'],
    [
      'a <head> in a comment',
      '<!-- <head> --><!doctype html><html><!-- <head> --><head lang=en>',
      '<!-- <head> --><!doctype html><html><!-- <head> --><head lang=en>|',
    ],
    [
      'a charset after another meta',
      '<!doctype html><head><meta name=a><meta http-equiv="Content-Type" content="text/html">',
      '<!doctype html><head><meta name=a><meta http-equiv="Content-Type" content="text/html">|',
    ],
    [
      'a tag written by a framework',
      "<!doctype html><head><meta content='x' name='sentry-release'><title>",
      '<!doctype html><head>|<title>',
    ],
  ])('%s', (_, html, expected) => {
    expect(injectReleaseMeta(html, '1.0.0')).toBe(expected.replace('|', META))
  })

  test.each([
    ['a fragment', '<div>hello</div>'],
    ['a template', "{% extends 'base.html' %}<head></head>"],
    ['an empty file', ''],
    ['an open comment', '<!-- <!doctype html><html>'],
    ['an open tag', '<html lang="en'],
  ])('leaves %s alone', (_, html) => {
    expect(injectReleaseMeta(html, '1.0.0')).toBeUndefined()
  })

  test('keeps the bytes of a page that is not UTF-8', async () => {
    const page = Buffer.from('<!doctype html><meta charset="latin1"><title>\u00e9\u00ff', 'latin1')
    const utf16 = Buffer.from('\ufeff<!doctype html><html><head>', 'utf16le')
    write('build/a.js', 'var a=1;')
    write('build/a.js.map', MAP)
    write('build/latin1.html', page)
    write('build/utf16.html', utf16)
    write('build/node_modules/lib/docs.html', PAGE)
    await inject('1.0.0')
    expect(readFileSync(join(dir, 'build/latin1.html'), 'latin1')).toBe(
      `<!doctype html><meta charset="latin1">${META}<title>\u00e9\u00ff`,
    )
    expect(readFileSync(join(dir, 'build/utf16.html'))).toEqual(utf16)
    expect(read('build/node_modules/lib/docs.html')).toBe(PAGE)
  })
})
