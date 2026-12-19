import type { Env } from '../config.ts'
import { CliError } from '../errors.ts'
import type { DirectoryReader } from './files.ts'
import type { Origin } from './types.ts'
import { isObject, objectAt, stringAt } from './types.ts'

const PUBLIC_NPM_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com'])

/** Prefixes of a source that is on this machine: never sent, even with `--include-private`. */
const LOCAL_PREFIXES = ['file:', 'link:', 'workspace:', 'portal:', 'exec:', './', '../', '/', '~']

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/** Whether a package URL (`resolved`, `tarball`) is on the public registry of npm or Yarn. */
export function isPublicNpmUrl(value: string): boolean {
  const url = parseUrl(value)
  return url?.protocol === 'https:' && url.port === '' && PUBLIC_NPM_HOSTS.has(url.hostname)
}

/** Whether the URL of a registry setting is the public registry itself (not a path under it). */
function isPublicNpmRegistry(value: string): boolean {
  const url = parseUrl(value)
  return isPublicNpmUrl(value) && url !== undefined && /^\/*$/.test(url.pathname)
}

/**
 * The origin of an npm package from its `resolved` URL (or `tarball`). Nothing noted: the
 * registry settings of the directory decide. Anything but the public registry is private,
 * git dependencies and tarballs of other hosts included.
 */
export function npmSourceOrigin(resolved: string | undefined): Origin {
  const value = resolved?.trim()
  if (value === undefined || value === '') return 'unrecorded'
  if (LOCAL_PREFIXES.some((prefix) => value.startsWith(prefix))) return 'local'
  return isPublicNpmUrl(value) ? 'public' : 'private'
}

export function isPublicPypi(url: string): boolean {
  const parsed = parseUrl(url)
  return (
    parsed?.protocol === 'https:' &&
    parsed.hostname === 'pypi.org' &&
    parsed.port === '' &&
    /^\/simple\/?$/.test(parsed.pathname)
  )
}

export function isPublicCratesSource(source: string): boolean {
  return (
    source === 'registry+https://github.com/rust-lang/crates.io-index' ||
    source === 'sparse+https://index.crates.io/'
  )
}

interface Setting {
  isPublic: boolean
  /** Where it was read: a file name, never its content. */
  source: string
}

/**
 * The npm registries a directory configures (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`
 * and the environment), for the packages whose lock file does not note their registry. Only the
 * registry keys are read; the rest of these files (they may hold `_authToken`) is dropped at
 * once, and no registry URL is ever kept for display.
 */
export class NpmRegistrySettings {
  readonly #defaults: Setting[] = []
  readonly #scopes = new Map<string, Setting[]>()
  /** A setting that cannot be known (a link, an unset `${VAR}`): its packages count as private. */
  readonly #unknown: string[] = []

  addDefault(url: string | undefined, source: string): void {
    if (url === undefined) this.#unknown.push(source)
    else this.#defaults.push({ isPublic: isPublicNpmRegistry(url), source })
  }

  addScope(scope: string, url: string | undefined, source: string): void {
    const key = (scope.startsWith('@') ? scope : `@${scope}`).toLowerCase()
    if (url === undefined) {
      this.#unknown.push(source)
      return
    }
    const list = this.#scopes.get(key) ?? []
    list.push({ isPublic: isPublicNpmRegistry(url), source })
    this.#scopes.set(key, list)
  }

  addUnknown(source: string): void {
    this.#unknown.push(source)
  }

  /** Public or private for a package of a lock file that does not note its registry. */
  decide(name: string): { origin: 'public' | 'private'; source: string | undefined } {
    const unknown = this.#unknown[0]
    if (unknown !== undefined) return { origin: 'private', source: unknown }
    const slash = name.indexOf('/')
    const scope = name.startsWith('@') && slash > 0 ? name.slice(0, slash).toLowerCase() : undefined
    const list = (scope && this.#scopes.get(scope)) || this.#defaults
    const privateOne = list.find((candidate) => !candidate.isPublic)
    return privateOne
      ? { origin: 'private', source: privateOne.source }
      : { origin: 'public', source: undefined }
  }
}

/** `${VAR}` and `${VAR:-default}` of a setting, from the environment; undefined when unset. */
function expand(value: string, env: Env): string | undefined {
  let unset = false
  const expanded = value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g,
    (_match, variable: string, fallback: string | undefined) => {
      const found = env[variable]
      if (found !== undefined && found !== '') return found
      if (fallback !== undefined) return fallback
      unset = true
      return ''
    },
  )
  return unset || expanded.includes('${') ? undefined : expanded
}

const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, '$2')

function readRc(
  settings: NpmRegistrySettings,
  text: string,
  source: string,
  env: Env,
  lineKey: (line: string) => { key: string; value: string } | undefined,
): void {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    const pair = lineKey(line)
    if (!pair) continue
    const { key } = pair
    const scope = /^(@[^:]+):registry$/.exec(key)?.[1]
    if (key !== 'registry' && !scope) continue
    const value = expand(unquote(pair.value.trim()), env)
    if (scope) settings.addScope(scope, value, source)
    else settings.addDefault(value, source)
  }
}

function setting(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  return isObject(value) ? stringAt(value, 'url') : undefined
}

/** Reads the registry settings of the directory. A file that cannot be parsed is an error. */
export function loadNpmRegistrySettings(reader: DirectoryReader, env: Env): NpmRegistrySettings {
  const settings = new NpmRegistrySettings()

  const npmrc = reader.read('.npmrc')
  if (npmrc.kind === 'unsafe') settings.addUnknown('.npmrc')
  if (npmrc.kind === 'ok') {
    readRc(settings, npmrc.text, '.npmrc', env, (line) => {
      const equals = line.indexOf('=')
      return equals > 0
        ? { key: line.slice(0, equals).trim(), value: line.slice(equals + 1) }
        : undefined
    })
  }

  const yarnrc = reader.read('.yarnrc')
  if (yarnrc.kind === 'unsafe') settings.addUnknown('.yarnrc')
  if (yarnrc.kind === 'ok') {
    readRc(settings, yarnrc.text, '.yarnrc', env, (line) => {
      const match = /^("(?:[^"\\]|\\.)*"|[^\s"]+)\s*:?\s+(.+)$/.exec(line)
      return match
        ? { key: unquote((match[1] as string).replace(/:$/, '')), value: match[2] as string }
        : undefined
    })
  }

  const yarnrcYml = reader.read('.yarnrc.yml')
  if (yarnrcYml.kind === 'unsafe') settings.addUnknown('.yarnrc.yml')
  if (yarnrcYml.kind === 'ok') {
    const data = parseOrFail('.yarnrc.yml', () => Bun.YAML.parse(yarnrcYml.text))
    const server = isObject(data) ? data.npmRegistryServer : undefined
    if (typeof server === 'string') settings.addDefault(expand(server, env), '.yarnrc.yml')
    const scopes = objectAt(data, 'npmScopes')
    for (const [scope, value] of Object.entries(scopes ?? {})) {
      const url = stringAt(value, 'npmRegistryServer')
      if (url !== undefined) settings.addScope(scope, expand(url, env), '.yarnrc.yml')
    }
  }

  const bunfig = reader.read('bunfig.toml')
  if (bunfig.kind === 'unsafe') settings.addUnknown('bunfig.toml')
  if (bunfig.kind === 'ok') {
    const data = parseOrFail('bunfig.toml', () => Bun.TOML.parse(bunfig.text))
    const install = objectAt(data, 'install')
    const registry = install ? setting(install.registry) : undefined
    if (install && 'registry' in install) {
      settings.addDefault(registry === undefined ? undefined : expand(registry, env), 'bunfig.toml')
    }
    for (const [scope, value] of Object.entries(objectAt(install, 'scopes') ?? {})) {
      const url = setting(value)
      settings.addScope(scope, url === undefined ? undefined : expand(url, env), 'bunfig.toml')
    }
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue
    const lower = key.toLowerCase()
    if (lower === 'npm_config_registry') settings.addDefault(value, 'the environment')
    else if (key === 'YARN_NPM_REGISTRY_SERVER' || key === 'BUN_CONFIG_REGISTRY') {
      settings.addDefault(value, 'the environment')
    } else {
      const scope = /^npm_config_(@[^:]+):registry$/.exec(lower)?.[1]
      if (scope) settings.addScope(scope, value, 'the environment')
    }
  }
  return settings
}

/** Runs a parser; its error names the file and never repeats a line of it. */
export function parseOrFail<T>(file: string, parse: () => T): T {
  try {
    return parse()
  } catch {
    throw new CliError(`cannot read ${file}: it is not valid`)
  }
}
