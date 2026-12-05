import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Env } from '../config.ts'
import { readDebugIdComment } from '../sourcemap/debug-id.ts'
import { DEFAULT_EXTENSIONS, scanDirectory } from '../sourcemap/files.ts'
import { type Check, check, messageOf } from './check.ts'

/** A Sentry package found in the project, with its installed (or else declared) version. */
interface Package {
  name: string
  version: string | undefined
}

/** npm packages of Sentry that are not an SDK. */
const NOT_AN_SDK = /^@sentry\/(cli(-.*)?|.*-plugin|bundler-plugin-core|wizard|types|utils|core)$/
const BUILD_PLUGINS = /^@sentry\/(vite|webpack|rollup|esbuild)-plugin$/
/** SDKs whose framework integration uploads the source maps at build time. */
const FRAMEWORK_SDKS =
  /^@sentry\/(nextjs|sveltekit|nuxt|astro|remix|react-router|solidstart|tanstackstart-react|gatsby)$/
/** Build directories looked for when `--build` is not given, in this order. */
const BUILD_DIRECTORIES = ['dist', 'build', 'out', '.output', '.next', '.svelte-kit/output']

/** Reads a file of the project, or undefined. Never follows a symbolic link. */
function readProjectFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function readJson(path: string): Record<string, unknown> | undefined {
  const text = readProjectFile(path)
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

const listPackages = (packages: readonly Package[]) =>
  packages
    .map((found) => (found.version ? `${found.name} ${found.version}` : found.name))
    .join(', ')

/** `@sentry/*` packages of `package.json`, with the version installed in `node_modules`. */
function npmPackages(cwd: string): Package[] {
  const manifest = readJson(join(cwd, 'package.json'))
  if (!manifest) return []
  const declared: Record<string, unknown> = {
    ...(manifest.devDependencies as Record<string, unknown> | undefined),
    ...(manifest.dependencies as Record<string, unknown> | undefined),
  }
  return Object.keys(declared)
    .filter((name) => name.startsWith('@sentry/'))
    .toSorted()
    .map((name) => {
      const installed = readJson(join(cwd, 'node_modules', ...name.split('/'), 'package.json'))
      const version = installed?.version ?? declared[name]
      return { name, version: typeof version === 'string' ? version : undefined }
    })
}

/** `sentry-sdk` in `requirements*.txt`, `pyproject.toml` or `Pipfile`. */
function pythonPackages(cwd: string): Package[] {
  for (const file of ['requirements.txt', 'requirements-prod.txt', 'pyproject.toml', 'Pipfile']) {
    const text = readProjectFile(join(cwd, file))
    const match = text && /\bsentry-sdk(?:\[[^\]]*\])?\s*["']?\s*([=<>~!]=?\s*[\w.*]+)?/.exec(text)
    if (match) return [{ name: 'sentry-sdk', version: match[1]?.replaceAll(/\s/g, '') }]
  }
  return []
}

/** `sentry/*` packages of `composer.json`, with the version locked in `composer.lock`. */
function composerPackages(cwd: string): Package[] {
  const manifest = readJson(join(cwd, 'composer.json'))
  if (!manifest) return []
  const lock = readJson(join(cwd, 'composer.lock'))
  const locked = new Map(
    ((lock?.packages as { name?: unknown; version?: unknown }[] | undefined) ?? []).map((entry) => [
      entry.name,
      entry.version,
    ]),
  )
  const declared = (manifest.require as Record<string, unknown> | undefined) ?? {}
  return Object.keys(declared)
    .filter((name) => name.startsWith('sentry/'))
    .toSorted()
    .map((name) => {
      const version = locked.get(name) ?? declared[name]
      return { name, version: typeof version === 'string' ? version : undefined }
    })
}

/**
 * What the project in `cwd` uses: the Sentry SDK and its version, the build plugin, the source
 * maps of the build, and Sentry CLI. Only reads files of the project; runs nothing.
 */
export function checkProjectFiles(cwd: string, env: Env, buildDir: string | undefined): Check[] {
  const npm = npmPackages(cwd)
  const jsSdks = npm.filter((found) => !NOT_AN_SDK.test(found.name))
  const sdks = [...jsSdks, ...pythonPackages(cwd), ...composerPackages(cwd)]
  const checks: Check[] = []

  checks.push(
    sdks.length > 0
      ? check('sdk', 'Sentry SDK', 'ok', listPackages(sdks))
      : check(
          'sdk',
          'Sentry SDK',
          'warn',
          `none found in ${cwd} (package.json, requirements.txt, pyproject.toml, Pipfile, composer.json)`,
          'Run doctor from the directory of the app, or install the Sentry SDK of its platform: Errilo receives its events.',
        ),
  )

  if (jsSdks.length > 0) {
    const plugins = npm.filter(
      (found) => BUILD_PLUGINS.test(found.name) || FRAMEWORK_SDKS.test(found.name),
    )
    checks.push(
      plugins.length > 0
        ? check('build-plugin', 'Build plugin', 'ok', listPackages(plugins))
        : check(
            'build-plugin',
            'Build plugin',
            'warn',
            'no Sentry build plugin: source maps are not uploaded at build time',
            'Add the plugin of the bundler (@sentry/vite-plugin, @sentry/webpack-plugin...), or run errilo-cli sourcemap inject then upload after the build.',
          ),
    )
  }

  checks.push(checkBuild(cwd, buildDir, jsSdks.length > 0))

  const cli = npm.filter((entry) => entry.name === '@sentry/cli')
  const path = env.PATH ?? env.Path
  const onPath = ['sentry', 'sentry-cli']
    .map((name) => (path ? Bun.which(name, { PATH: path }) : null))
    .filter((found): found is string => found !== null)
  // Sentry CLI is never run: it may contact sentry.io (update check). Its version is read from
  // node_modules; on the PATH, only where it is.
  const installed = [
    ...cli.map((entry) => listPackages([entry])),
    ...onPath.map((file) => `on the PATH: ${file}`),
  ]
  checks.push(
    check(
      'sentry-cli',
      'Sentry CLI',
      'info',
      installed.length > 0
        ? `${installed.join('; ')} (errilo-cli replaces the sentry command; the build plugins still use @sentry/cli)`
        : 'not installed',
    ),
  )
  return checks
}

/** The JavaScript of the build, with source maps and debug IDs. */
function checkBuild(cwd: string, buildDir: string | undefined, hasJsSdk: boolean): Check {
  const title = 'Source maps'
  const directory =
    buildDir ?? BUILD_DIRECTORIES.find((candidate) => isDirectory(resolve(cwd, candidate)))
  if (!directory) {
    return check(
      'sourcemaps',
      title,
      hasJsSdk ? 'warn' : 'skip',
      `no build directory found (${BUILD_DIRECTORIES.join(', ')})`,
      hasJsSdk ? 'Build the app first, or give the directory with --build <dir>.' : undefined,
    )
  }
  let scan: ReturnType<typeof scanDirectory>
  try {
    scan = scanDirectory(resolve(cwd, directory), {
      extensions: DEFAULT_EXTENSIONS,
      ignore: ['node_modules/'],
      ignoreFiles: [],
    })
  } catch (error) {
    return check(
      'sourcemaps',
      title,
      'fail',
      messageOf(error),
      'Give the build directory with --build <dir>.',
    )
  }
  const files = scan.pairs.length + scan.unpaired.length
  if (files === 0) {
    return check('sourcemaps', title, 'skip', `${directory}: no JavaScript file`)
  }
  const withDebugId = scan.pairs.filter((pair) => {
    try {
      return readDebugIdComment(readFileSync(pair.code.path, 'utf8')) !== undefined
    } catch {
      // Gone or unreadable since the scan: counted without a debug ID.
      return false
    }
  }).length
  const detail = `${directory}: ${files} JavaScript file${files === 1 ? '' : 's'}, ${scan.pairs.length} with a source map, ${withDebugId} with a debug ID`
  if (scan.pairs.length === 0) {
    return check(
      'sourcemaps',
      title,
      'warn',
      detail,
      "Enable the source maps of the build (Vite: build.sourcemap: 'hidden'; webpack: devtool: 'hidden-source-map'): without them, stack traces stay minified.",
    )
  }
  if (withDebugId < scan.pairs.length) {
    return check(
      'sourcemaps',
      title,
      'warn',
      detail,
      `Run errilo-cli sourcemap inject ${directory} then errilo-cli sourcemap upload ${directory} before deploying, or use the build plugin.`,
    )
  }
  return check('sourcemaps', title, 'ok', detail)
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && lstatSync(path).isDirectory()
  } catch {
    return false
  }
}
