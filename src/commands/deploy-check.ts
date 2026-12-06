import { parseCommandArgs } from '../args.ts'
import type { Config } from '../config.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient, HttpError } from '../http.ts'
import { oneLine } from '../text.ts'
import { parseReleaseRef } from './release-common.ts'
import type { CommandContext } from './types.ts'

export const CHECK_HELP = `Usage: errilo-cli deploy check [<org>/]<version> [options]

Ask Errilo whether a release broke since a point in time: new issues, regressions, and an event
rate well above the previous release's. The organization and the project come from the
configuration (--org, --project, SENTRY_ORG, SENTRY_PROJECT...). Needs the project:read scope.

Options:
  --since <when>         Start of the window: a duration before now (30s, 10m, 2h, 1d) or an
                         ISO 8601 date with a time zone; at most 24 hours ago. Resolved when
                         the command starts. Default with --wait: when the command starts;
                         required without --wait
  --wait <duration>      Wait first (30s, 10m, 1h; at most 1h), then check
  -e, --environment <e>  Only count the new issues and the events of this environment
  --fail-on degraded     Also exit with code 3 when the release is degraded
  --json                 Print one JSON object

Exit codes:
  0  ok (also degraded, unless --fail-on degraded: a warning goes to stderr)
  1  broken: a new issue or a regression
  2  invalid command line
  3  degraded, with --fail-on degraded
  4  no verdict: Errilo unreachable or failing, unknown release or project, token refused.
     Never roll back on 4: the release was not judged.`

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_WAIT_MS = 60 * 60 * 1000
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i
const MAX_TITLE = 200
const REASONS: Record<string, string> = {
  new_issues: 'new issues',
  regressions: 'regressions',
  error_rate: 'error rate above the previous release',
}

/** `10m` → milliseconds. */
function parseDuration(value: string, option: string): number {
  const match = /^(\d{1,9})([smhd])$/.exec(value)
  if (!match) {
    throw new UsageError(`invalid ${option} '${value}': expected a duration like 30s, 10m, 2h, 1d`)
  }
  return Number(match[1]) * (UNITS[match[2] as string] as number)
}

/** `--since`, as an instant: a duration counts back from `launch`; a date is read as is. */
function resolveSince(value: string, launch: number): number {
  if (/^\d+[smhd]$/.test(value)) return launch - parseDuration(value, '--since')
  if (!ISO_WITH_ZONE.test(value)) {
    throw new UsageError(
      `invalid --since '${value}': expected a duration (30s, 10m, 2h, 1d) or an ISO 8601 date with a time zone (Z or +02:00)`,
    )
  }
  const since = new Date(value).getTime()
  if (Number.isNaN(since)) throw new UsageError(`invalid --since '${value}': not a date`)
  return since
}

interface IssueItem {
  id: number
  title: string
  firstSeen?: string
  regressedAt?: string
}

interface EventsWindow {
  count: number
  perMinute: number
}

/** What errilo-cli reads of Errilo's `release-check` answer. */
interface ReleaseCheck {
  project: { slug: string; name: string }
  version: string
  environment: string | null
  since: string
  until: string
  verdict: 'ok' | 'degraded' | 'broken'
  reasons: string[]
  newIssues: { total: number; items: IssueItem[] }
  regressedIssues: { total: number; items: IssueItem[] }
  events: EventsWindow & {
    previous: (EventsWindow & { version: string }) | null
    ratio: number | null
  }
  thresholds: { degradedRatio: number; minEvents: number }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function isIssueList(value: unknown): boolean {
  return (
    isObject(value) &&
    isNumber(value.total) &&
    Array.isArray(value.items) &&
    value.items.every(
      (item) => isObject(item) && isNumber(item.id) && typeof item.title === 'string',
    )
  )
}

function isWindow(value: unknown): boolean {
  return isObject(value) && isNumber(value.count) && isNumber(value.perMinute)
}

function isEvents(value: unknown): boolean {
  if (!isObject(value) || !isWindow(value)) return false
  const { previous, ratio } = value
  return (
    (previous === null ||
      (isWindow(previous) && typeof (previous as { version?: unknown }).version === 'string')) &&
    (ratio === null || isNumber(ratio))
  )
}

/** The answer, or a `CliError`: an answer that cannot be read is no verdict. */
function readResponse(value: unknown): ReleaseCheck {
  const ok =
    isObject(value) &&
    (value.verdict === 'ok' || value.verdict === 'degraded' || value.verdict === 'broken') &&
    Array.isArray(value.reasons) &&
    value.reasons.every((reason) => typeof reason === 'string') &&
    typeof value.since === 'string' &&
    typeof value.until === 'string' &&
    isObject(value.project) &&
    typeof value.project.slug === 'string' &&
    isIssueList(value.newIssues) &&
    isIssueList(value.regressedIssues) &&
    isEvents(value.events) &&
    isObject(value.thresholds) &&
    isNumber(value.thresholds.degradedRatio) &&
    isNumber(value.thresholds.minEvents)
  if (!ok) throw new CliError('Errilo answered with a release check that errilo-cli cannot read')
  return value as unknown as ReleaseCheck
}

/** Text from production, on one line, without control characters. */
function safeLine(text: string, max = MAX_TITLE): string {
  return oneLine(text, { max })
}

/** `<Errilo URL>/<org>/issues/<id>`: the link `context` and `curl` read; Errilo may be under a path. */
function issueUrl(client: ErriloClient, org: string, id: number): string {
  return new URL(`${encodeURIComponent(org)}/issues/${id}`, client.baseUrl).href
}

function formatWindow(window: EventsWindow): string {
  return `${window.count} event${window.count === 1 ? '' : 's'} (${window.perMinute}/min)`
}

function render(result: ReleaseCheck, org: string, client: ErriloClient, version: string): string {
  const lines: string[] = []
  lines.push(
    `Release ${safeLine(version)} of ${safeLine(org)}/${safeLine(result.project.slug)}: ${result.verdict.toUpperCase()}`,
  )
  lines.push(
    `Window: ${safeLine(result.since, 40)} to ${safeLine(result.until, 40)}${
      result.environment === null ? '' : `, environment ${safeLine(result.environment)}`
    }`,
  )
  if (result.reasons.length > 0) {
    lines.push(`Reasons: ${result.reasons.map((r) => REASONS[r] ?? safeLine(r, 50)).join(', ')}`)
  }
  const list = (
    title: string,
    section: ReleaseCheck['newIssues'],
    at: 'firstSeen' | 'regressedAt',
  ) => {
    if (section.total === 0) return
    lines.push('', `${title} (${section.total}):`)
    for (const item of section.items) {
      const when = item[at]
      lines.push(
        `  #${item.id} ${safeLine(item.title)}${when ? ` (${safeLine(when, 40)})` : ''}`,
        `      ${issueUrl(client, org, item.id)}`,
      )
    }
    if (section.total > section.items.length) {
      lines.push(`  and ${section.total - section.items.length} more`)
    }
  }
  list('New issues', result.newIssues, 'firstSeen')
  list('Regressions', result.regressedIssues, 'regressedAt')
  lines.push('', `Events: ${formatWindow(result.events)}`)
  const previous = result.events.previous
  if (previous) {
    lines.push(
      `Previous release ${safeLine(previous.version)}: ${formatWindow(previous)}${
        result.events.ratio === null ? '' : `, ratio ${result.events.ratio}x`
      }`,
    )
  } else {
    lines.push('Previous release: none to compare with')
  }
  lines.push(
    `Degraded from ${result.thresholds.degradedRatio}x the previous rate, with at least ${result.thresholds.minEvents} events`,
  )
  return `${lines.join('\n')}\n`
}

interface Failure {
  code: string
  message: string
  /** The command line is wrong (exit 2) rather than the verdict impossible (exit 4). */
  usage: boolean
}

/** The token never appears in a message, whatever threw it. */
function redact(text: string, token: string | undefined): string {
  return token ? text.replaceAll(token, '********') : text
}

function failureOf(error: unknown, token: string | undefined): Failure {
  if (error instanceof UsageError) return { code: 'usage', message: error.message, usage: true }
  if (error instanceof HttpError) {
    // Errilo refused a field of the request (`since`, a too long version...): a wrong command
    // line. The message names the field.
    if (error.status === 422) {
      return { code: 'invalid_request', message: error.message, usage: true }
    }
    return { code: `http_${error.status}`, message: error.message, usage: false }
  }
  if (error instanceof CliError) return { code: 'error', message: error.message, usage: false }
  // Never let an unexpected failure look like a verdict, nor like `ok`.
  return {
    code: 'unexpected',
    message: oneLine(redact(error instanceof Error ? error.message : String(error), token), {
      max: 500,
    }),
    usage: false,
  }
}

function organizationAndProject(config: Config, positionals: readonly string[]) {
  let ref: { org: string; version: string }
  try {
    ref = parseReleaseRef('check', positionals, config, 'deploy')
  } catch (error) {
    // No organization is a wrong command line here: exit 1 would read as `broken`.
    if (error instanceof CliError && !(error instanceof UsageError)) {
      throw new UsageError(error.message)
    }
    throw error
  }
  const project = config.project?.value
  if (!project) throw new UsageError('missing project: set SENTRY_PROJECT, --project or -p')
  return { ...ref, project: project.split('/').at(-1) as string }
}

/**
 * The window to ask for, checked here so that a wrong command line fails with exit 2 and no
 * request: `since` is fixed now (a duration counts back from `now`), and Errilo looks back at
 * most 24 hours from the moment it is asked, that is after the wait.
 */
function resolveWindow(
  values: { since?: string; wait?: string; 'fail-on'?: string },
  now: number,
): { sinceIso: string; waitMs: number } {
  if (values.since === undefined && values.wait === undefined) {
    throw new UsageError(
      'deploy check needs --since (the start of the window) or --wait (then since = now)',
    )
  }
  const waitMs = values.wait === undefined ? 0 : parseDuration(values.wait, '--wait')
  if (values.wait !== undefined && (waitMs < 1000 || waitMs > MAX_WAIT_MS)) {
    throw new UsageError(`invalid --wait '${values.wait}': between 1s and 1h`)
  }
  if (values['fail-on'] !== undefined && values['fail-on'] !== 'degraded') {
    throw new UsageError(`invalid --fail-on '${values['fail-on']}': the only value is 'degraded'`)
  }
  const since = values.since === undefined ? now : resolveSince(values.since, now)
  if (since > now) throw new UsageError('invalid --since: it is in the future')
  if (now + waitMs - since > MAX_WINDOW_MS) {
    throw new UsageError(
      `invalid --since: the window would be older than 24 hours when the check runs${
        waitMs > 0 ? ' (counting --wait)' : ''
      }`,
    )
  }
  if (now + waitMs - since < 1000) {
    throw new UsageError('invalid --since: the window must be at least 1 second long')
  }
  return { sinceIso: new Date(since).toISOString(), waitMs }
}

export async function check(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('deploy check', args, {
    since: { type: 'string' },
    wait: { type: 'string' },
    environment: { type: 'string', short: 'e' },
    'fail-on': { type: 'string' },
    json: { type: 'boolean' },
  })
  const { sinceIso, waitMs } = resolveWindow(values, Date.now())
  const failOnDegraded = values['fail-on'] === 'degraded'
  const json = values.json === true
  const fail = (error: unknown, version: string): number => {
    const failure = failureOf(error, token)
    if (failure.usage) throw error instanceof UsageError ? error : new UsageError(failure.message)
    if (json) {
      const body = {
        verdict: null,
        error: { code: failure.code, message: failure.message },
        exitCode: ExitCode.Unverifiable,
      }
      context.io.stdout(`${JSON.stringify(body, null, 2)}\n`)
    }
    context.io.stderr(
      `error: ${failure.message}\nno verdict for release ${safeLine(version)}: do not treat it as ok or as broken\n`,
    )
    return ExitCode.Unverifiable
  }

  let version = positionals[0] ?? ''
  let token: string | undefined
  try {
    const config = context.config()
    token = config.authToken?.value
    const ref = organizationAndProject(config, positionals)
    version = ref.version
    const client = new ErriloClient(config, context.logger, 'project:read')

    if (waitMs > 0) {
      context.io.stderr(
        `Waiting ${values.wait} before checking release ${safeLine(version)} since ${sinceIso}...\n`,
      )
      await context.sleep(waitMs)
    }

    const query = new URLSearchParams({ version, since: sinceIso })
    if (values.environment) query.set('environment', values.environment)
    const path = `api/v1/organizations/${encodeURIComponent(ref.org)}/projects/${encodeURIComponent(ref.project)}/release-check?${query}`
    const result = readResponse(await client.json<unknown>('GET', path))
    context.logger.debug(`release check: ${result.verdict}`)

    let exitCode: number = ExitCode.Success
    if (result.verdict === 'broken') exitCode = ExitCode.Error
    else if (result.verdict === 'degraded' && failOnDegraded) exitCode = ExitCode.Degraded
    if (result.verdict === 'degraded' && !failOnDegraded) {
      context.io.stderr(
        'warning: the release is degraded (error rate above the previous release); exiting 0 without --fail-on degraded\n',
      )
    }
    if (json) {
      const withUrls = (section: ReleaseCheck['newIssues']) => ({
        ...section,
        items: section.items.map((item) => ({ ...item, url: issueUrl(client, ref.org, item.id) })),
      })
      context.io.stdout(
        `${JSON.stringify(
          {
            ...result,
            newIssues: withUrls(result.newIssues),
            regressedIssues: withUrls(result.regressedIssues),
            exitCode,
          },
          null,
          2,
        )}\n`,
      )
    } else {
      context.io.stdout(render(result, ref.org, client, version))
    }
    return exitCode
  } catch (error) {
    return fail(error, version)
  }
}
