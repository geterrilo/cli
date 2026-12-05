import { type Config, DEFAULT_URL } from '../config.ts'
import { CliError } from '../errors.ts'
import { ErriloClient, HttpError } from '../http.ts'
import type { Dsn } from '../ingest/dsn.ts'
import { sendEvent } from '../ingest/send.ts'
import type { Logger } from '../logger.ts'
import { VERSION } from '../version.ts'
import { type Check, check, messageOf } from './check.ts'

const TIMEOUT_MS = 10_000

/** Hint of an answer doctor does not expect (5xx, network cut...). */
const UNEXPECTED =
  'Try again; if it persists, run errilo-cli --log-level debug doctor and check the status of Errilo.'

/**
 * Errilo answers at the configured URL: `GET /api/v1/meta`. Not through `ErriloClient`, which
 * needs a token: this request is sent without one, to the configured origin only, and never
 * follows a redirect (a URL that redirects is reported, nothing goes to the other server).
 */
export async function checkErrilo(config: Config): Promise<Check> {
  const base = new URL(`${config.url.value}/`)
  const url = new URL('api/v1/meta', base)
  let response: Response
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': `errilo-cli/${VERSION}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    return check(
      'errilo',
      'Errilo',
      'fail',
      `cannot reach ${base.origin}: ${messageOf(error)}`,
      'Check the URL (ERRILO_URL, SENTRY_URL or [defaults] url in .sentryclirc), the network and the proxy.',
    )
  }
  if (response.status >= 300 && response.status < 400) {
    return check(
      'errilo',
      'Errilo',
      'fail',
      `${base.origin} redirects (${response.status}) to ${response.headers.get('location') ?? 'another URL'}`,
      'Set the URL of Errilo itself, without redirect (https, the right host).',
    )
  }
  const body = (await response.json().catch(() => undefined)) as { name?: unknown } | undefined
  if (!response.ok || body?.name !== 'errilo') {
    return check(
      'errilo',
      'Errilo',
      'fail',
      `${base.origin} does not answer like Errilo (HTTP ${response.status})`,
      `The URL must be the one of Errilo (default ${DEFAULT_URL}), not the one of a Sentry server.`,
    )
  }
  return check('errilo', 'Errilo', 'ok', `${base.origin} answers`)
}

/** The token is accepted: `GET /api/v1/auth/me`. */
export async function checkToken(client: ErriloClient): Promise<Check> {
  try {
    await client.request('api/v1/auth/me', { method: 'GET' })
    return check('token', 'Auth token', 'ok', 'accepted by Errilo')
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      return check(
        'token',
        'Auth token',
        'fail',
        'refused by Errilo: expired, revoked or mistyped',
        'Create a token in Errilo (Settings, Access tokens) with the project:releases scope.',
      )
    }
    return check('token', 'Auth token', 'fail', messageOf(error), UNEXPECTED)
  }
}

/**
 * The organization exists and the token may upload to it: `GET /api/0/organizations/<org>/
 * chunk-upload/` (read only) needs the `project:releases` scope and a member of the organization.
 */
export async function checkOrganization(client: ErriloClient, org: string): Promise<Check> {
  const title = 'Organization'
  try {
    await client.request(`api/0/organizations/${encodeURIComponent(org)}/chunk-upload/`, {
      method: 'GET',
    })
    return check(
      'organization',
      title,
      'ok',
      `${org}: the token can upload source maps and manage releases`,
    )
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) {
      return check(
        'organization',
        title,
        'fail',
        `${org}: ${error.message}`,
        'Give the token the project:releases scope, or enable two-factor authentication if the organization requires it.',
      )
    }
    if (error instanceof HttpError && error.status === 404) {
      return check(
        'organization',
        title,
        'fail',
        `${org}: not found for this token`,
        'Check the organization slug (SENTRY_ORG, --org): the one in the URL of Errilo. A token limited to a project only sees its organization.',
      )
    }
    return check('organization', title, 'fail', messageOf(error), UNEXPECTED)
  }
}

/**
 * The project exists in the organization: `GET /api/v1/organizations/<org>/projects`. It needs
 * the `project:read` scope, that uploads do not need: without it, the project is not checked.
 */
export async function checkProject(
  client: ErriloClient,
  org: string,
  project: string,
): Promise<Check> {
  const title = 'Project'
  let projects: { slug: string }[]
  try {
    const response = await client.request(
      `api/v1/organizations/${encodeURIComponent(org)}/projects`,
      { method: 'GET' },
    )
    const body = (await response.json()) as { projects?: unknown }
    if (!Array.isArray(body.projects)) throw new Error('unexpected answer of the project list')
    projects = body.projects as { slug: string }[]
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) {
      return check(
        'project',
        title,
        'warn',
        `${project}: not checked, the token has no project:read scope`,
        'Uploads do not need it. To check the project too, add the project:read scope to the token.',
      )
    }
    return check('project', title, 'fail', `${project}: ${messageOf(error)}`, UNEXPECTED)
  }
  if (projects.some((candidate) => candidate.slug === project)) {
    return check('project', title, 'ok', `${project} exists in ${org}`)
  }
  const known = projects.map((candidate) => candidate.slug).join(', ')
  return check(
    'project',
    title,
    'fail',
    `${project}: not found in ${org}`,
    `Check SENTRY_PROJECT (or --project)${known ? `; projects of ${org}: ${known}` : ''}.`,
  )
}

/** Sends one test event to the DSN: only with `--send-test`. */
export async function sendTestEvent(dsn: Dsn, logger: Logger): Promise<Check> {
  const title = 'Test event'
  const event = {
    event_id: crypto.randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'other',
    level: 'info',
    logger: 'errilo-cli.doctor',
    message: 'errilo-cli doctor: test event',
    sdk: { name: 'errilo-cli.doctor', version: VERSION },
  }
  try {
    const result = await sendEvent(dsn, event, logger, async () => {}, {
      timeoutMs: TIMEOUT_MS,
      maxAttempts: 1,
    })
    if (result.status === 'sent') {
      return check(
        'send-test',
        title,
        'ok',
        `sent to ${dsn.display}: look for "errilo-cli doctor: test event" in the project`,
      )
    }
    return check(
      'send-test',
      title,
      'fail',
      `refused by ${dsn.display} (${result.reason})`,
      'Check the DSN in the settings of the project (Client keys), and the quota of the organization.',
    )
  } catch (error) {
    return check(
      'send-test',
      title,
      'fail',
      error instanceof CliError ? error.message : messageOf(error),
      'Check the DSN and that the ingest host can be reached from here.',
    )
  }
}
