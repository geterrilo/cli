import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'

let errilo: ReturnType<typeof startMockErrilo>
const temporary: string[] = []

function start(options: MockErriloOptions = {}) {
  errilo?.stop()
  errilo = startMockErrilo(options)
}

beforeEach(() => start())
afterEach(() => {
  errilo.stop()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function directory(files: Record<string, string>): string {
  const path = mkdtempSync(join(tmpdir(), 'errilo-provenance-'))
  temporary.push(path)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), content)
  }
  return path
}

const upload = (args: string[]) =>
  runCli(['deps', 'upload', '--release', '1.0.0', ...args], {
    env: {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: TOKEN,
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    },
  })

interface Sent {
  ecosystem: string
  name: string
  version: string
  direct?: boolean
  via?: string[]
  path?: string[]
}

const body = (index = 0) => (errilo.requests[index] as { json: { packages: Sent[] } }).json
const sent = (index = 0) => body(index).packages
const byName = (name: string) => sent().find((entry) => entry.name === name)

/** A tree: the production roots, the development roots and the dependencies of each package. */
interface Tree {
  roots: string[]
  dev: string[]
  deps: Record<string, string[]>
}

const MJML: Tree = {
  roots: ['mjml'],
  dev: ['typescript'],
  deps: {
    mjml: ['mjml-core'],
    'mjml-core': ['juice'],
    juice: ['cheerio'],
    cheerio: ['cheerio-select'],
    'cheerio-select': ['css-what'],
    'css-what': [],
    typescript: [],
  },
}

const CHAIN = ['mjml', 'mjml-core', 'juice', 'cheerio', 'cheerio-select', 'css-what']

/** The provenance of `CHAIN`, whatever the lock file format. */
const MJML_EXPECTED: Sent[] = CHAIN.map((name, index) => ({
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  direct: index === 0,
  via: index === 0 ? [] : ['mjml'],
  ...(index === 0 ? {} : { path: CHAIN.slice(0, index) }),
})).toSorted((a, b) => (a.name < b.name ? -1 : 1))

const names = (tree: Tree) => [...new Set([...Object.keys(tree.deps), ...tree.roots, ...tree.dev])]

const manifest = (tree: Tree) =>
  JSON.stringify({
    name: 'app',
    version: '1.0.0',
    dependencies: Object.fromEntries(tree.roots.map((name) => [name, '^1.0.0'])),
    devDependencies: Object.fromEntries(tree.dev.map((name) => [name, '^1.0.0'])),
  })

const npmUrl = (name: string) => `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`

const rangesOf = (list: string[] = []) => Object.fromEntries(list.map((name) => [name, '^1.0.0']))

/** The `importers` block of a pnpm lock file. */
const importer = (title: string, list: string[]) =>
  list.length === 0
    ? ''
    : `    ${title}:\n${list.map((name) => `      ${name}:\n        specifier: ^1.0.0\n        version: 1.0.0\n`).join('')}`

type Writer = (tree: Tree) => Record<string, string>

const FORMATS: Record<string, Writer> = {
  'package-lock.json': (tree) => ({
    'package.json': manifest(tree),
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'app',
          dependencies: rangesOf(tree.roots),
          devDependencies: rangesOf(tree.dev),
        },
        ...Object.fromEntries(
          names(tree).map((name) => [
            `node_modules/${name}`,
            {
              version: '1.0.0',
              resolved: npmUrl(name),
              ...(tree.dev.includes(name) ? { dev: true } : {}),
              dependencies: rangesOf(tree.deps[name]),
            },
          ]),
        ),
      },
    }),
  }),
  'pnpm-lock.yaml (v9)': (tree) => {
    const snapshot = (name: string) => {
      const list = tree.deps[name] ?? []
      const deps = list.map((dep) => `      ${dep}: 1.0.0\n`).join('')
      return `  ${name}@1.0.0:\n${list.length === 0 ? '    {}\n' : `    dependencies:\n${deps}`}`
    }
    return {
      'package.json': manifest(tree),
      'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nimporters:\n  .:\n${importer('dependencies', tree.roots)}${importer('devDependencies', tree.dev)}\npackages:\n${names(
        tree,
      )
        .map((name) => `  ${name}@1.0.0:\n    resolution: {integrity: sha512-abc}\n`)
        .join('')}\nsnapshots:\n${names(tree).map(snapshot).join('')}`,
    }
  },
  'pnpm-lock.yaml (v6)': (tree) => {
    const production = new Set<string>()
    const queue = [...tree.roots]
    while (queue.length > 0) {
      const name = queue.pop() as string
      if (production.has(name)) continue
      production.add(name)
      queue.push(...(tree.deps[name] ?? []))
    }
    const entry = (name: string) => {
      const list = tree.deps[name] ?? []
      const deps = list.map((dep) => `      ${dep}: 1.0.0\n`).join('')
      return `  /${name}@1.0.0:\n    resolution: {integrity: sha512-abc}\n${list.length === 0 ? '' : `    dependencies:\n${deps}`}    dev: ${production.has(name) ? 'false' : 'true'}\n\n`
    }
    return {
      'package.json': manifest(tree),
      'pnpm-lock.yaml': `lockfileVersion: '6.0'\n\nimporters:\n  .:\n${importer('dependencies', tree.roots)}${importer('devDependencies', tree.dev)}\npackages:\n\n${names(tree).map(entry).join('')}`,
    }
  },
  'yarn.lock (v1)': (tree) => ({
    'package.json': manifest(tree),
    'yarn.lock': `# yarn lockfile v1\n\n${names(tree)
      .map((name) => {
        const list = tree.deps[name] ?? []
        const deps = list.map((dep) => `    ${dep} "^1.0.0"\n`).join('')
        return `${name}@^1.0.0:\n  version "1.0.0"\n  resolved "${npmUrl(name)}#abc"\n${list.length === 0 ? '' : `  dependencies:\n${deps}`}\n`
      })
      .join('')}`,
  }),
  'yarn.lock (Berry)': (tree) => ({
    'package.json': manifest(tree),
    'yarn.lock': `__metadata:\n  version: 8\n\n${names(tree)
      .map((name) => {
        const list = tree.deps[name] ?? []
        const deps = list.map((dep) => `      ${dep}: ^1.0.0\n`).join('')
        return `"${name}@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "${name}@npm:1.0.0"\n${list.length === 0 ? '' : `  dependencies:\n${deps}`}  languageName: node\n  linkType: hard\n\n`
      })
      .join('')}`,
  }),
  'bun.lock': (tree) => ({
    'package.json': manifest(tree),
    'bun.lock': JSON.stringify({
      lockfileVersion: 1,
      workspaces: {
        '': {
          name: 'app',
          dependencies: rangesOf(tree.roots),
          devDependencies: rangesOf(tree.dev),
        },
      },
      packages: Object.fromEntries(
        names(tree).map((name) => [
          name,
          [`${name}@1.0.0`, '', { dependencies: rangesOf(tree.deps[name]) }, 'sha512-abc'],
        ]),
      ),
    }),
  }),
}

describe('deps upload: provenance of npm packages', () => {
  test('sends direct, via and the shortest path of each npm package (pnpm)', async () => {
    const dir = directory(FORMATS['pnpm-lock.yaml (v9)']?.(MJML) ?? {})
    const result = await upload(['--dir', dir])
    expect(result.code).toBe(0)
    expect(byName('css-what')).toEqual({
      ecosystem: 'npm',
      name: 'css-what',
      version: '1.0.0',
      direct: false,
      via: ['mjml'],
      path: ['mjml', 'mjml-core', 'juice', 'cheerio', 'cheerio-select'],
    })
    expect(byName('mjml')).toEqual({
      ecosystem: 'npm',
      name: 'mjml',
      version: '1.0.0',
      direct: true,
      via: [],
    })
    expect(byName('typescript')).toBeUndefined()
  })

  test('gives the same provenance with package-lock.json, pnpm v6, yarn v1, yarn berry and bun', async () => {
    for (const [format, write] of Object.entries(FORMATS)) {
      start()
      const result = await upload(['--dir', directory(write(MJML))])
      expect(result.code, format).toBe(0)
      expect(sent(), format).toEqual(MJML_EXPECTED)
    }
  })

  test('sends direct: true for a package both declared and reached through another one', async () => {
    const tree: Tree = { ...MJML, roots: ['mjml', 'cheerio'] }
    for (const format of ['package-lock.json', 'pnpm-lock.yaml (v9)']) {
      start()
      const result = await upload(['--dir', directory(FORMATS[format]?.(tree) ?? {})])
      expect(result.code, format).toBe(0)
      expect(byName('cheerio'), format).toEqual({
        ecosystem: 'npm',
        name: 'cheerio',
        version: '1.0.0',
        direct: true,
        via: ['mjml'],
      })
      // The shortest path wins: through the declared cheerio, not through mjml.
      expect(byName('css-what'), format).toMatchObject({
        direct: false,
        via: ['cheerio', 'mjml'],
        path: ['cheerio', 'cheerio-select'],
      })
    }
  })

  test('sends the list without provenance when Errilo refuses it', async () => {
    start({ refuseProvenance: true })
    const result = await upload(['--dir', directory(FORMATS['pnpm-lock.yaml (v9)']?.(MJML) ?? {})])
    expect(result.code).toBe(0)
    expect(errilo.requests).toHaveLength(2)
    expect(sent(0).some((entry) => 'direct' in entry)).toBe(true)
    for (const entry of sent(1)) {
      expect(Object.keys(entry).toSorted()).toEqual(['ecosystem', 'name', 'version'])
    }
    expect(sent(1)).toHaveLength(sent(0).length)
    expect(result.stdout).toContain(
      'Errilo refused the provenance of the packages (an older version?): the list was sent without it.\n',
    )
    expect(result.stdout.split('\n').filter((line) => line.includes('refused'))).toHaveLength(1)
  })

  test('shows via and the path in --dry-run', async () => {
    const dir = directory(FORMATS['package-lock.json']?.(MJML) ?? {})
    const result = await upload(['--dir', dir, '--dry-run'])
    expect(result.code).toBe(0)
    expect(errilo.requests).toHaveLength(0)
    expect(result.stdout).toContain(
      '  npm css-what 1.0.0  via mjml: mjml > mjml-core > juice > cheerio > cheerio-select\n',
    )
    expect(result.stdout).toContain('  npm mjml 1.0.0\n')
  })

  test('forbidden: a path never goes through a development dependency', async () => {
    // `typescript` (development) reaches `css-what` in one link; production needs five.
    const tree: Tree = { ...MJML, deps: { ...MJML.deps, typescript: ['css-what'] } }
    for (const format of ['package-lock.json', 'pnpm-lock.yaml (v9)', 'pnpm-lock.yaml (v6)']) {
      start()
      const result = await upload(['--dir', directory(FORMATS[format]?.(tree) ?? {})])
      expect(result.code, format).toBe(0)
      expect(byName('css-what'), format).toMatchObject({
        via: ['mjml'],
        path: ['mjml', 'mjml-core', 'juice', 'cheerio', 'cheerio-select'],
      })
      expect(JSON.stringify(body()), format).not.toContain('typescript')
    }
  })

  test('forbidden: via and path never name a package that is not sent', async () => {
    const fileEntry = (resolved: string, dependencies: string[] = []) => ({
      version: '1.0.0',
      resolved,
      dependencies: rangesOf(dependencies),
    })
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', dependencies: rangesOf(['pub', 'priv', 'loc']) },
        'node_modules/pub': fileEntry(npmUrl('pub')),
        'node_modules/priv': fileEntry('https://npm.internal.example/priv/-/priv-1.0.0.tgz', [
          'behind-private',
        ]),
        'node_modules/behind-private': fileEntry(npmUrl('behind-private')),
        'node_modules/loc': fileEntry('file:vendor/loc-1.0.0.tgz', ['behind-local']),
        'node_modules/behind-local': fileEntry(npmUrl('behind-local')),
      },
    }
    const dir = directory({
      'package.json': JSON.stringify({ name: 'app' }),
      'package-lock.json': JSON.stringify(lock),
    })
    const result = await upload(['--dir', dir])
    expect(result.code).toBe(0)
    expect(sent().map((entry) => entry.name)).toEqual(['behind-local', 'behind-private', 'pub'])
    for (const name of ['behind-private', 'behind-local']) {
      expect(byName(name)).toEqual({
        ecosystem: 'npm',
        name,
        version: '1.0.0',
        direct: false,
        via: [],
      })
    }
    const serialized = JSON.stringify(body())
    expect(serialized).not.toContain('priv"')
    expect(serialized).not.toContain('"loc')
  })

  test('forbidden: a path longer than 32 links is not sent', async () => {
    const chain = Array.from({ length: 34 }, (_, index) => `p${index}`)
    const tree: Tree = {
      roots: ['p0'],
      dev: [],
      deps: Object.fromEntries(
        chain.map((name, index) => [
          name,
          index + 1 < chain.length ? [chain[index + 1] as string] : [],
        ]),
      ),
    }
    // `p${k}` sits behind k links: p32 is the deepest with a legal path, p33 has 33.
    for (const format of ['package-lock.json', 'pnpm-lock.yaml (v9)', 'bun.lock']) {
      start()
      const result = await upload(['--dir', directory(FORMATS[format]?.(tree) ?? {})])
      expect(result.code, format).toBe(0)
      expect(byName('p32')?.path, format).toEqual(chain.slice(0, 32))
      expect(byName('p33'), format).toEqual({
        ecosystem: 'npm',
        name: 'p33',
        version: '1.0.0',
        direct: false,
        via: ['p0'],
      })
    }
  })

  test('forbidden: a cycle ends', async () => {
    const tree: Tree = { roots: ['a'], dev: [], deps: { a: ['b'], b: ['a', 'c'], c: [] } }
    for (const [format, write] of Object.entries(FORMATS)) {
      start()
      const result = await upload(['--dir', directory(write(tree))])
      expect(result.code, format).toBe(0)
      expect(
        sent().map(({ name, direct, via, path }) => ({ name, direct, via, path })),
        format,
      ).toEqual([
        { name: 'a', direct: true, via: [], path: undefined },
        { name: 'b', direct: false, via: ['a'], path: ['a'] },
        { name: 'c', direct: false, via: ['a'], path: ['a', 'b'] },
      ])
    }
  })
})
