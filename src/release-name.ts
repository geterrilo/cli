import type { Env } from './config.ts'
import { CliError } from './errors.ts'
import { type GitHead, GitRepository } from './git.ts'
import { oneLine } from './text.ts'

/** A release name and where it comes from, as `release propose-version --json` prints them. */
export interface ProposedVersion {
  version: string
  /** `git`, or a variable with its host: `GITHUB_SHA (GitHub Actions)`. */
  source: string
}

export interface ReadableVersion extends ProposedVersion {
  /** The commit date could not be read: `version` is the full SHA given by the CI. */
  fallback: boolean
}

interface HostVariable {
  name: string
  /** What Sentry CLI v4 shows after the name. */
  host?: string
  /** The value is not a commit. */
  notACommit?: true
}

/** Variables read by `sentry release propose-version`, in its order (observed with 4.9.0). */
const HOST_VARIABLES: readonly HostVariable[] = [
  { name: 'SENTRY_RELEASE', notACommit: true },
  { name: 'SOURCE_VERSION', host: 'Heroku' },
  { name: 'HEROKU_BUILD_COMMIT' },
  { name: 'HEROKU_SLUG_COMMIT' },
  { name: 'CODEBUILD_RESOLVED_SOURCE_VERSION', host: 'AWS' },
  { name: 'CIRCLE_SHA1', host: 'CircleCI' },
  { name: 'CF_PAGES_COMMIT_SHA', host: 'Cloudflare' },
  { name: 'GAE_DEPLOYMENT_ID', host: 'Google App Engine', notACommit: true },
  { name: 'GITHUB_SHA', host: 'GitHub Actions' },
  { name: 'VERCEL_GIT_COMMIT_SHA', host: 'Vercel' },
  { name: 'RENDER_GIT_COMMIT', host: 'Render' },
  { name: 'NETLIFY_COMMIT_SHA', host: 'Netlify' },
  { name: 'CI_COMMIT_SHA', host: 'GitLab CI' },
  { name: 'BITBUCKET_COMMIT', host: 'Bitbucket Pipelines' },
  { name: 'TRAVIS_COMMIT', host: 'Travis CI' },
]

const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** The first variable that is set (blank counts as unset) and accepted. */
function fromEnvironment(
  env: Env,
  accepts: (variable: HostVariable, value: string) => boolean,
): ProposedVersion | undefined {
  for (const variable of HOST_VARIABLES) {
    const version = env[variable.name]?.trim()
    if (!version || !accepts(variable, version)) continue
    const source = variable.host ? `${variable.name} (${variable.host})` : variable.name
    return { version, source }
  }
  return undefined
}

/** The commit of the checkout, or undefined when git cannot tell (none, not installed...). */
function readHead(cwd: string): GitHead | undefined {
  try {
    return new GitRepository(cwd).head()
  } catch {
    return undefined
  }
}

const NO_COMMIT =
  'no commit found: run it in a git checkout that has a commit, or set the commit variable of your CI (GITHUB_SHA, CI_COMMIT_SHA...)'

/** The version `sentry release propose-version` proposes: a variable of the host, else HEAD. */
export function proposeVersion(env: Env, cwd: string): ProposedVersion {
  const given = fromEnvironment(env, () => true)
  if (given) {
    // It goes into `$(...)`, a path and the terminal: one line only.
    if (oneLine(given.version) !== given.version) {
      throw new CliError(`invalid version in ${given.source}: it holds a control character`)
    }
    return given
  }
  const head = readHead(cwd)
  if (!head) throw new CliError(NO_COMMIT)
  return { version: head.sha, source: 'git' }
}

const twoDigits = (value: number) => String(value).padStart(2, '0')

/**
 * `2026.52.32020+a1b2c3d`: ISO year, ISO week, then the weekday (1 is Monday) followed by the
 * hour and minutes, all in UTC, and the first 7 characters of the commit. It depends on the
 * commit alone, never on the history, the clock or the time zone of the machine. The third
 * number never starts with a zero, so the version is valid SemVer.
 */
export function calendarVersion(head: GitHead): string {
  const { committedAt, sha } = head
  const weekday = committedAt.getUTCDay() || 7
  // The Thursday of a week is always in the ISO year that the week belongs to.
  const thursday = new Date(committedAt)
  thursday.setUTCDate(thursday.getUTCDate() + 4 - weekday)
  const year = thursday.getUTCFullYear()
  const dayOfYear = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / 86_400_000)
  const week = Math.floor(dayOfYear / 7) + 1
  const time = `${twoDigits(committedAt.getUTCHours())}${twoDigits(committedAt.getUTCMinutes())}`
  return `${year}.${week}.${weekday}${time}+${sha.slice(0, 7)}`
}

/**
 * The readable name of the commit of the checkout. Without a commit git can read, the full SHA
 * given by the CI: a release named after a hash is better than no deploy, and Errilo reads the
 * commit from such a name. SENTRY_RELEASE is not looked at: a caller that honors it does so first.
 */
export function readableVersion(env: Env, cwd: string): ReadableVersion {
  const head = readHead(cwd)
  if (head) return { version: calendarVersion(head), source: 'git', fallback: false }
  const given = fromEnvironment(
    env,
    (variable, value) => !variable.notACommit && FULL_SHA.test(value),
  )
  if (!given) throw new CliError(NO_COMMIT)
  return { ...given, version: given.version.toLowerCase(), fallback: true }
}

/** Longest release name Errilo stores. */
const MAX_NAME_LENGTH = 200

/**
 * Why Errilo would refuse this release name (the rules of Sentry), or undefined when it is fine.
 * The message never shows the name: it may hold control characters.
 */
export function invalidReleaseName(name: string): string | undefined {
  if (name.trim() === '') return 'the name is empty'
  if (name.trim() !== name) return 'the name starts or ends with a space'
  if (oneLine(name) !== name) return 'the name holds a control character'
  if (!name.isWellFormed()) return 'the name is not valid Unicode'
  if (/[\\/]/.test(name)) return 'the name holds a slash or a backslash'
  if (name === '.' || name === '..' || name === 'latest') return `'${name}' is a reserved name`
  if (name.length > MAX_NAME_LENGTH) return `the name is over ${MAX_NAME_LENGTH} characters`
  return undefined
}
