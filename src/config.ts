import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { LoginToken } from './credentials.ts'
import { CliError } from './errors.ts'

/** Used when no URL is configured. Never `sentry.io`. */
export const DEFAULT_URL = 'https://app.errilo.com'

/** Sentry CLI's configuration file, read from the current directory up to the root, then `~`. */
export const RC_FILE = '.sentryclirc'

/**
 * Priority of a source, lowest wins: command line, then `ERRILO_*`, then `SENTRY_*`,
 * then configuration files (the closest first), then the built-in default.
 */
const Rank = { Flag: 0, ErriloEnv: 1, SentryEnv: 2, File: 3, Login: 4, Default: 5 } as const

export interface Setting {
  value: string
  /** Where the value comes from: `--org`, `SENTRY_ORG`, a file path, `default`. */
  source: string
  rank: number
}

export interface Config {
  url: Setting
  authToken: Setting | undefined
  /** E-mail of the user of `errilo-cli auth login`, when its token is the one used. */
  user?: string
  org: Setting | undefined
  project: Setting | undefined
}

/** What an upload to a project needs and the configuration does not give, with how to set it. */
export function missingSettings(config: Config): string[] {
  const missing: string[] = []
  if (!config.authToken) missing.push('auth token (SENTRY_AUTH_TOKEN)')
  if (!config.org) missing.push('organization (SENTRY_ORG or --org)')
  if (!config.project) missing.push('project (SENTRY_PROJECT or --project)')
  return missing
}

export type Env = Readonly<Record<string, string | undefined>>

export interface ConfigInput {
  /** Values of the global options `--org` and `--project`. */
  flags: { org?: string | undefined; project?: string | undefined }
  env: Env
  cwd: string
  homeDir: string
  /** Origin of the active login of `errilo-cli auth login`: the URL when none is configured. */
  loginUrl?: string | undefined
  /**
   * The token of `errilo-cli auth login` for the resolved URL, read before (it may come from the
   * keychain, which is asynchronous). As in Sentry CLI v4, it comes before the other tokens, unless
   * `SENTRY_FORCE_ENV_TOKEN` (or `ERRILO_FORCE_ENV_TOKEN`) is set; it is never used for another
   * server than its own.
   */
  login?: LoginToken | undefined
}

/** `1`, `true`, `yes` or `on`. */
function isTrue(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? '')
}

/** `SENTRY_FORCE_ENV_TOKEN`: the token of the configuration wins over the one of the stored login. */
export function forcesEnvToken(env: Env): boolean {
  return isTrue(env.SENTRY_FORCE_ENV_TOKEN) || isTrue(env.ERRILO_FORCE_ENV_TOKEN)
}

/** One key of the configuration, in every place it can be set, by priority. */
interface Key {
  flag?: 'org' | 'project'
  errilo: readonly string[]
  sentry: readonly string[]
  /** `section.key` in `.sentryclirc`. */
  file: string
}

const KEYS = {
  url: { errilo: ['ERRILO_URL'], sentry: ['SENTRY_HOST', 'SENTRY_URL'], file: 'defaults.url' },
  authToken: {
    errilo: ['ERRILO_AUTH_TOKEN'],
    sentry: ['SENTRY_AUTH_TOKEN', 'SENTRY_TOKEN'],
    file: 'auth.token',
  },
  org: { flag: 'org', errilo: ['ERRILO_ORG'], sentry: ['SENTRY_ORG'], file: 'defaults.org' },
  project: {
    flag: 'project',
    errilo: ['ERRILO_PROJECT'],
    sentry: ['SENTRY_PROJECT'],
    file: 'defaults.project',
  },
} as const satisfies Record<string, Key>

/** Resolves the configuration the way Sentry CLI v4 does, with `ERRILO_*` variables on top. */
export function resolveConfig(input: ConfigInput): Config {
  const files = readRcFiles(input.cwd, input.homeDir)
  const lookup = (key: Key): Setting | undefined => {
    const flag = key.flag && input.flags[key.flag]
    if (flag) return { value: flag, source: `--${key.flag}`, rank: Rank.Flag }
    for (const name of key.errilo) {
      const value = input.env[name]
      if (value) return { value, source: name, rank: Rank.ErriloEnv }
    }
    for (const name of key.sentry) {
      const value = input.env[name]
      if (value) return { value, source: name, rank: Rank.SentryEnv }
    }
    for (const file of files) {
      const value = file.values.get(key.file)
      if (value) return { value, source: file.path, rank: Rank.File }
    }
    return undefined
  }

  const url =
    lookup(KEYS.url) ??
    (input.loginUrl
      ? { value: input.loginUrl, source: 'errilo-cli auth login', rank: Rank.Login }
      : { value: DEFAULT_URL, source: 'default', rank: Rank.Default })
  url.value = normalizeUrl(url)

  let org = lookup(KEYS.org)
  let project = lookup(KEYS.project)

  // `org/project` in the project: its organization wins over one set with a lower or equal priority.
  if (project?.value.includes('/')) {
    const [orgSlug, projectSlug] = splitOnce(project.value)
    if (!orgSlug || !projectSlug) {
      throw new CliError(
        `invalid project '${project.value}' (${project.source}): expected <org>/<project>`,
      )
    }
    if (!org || project.rank <= org.rank) org = { ...project, value: orgSlug }
    project = { ...project, value: projectSlug }
  }

  const authToken = lookup(KEYS.authToken)
  const login = input.login?.origin === new URL(url.value).origin ? input.login : undefined
  if (login && !(authToken && forcesEnvToken(input.env))) {
    return {
      url,
      authToken: { value: login.token, source: login.source, rank: Rank.Login },
      ...(login.user ? { user: login.user } : {}),
      org,
      project,
    }
  }
  return { url, authToken, org, project }
}

function normalizeUrl(setting: Setting): string {
  let url: URL
  try {
    url = new URL(setting.value)
  } catch {
    throw new CliError(`invalid URL '${setting.value}' (${setting.source})`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError(`invalid URL '${setting.value}' (${setting.source}): expected http or https`)
  }
  return url.href.replace(/\/+$/, '')
}

function splitOnce(value: string): [string, string] {
  const index = value.indexOf('/')
  return [value.slice(0, index), value.slice(index + 1)]
}

interface RcFile {
  path: string
  values: Map<string, string>
}

/** `.sentryclirc` files from the closest to the farthest, then the one in the home directory. */
export function readRcFiles(cwd: string, homeDir: string): RcFile[] {
  const paths: string[] = []
  let directory = resolve(cwd)
  while (true) {
    paths.push(join(directory, RC_FILE))
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  const home = join(resolve(homeDir), RC_FILE)
  if (!paths.includes(home)) paths.push(home)

  return paths
    .filter((path) => existsSync(path))
    .map((path) => ({ path, values: parseIni(readFileSync(path, 'utf8')) }))
}

/**
 * Parses an INI file into `section.key` → value. Comments start with `;` or `#`.
 * Lines that are not a section or a `key = value` pair are ignored, as Sentry CLI ignores
 * keys it does not know.
 */
export function parseIni(text: string): Map<string, string> {
  const values = new Map<string, string>()
  let section = ''
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      section = (header[1] as string).trim().toLowerCase()
      continue
    }
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = unquote(line.slice(separator + 1).trim())
    values.set(section ? `${section}.${key}` : key, value)
  }
  return values
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value)
  return quoted ? (quoted[2] as string) : value
}

/** A token is never shown, not even in part. */
export const MASKED_TOKEN = '********'
