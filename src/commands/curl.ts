import { parseCommandArgs } from '../args.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import {
  explainNotFound,
  ISSUE_SCOPE,
  type IssueRef,
  issuePath,
  parseEventId,
  parseIssueRef,
} from '../issue-ref.ts'
import { replaceControls } from '../text.ts'
import type { Command } from './types.ts'

const FILTERED = '[Filtered]'

const HELP = `Usage: errilo-cli curl <issue> [options]

Rebuild the HTTP request that crashed, as a curl command, to reproduce a server error locally:
  errilo-cli curl 123 --base-url http://localhost:3000

The request is the one of the latest event of the issue (or of --event), as Errilo kept it:
method, URL, query, headers, cookies and body. The command is printed, never run.

Values filtered at ingestion stay '${FILTERED}' in the command, with a warning: put your own (a
local token, a test cookie). Credentials are always replaced by '${FILTERED}', even if they were
not filtered: the Authorization, Proxy-Authorization and Cookie headers, and X-...-Key, -Token,
-Secret or -Auth ones.

<issue>: its id (123), <org>/<id>, or its link in Errilo (with ?event=<id> to choose the event).

Options:
  --event <id>          This event of the issue instead of the latest one
  --base-url <url>      Send the request there instead of the original server
                        (http://localhost:3000): its path and query are kept

The command is for a POSIX shell (bash, zsh, sh; Git Bash or WSL on Windows). Needs an auth token
with the issues:read (or project:read) scope.`

interface EventRequest {
  method: string | null
  url: string | null
  query_string: string | null
  headers: [string, string][]
  cookies: string | null
  data: unknown
  truncated: boolean
}

/** Headers never written with their value: the credentials of a user. */
const SECRET_HEADER =
  /^((proxy-)?authorization|(set-)?cookie|x-[\w-]*(key|token|secret|auth)[\w-]*)$/i
/** Headers curl writes itself, or that would send the request to the original server. */
const DROPPED_HEADERS = new Set(['content-length', 'connection', 'transfer-encoding', 'keep-alive'])

/** Single quotes for a POSIX shell: nothing inside is expanded. */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Control characters of the request (escape sequences) would act on the terminal that shows the
 * command: replaced, with a warning. Tabs and newlines are kept (quoted, they are harmless).
 */
function clean(value: string, warnings: Set<string>): string {
  const cleaned = replaceControls(value)
  if (cleaned !== value) warnings.add('control characters of the request were replaced by ?')
  return cleaned
}

function headerValue(headers: readonly [string, string][], name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name)?.[1]
}

/**
 * The path and query of the original URL. Read from the text when the URL does not parse: the
 * scrubber of Errilo filters a host that is an IP address (`http://[Filtered]:3000/orders`).
 */
function pathOf(url: string): string | undefined {
  if (url.startsWith('/')) return url
  return (
    /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([/?][^#]*)?/i.exec(url)?.[1] ??
    (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? '/' : undefined)
  )
}

/**
 * The URL to call: its path and query on --base-url, or the original one. With --base-url, the
 * path of the event (written by anyone who reaches the app) never chooses the server: it is set on
 * a copy of --base-url (`//evil.com/x` stays a path), and the origin is checked again.
 */
function targetUrl(request: EventRequest, baseUrl: URL | undefined, warnings: Set<string>): string {
  // Given with or without its `?`.
  const queryString = request.query_string?.replace(/^\?/, '') || undefined
  if (baseUrl) {
    const path = request.url ? pathOf(request.url) : undefined
    if (path === undefined) throw new CliError('the request has no URL to replay')
    const url = new URL(baseUrl)
    const query = path.indexOf('?')
    const pathname = query === -1 ? path : path.slice(0, query)
    url.pathname = `${baseUrl.pathname.replace(/\/$/, '')}${pathname.replaceAll('\\', '%5C')}`
    url.search = query === -1 ? '' : path.slice(query)
    url.hash = ''
    if (queryString && !url.search) url.search = `?${queryString}`
    if (url.origin !== baseUrl.origin) {
      throw new CliError('the path of the request changes the server')
    }
    // A `..` of the event never leaves the path of --base-url.
    const prefix = baseUrl.pathname.replace(/\/?$/, '/')
    if (prefix !== '/' && !`${url.pathname}/`.startsWith(prefix)) {
      throw new CliError('the path of the request leaves the path of --base-url')
    }
    return url.toString()
  }
  let original: URL | undefined
  try {
    original = request.url ? new URL(request.url) : undefined
  } catch {
    original = undefined
  }
  if (!original || request.url?.includes(FILTERED)) {
    throw new CliError(
      `the server of the request is not known (${clean(request.url ?? 'no URL', warnings)}): give --base-url`,
    )
  }
  if (original.protocol !== 'http:' && original.protocol !== 'https:') {
    throw new CliError(
      `the request is not an HTTP one (${clean(original.protocol, warnings)}): give --base-url`,
    )
  }
  if (queryString && !original.search) original.search = `?${queryString}`
  if (original.username || original.password) {
    original.username = ''
    original.password = ''
    warnings.add('the credentials in the URL of the request were removed')
  }
  warnings.add(
    `the command calls ${clean(original.origin, warnings)}, the server of the event: --base-url to replay it elsewhere`,
  )
  return original.toString()
}

function bodyOf(request: EventRequest, warnings: Set<string>): string | undefined {
  const { data } = request
  if (data === null || data === undefined) return undefined
  if (typeof data === 'string') return data
  const type = headerValue(request.headers, 'content-type') ?? ''
  if (type.includes('application/x-www-form-urlencoded') && typeof data === 'object') {
    // The SDKs keep a form as an object: sent back as a form, '[Filtered]' left readable.
    const encode = (part: string) => (part === FILTERED ? part : encodeURIComponent(part))
    return Object.entries(data as Record<string, unknown>)
      .map(([key, value]) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value)
        return `${encode(key)}=${encode(text)}`
      })
      .join('&')
  }
  if (!type)
    warnings.add('the body is JSON but the request had no Content-Type: application/json added')
  return JSON.stringify(data)
}

/** The curl command of a request, and what the user must know about it. */
function buildCurl(
  request: EventRequest,
  baseUrl: URL | undefined,
): { command: string; warnings: string[] } {
  const warnings = new Set<string>()
  const filtered = new Set<string>()
  // -g: brackets and braces of the URL are not curl patterns (one request, as it was).
  const parts: string[] = ['curl', '-g']
  const method = (request.method ?? 'GET').toUpperCase()
  const body = bodyOf(request, warnings)
  // HEAD with -X would wait for a body that never comes.
  if (method === 'HEAD') parts.push('--head')
  else if (method !== 'GET' || body !== undefined) {
    parts.push(`-X ${quote(clean(method, warnings))}`)
  }
  parts.push(quote(clean(targetUrl(request, baseUrl, warnings), warnings)))

  let compressed = false
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase()
    if (DROPPED_HEADERS.has(key) || (key === 'host' && baseUrl)) continue
    // curl asks for compression itself and decompresses the answer: no binary in the terminal.
    if (key === 'accept-encoding') {
      compressed = true
      continue
    }
    let shown = value
    const secret = SECRET_HEADER.test(key)
    if (secret || value.includes(FILTERED)) {
      shown = secret ? FILTERED : value
      filtered.add(clean(name, warnings))
    }
    parts.push(`-H ${quote(clean(`${name}: ${shown}`, warnings))}`)
  }
  if (
    body !== undefined &&
    !headerValue(request.headers, 'content-type') &&
    typeof request.data !== 'string'
  ) {
    parts.push(`-H ${quote('Content-Type: application/json')}`)
  }
  // Cookies are credentials: never written, whatever ingestion kept. Once, if not a header already.
  if (request.cookies && headerValue(request.headers, 'cookie') === undefined) {
    parts.push(`-H ${quote(`Cookie: ${FILTERED}`)}`)
    filtered.add('Cookie')
  }
  if (body !== undefined) {
    if (body.includes(FILTERED)) filtered.add('body')
    parts.push(`--data-raw ${quote(clean(body, warnings))}`)
  }
  if (compressed) parts.push('--compressed')
  if (filtered.size > 0) {
    warnings.add(
      `${[...filtered].join(', ')}: '${FILTERED}' in the command, put your own value (filtered at ingestion, or credentials)`,
    )
  }
  if (request.truncated) {
    warnings.add('Errilo kept part of the request only (long body or many headers): it may differ')
  }
  return { command: `${parts.join(' \\\n  ')}\n`, warnings: [...warnings] }
}

/** The latest event of the issue, when none is given. */
async function latestEvent(client: ErriloClient, ref: IssueRef): Promise<string> {
  const response = await client.request(`${issuePath(ref)}/events?limit=1`, { method: 'GET' })
  const { events } = (await response.json()) as { events: { id: string }[] }
  const id = events[0]?.id
  if (!id) throw new CliError(`issue ${ref.issueId} has no event`)
  return parseEventId(id, 'event id of Errilo')
}

export const curlCommand: Command = {
  name: 'curl',
  summary: 'Print the curl command of the request that crashed, to replay it locally',
  help: HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('curl', args, {
      event: { type: 'string' },
      'base-url': { type: 'string' },
    })
    if (positionals.length !== 1)
      throw new UsageError('curl needs one issue: errilo-cli curl <issue>')
    let baseUrl: URL | undefined
    if (values['base-url'] !== undefined) {
      try {
        baseUrl = new URL(values['base-url'])
      } catch {
        baseUrl = undefined
      }
      if (!baseUrl || !['http:', 'https:'].includes(baseUrl.protocol)) {
        throw new UsageError(
          `invalid --base-url '${values['base-url']}': expected http(s)://host[:port]`,
        )
      }
    }
    const config = context.config()
    const ref = parseIssueRef(positionals[0] as string, config)
    if (values.event) ref.eventId = parseEventId(values.event, '--event')

    const client = new ErriloClient(config, context.logger, ISSUE_SCOPE)
    let request: EventRequest | null
    try {
      ref.eventId ??= await latestEvent(client, ref)
      const response = await client.request(`${issuePath(ref)}/events/${ref.eventId}/request`, {
        method: 'GET',
      })
      request = ((await response.json()) as { request: EventRequest | null }).request
    } catch (error) {
      explainNotFound(error, ref)
    }
    if (!request) {
      throw new CliError(
        `event ${ref.eventId} has no HTTP request (not a server error, or its payload expired with the retention)`,
      )
    }
    const { command, warnings } = buildCurl(request, baseUrl)
    context.io.stdout(command)
    for (const warning of warnings) context.logger.warn(warning)
    return ExitCode.Success
  },
}
