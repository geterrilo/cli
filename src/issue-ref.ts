import type { Config } from './config.ts'
import { CliError, UsageError } from './errors.ts'
import { HttpError } from './http.ts'

export interface IssueRef {
  org: string
  issueId: number
  /** From `?event=` of a link, or `--event`. */
  eventId?: string
}

/** What `context` and `curl` need: reading the issues. */
export const ISSUE_SCOPE = 'issues:read (or project:read)'

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/** An event id as Errilo writes it (UUID with dashes); accepts the 32 hex digits of the SDKs. */
export function parseEventId(value: string, source: string): string {
  if (!UUID.test(value)) throw new UsageError(`invalid ${source} '${value}': expected an event id`)
  const hex = value.replaceAll('-', '').toLowerCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function parseIssueId(value: string, original: string): number {
  if (!/^\d{1,15}$/.test(value) || Number(value) === 0) {
    throw new UsageError(
      `invalid issue '${original}': expected an id (123), <org>/<id> or the link of the issue`,
    )
  }
  return Number(value)
}

/**
 * `123` (organization of the configuration), `<org>/123`, or the link of the issue in Errilo
 * (`https://app.errilo.com/<org>/issues/123?event=<id>`). A link is only read, never opened: it
 * must point to the configured Errilo, the only server errilo-cli talks to.
 */
export function parseIssueRef(value: string, config: Config): IssueRef {
  const ref = readIssueRef(value, config)
  // A slug, never a path segment that would change the route of the API.
  if (ref.org === '.' || ref.org === '..' || ref.org === '') {
    throw new UsageError(`invalid organization '${ref.org}'`)
  }
  return ref
}

function readIssueRef(value: string, config: Config): IssueRef {
  if (/^https?:\/\//i.test(value)) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new UsageError(`invalid issue link '${value}'`)
    }
    const configured = new URL(`${config.url.value}/`)
    if (url.origin !== configured.origin) {
      throw new CliError(
        `the link points to ${url.origin}, but errilo-cli is configured for ${configured.origin} (${config.url.source}): set ERRILO_URL to read issues there`,
      )
    }
    // Errilo may be served under a path (https://example.com/errilo/<org>/issues/<id>).
    const prefix = configured.pathname.replace(/\/$/, '')
    const path = url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : ''
    const match = /^\/([^/]+)\/issues\/([^/]+)\/?$/.exec(path)
    if (!match) throw new UsageError(`'${value}' is not the link of an issue`)
    const event = url.searchParams.get('event')
    let org: string
    try {
      org = decodeURIComponent(match[1] as string)
    } catch {
      throw new UsageError(`'${value}' is not the link of an issue`)
    }
    return {
      org,
      issueId: parseIssueId(match[2] as string, value),
      ...(event ? { eventId: parseEventId(event, 'event of the link') } : {}),
    }
  }
  const slash = value.indexOf('/')
  if (slash > 0) {
    return { org: value.slice(0, slash), issueId: parseIssueId(value.slice(slash + 1), value) }
  }
  const org = config.org?.value
  if (!org) throw new CliError('missing organization: set SENTRY_ORG, --org or <org>/<issue>')
  return { org, issueId: parseIssueId(value, value) }
}

/** `api/v1/organizations/<org>/issues/<id>` */
export function issuePath(ref: IssueRef): string {
  return `api/v1/organizations/${encodeURIComponent(ref.org)}/issues/${ref.issueId}`
}

/** The token is allowed, the issue is not there: the same answer for another organization. */
export function explainNotFound(error: unknown, ref: IssueRef): never {
  if (error instanceof HttpError && error.status === 404) {
    throw new CliError(
      ref.eventId
        ? `event ${ref.eventId} not found in issue ${ref.issueId} of ${ref.org} (or not visible with this token)`
        : `issue ${ref.issueId} not found in ${ref.org} (or not visible with this token)`,
    )
  }
  throw error
}
