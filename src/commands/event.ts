import { parseCommandArgs } from '../args.ts'
import { DIFFERENCES_URL, explainUnknownSubcommand } from '../compat.ts'
import type { Config } from '../config.ts'
import { asArray, clean, isObject, type Json, messageOf, renderFrames } from '../dev/render.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient, HttpError } from '../http.ts'
import { explainNotFound, issuePath, parseEventId, parseIssueRef } from '../issue-ref.ts'
import { oneLine } from '../text.ts'
import type { Command, CommandContext } from './types.ts'

const VIEW_HELP = `Usage: errilo-cli event view [<org>/<project>] <event-id> [options]
       errilo-cli event view <link-of-the-event>

Print an event of Errilo. With --json, exactly the payload Errilo kept for it, unchanged:
  errilo-cli event view 0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e --json > event.json

Without --json, a short summary: the exception (and the ones it came from), its frames (newest
first, the app's first), the release, the environment, the event id and its time.

The payload is the one the SDK sent, cleaned at ingestion (filtered values, size limits): its
frames are the ones of the SDK, possibly minified, before any source map is applied. It is kept
only during the retention of the plan of the organization; after that the command fails with
exit code 1.

<event-id>: 32 hexadecimal characters or a UUID. The organization and the project come from the
configuration (SENTRY_ORG, --org, SENTRY_PROJECT, --project) unless given as <org>/<project>
(or <org>/<project>/<event-id>). The link of an event is the one Errilo shows when an event is
open (https://app.errilo.com/<org>/issues/<id>?event=<event-id>); it must point to the
configured Errilo, and its project is read from Errilo.

Options:
  --json  Print the payload as Errilo sent it (no reformatting, no added newline)

Not covered, unlike Sentry CLI v4: -w/--web, --spans, -f/--fresh, --fields, several event ids, a
project alone, issue short IDs and selectors (@latest): see
${DIFFERENCES_URL}

Needs an auth token with the project:read scope.`

const SUBCOMMANDS = ['view'] as const

export const eventCommand: Command = {
  name: 'event',
  summary: 'View an event: its raw payload (--json) or a short summary',
  help: `Usage: errilo-cli event <subcommand> [options]

Subcommands:
  view [<org>/<project>] <event-id>  Print an event (--json: its raw payload)

Run 'errilo-cli event view --help' for the options.`,
  handlesHelp: true,
  run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${eventCommand.help}\n`)
      return ExitCode.Success
    }
    if (name === undefined) throw new UsageError('event needs a subcommand: view')
    if (name !== 'view') {
      throw new UsageError(explainUnknownSubcommand('event', name, rest, SUBCOMMANDS))
    }
    if (rest.includes('--help')) {
      context.io.stdout(`${VIEW_HELP}\n`)
      return ExitCode.Success
    }
    return view(rest, context)
  },
}

/** A value of the command line or of Errilo, shown in an error on one line. */
const shown = (value: string) => oneLine(value, { max: 100 })

const notCovered = (what: string) => `${what} is not covered by errilo-cli (see ${DIFFERENCES_URL})`

function notAnEventId(value: string): string {
  return `'${shown(value)}' is not an event id (32 hexadecimal characters or a UUID); a project alone, an issue short ID (PROJ-ABC) and a selector (@latest) are not covered (see ${DIFFERENCES_URL})`
}

function eventIdOf(value: string): string {
  try {
    return parseEventId(value, 'event id')
  } catch {
    throw new UsageError(notAnEventId(value))
  }
}

/** A slug that goes into a path: never a segment that would change the route. */
const isPlainSlug = (value: string) => value !== '' && value !== '.' && value !== '..'

const isLink = (value: string) => /^https?:\/\//i.test(value)

function slugOf(value: string, what: string): string {
  if (!isPlainSlug(value)) throw new UsageError(`invalid ${what} '${shown(value)}'`)
  return value
}

interface ProjectRef {
  org: string
  project: string
}

interface Target extends ProjectRef {
  eventId: string
}

/** `<org>/<project>`, as a first argument. */
function orgAndProject(value: string): ProjectRef {
  const parts = value.split('/')
  if (parts.length !== 2) {
    throw new UsageError(
      `'${shown(value)}' is not <org>/<project>: event view <org>/<project> <event-id>`,
    )
  }
  return {
    org: slugOf(parts[0] as string, 'organization'),
    project: slugOf(parts[1] as string, 'project'),
  }
}

function fromConfiguration(config: Config): ProjectRef {
  const org = config.org?.value
  if (!org) throw new CliError('missing organization: set SENTRY_ORG, --org or <org>/<project>')
  const project = config.project?.value
  if (!project) {
    throw new CliError('missing project: set SENTRY_PROJECT, --project or <org>/<project>')
  }
  // A global `--project org/project` sets the configured project: keep its project part.
  return {
    org: slugOf(org, 'organization'),
    project: slugOf(project.split('/').at(-1) as string, 'project'),
  }
}

/** The project of an event link: Errilo's issue route says it (the link only holds an issue). */
async function projectOfLink(
  client: () => ErriloClient,
  link: string,
  config: Config,
): Promise<Target> {
  // Refuses another origin before anything is requested.
  const ref = parseIssueRef(link, config)
  if (!ref.eventId) {
    throw new UsageError(
      `'${shown(link)}' is the link of an issue, not of an event: open an event in Errilo and copy its link (...?event=<id>), or give the event id`,
    )
  }
  let answer: unknown
  try {
    answer = await client().json('GET', issuePath(ref))
  } catch (error) {
    explainNotFound(error, ref)
  }
  const issue = isObject(answer) ? answer.issue : undefined
  const slug = isObject(issue) && isObject(issue.project) ? issue.project.slug : undefined
  if (typeof slug !== 'string' || !isPlainSlug(slug)) {
    throw new CliError(`Errilo did not say which project issue ${ref.issueId} belongs to`)
  }
  return { org: ref.org, project: slug, eventId: ref.eventId }
}

/** Where the event is, from the positional arguments (already checked to be one or two). */
async function resolveTarget(
  first: string,
  second: string | undefined,
  config: Config,
  client: () => ErriloClient,
): Promise<Target> {
  if (isLink(first)) return projectOfLink(client, first, config)
  if (second !== undefined) return { ...orgAndProject(first), eventId: eventIdOf(second) }
  if (!first.includes('/')) return { ...fromConfiguration(config), eventId: eventIdOf(first) }
  const parts = first.split('/')
  if (parts.length !== 3) {
    throw new UsageError(
      `'${shown(first)}' is not <org>/<project>/<event-id> (a project alone is not covered, see ${DIFFERENCES_URL})`,
    )
  }
  return {
    ...orgAndProject(`${parts[0]}/${parts[1]}`),
    eventId: eventIdOf(parts[2] as string),
  }
}

/** The payload as Errilo sent it, decoded without any change (a byte order mark is kept). */
async function fetchPayload(client: ErriloClient, target: Target): Promise<string> {
  const path = `api/v1/organizations/${encodeURIComponent(target.org)}/projects/${encodeURIComponent(target.project)}/events/${target.eventId}/json`
  let bytes: Uint8Array
  try {
    const response = await client.request(path, { method: 'GET' })
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      if (error.code === 'payload_expired') {
        throw new CliError(
          `the JSON of event ${target.eventId} has expired: Errilo keeps it only during the retention of the plan`,
        )
      }
      throw new CliError(
        `event ${target.eventId} not found in ${shown(target.org)}/${shown(target.project)} (or not visible with this token)`,
      )
    }
    throw error
  }
  // Lossless: `response.text()` would drop a byte order mark. A JSON payload is UTF-8; anything
  // else is refused rather than altered.
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes)
  } catch {
    throw new CliError('Errilo answered a payload that is not valid UTF-8: nothing printed')
  }
}

async function view(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('event view', args, {
    json: { type: 'boolean' },
    web: { type: 'boolean', short: 'w' },
    spans: { type: 'string' },
    fresh: { type: 'boolean', short: 'f' },
    fields: { type: 'string' },
  })
  for (const [given, name] of [
    [values.web, '-w/--web'],
    [values.spans !== undefined, '--spans'],
    [values.fresh, '-f/--fresh'],
    [values.fields !== undefined, '--fields'],
  ] as const) {
    if (given) throw new UsageError(`'event view ${name}': ${notCovered(`the option ${name}`)}`)
  }
  const [first, second, ...others] = positionals
  if (first === undefined) {
    throw new UsageError('event view needs an event id: errilo-cli event view <event-id>')
  }
  if (others.length > 0 || (second !== undefined && isLink(first))) {
    throw new UsageError(
      `event view takes one event: ${notCovered('several event ids')} (errilo-cli event view [<org>/<project>] <event-id>)`,
    )
  }

  const config = context.config()
  // Created once the command line is checked: a wrong line is a usage error, with or without token.
  let client: ErriloClient | undefined
  const getClient = () => (client ??= new ErriloClient(config, context.logger, 'project:read'))
  const target = await resolveTarget(first, second, config, getClient)
  const text = await fetchPayload(getClient(), target)
  if (values.json) {
    context.io.stdout(text)
    return ExitCode.Success
  }

  let payload: unknown
  try {
    payload = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text)
  } catch {
    throw new CliError('the payload of the event is not JSON: use --json to print it as it is')
  }
  if (!isObject(payload)) {
    throw new CliError(
      'the payload of the event is not a JSON object: use --json to print it as it is',
    )
  }
  context.io.stdout(renderSummary(payload, target.eventId))
  return ExitCode.Success
}

const hasValue = (value: unknown): boolean => value !== undefined && value !== null && value !== ''

/** The exceptions of a payload, oldest first: `{ values: [...] }`, a list, or a single one. */
function exceptionsOf(event: Json): Json[] {
  const raw = event.exception
  if (Array.isArray(raw)) return raw.filter(isObject)
  if (!isObject(raw)) return []
  if (Array.isArray(raw.values)) return raw.values.filter(isObject)
  if ('values' in raw) return []
  return ['type', 'value', 'stacktrace'].some((key) => key in raw) ? [raw] : []
}

const describe = (exception: Json): string =>
  `${clean(exception.type ?? 'Error', 200)}${hasValue(exception.value) ? `: ${clean(exception.value)}` : ''}`

/** The time of the event, as Errilo kept it: epoch seconds or a date string. */
function isoTimeOf(timestamp: unknown): string | undefined {
  if (!hasValue(timestamp)) return undefined
  const date =
    typeof timestamp === 'number'
      ? new Date(timestamp * 1000)
      : typeof timestamp === 'string'
        ? new Date(timestamp)
        : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : clean(timestamp, 60)
}

/**
 * A short summary for a terminal. Every value comes from production: it goes through `clean`
 * (control characters replaced), and an odd shape is skipped rather than a failure.
 */
function renderSummary(event: Json, eventId: string): string {
  const exceptions = exceptionsOf(event)
  const main = exceptions.at(-1)
  const lines = [`✗ ${main ? describe(main) : clean(messageOf(event) ?? '(no message)')}`]
  const message = messageOf(event)
  if (main && message && message !== main.value) lines.push(`  ${clean(message)}`)
  for (const cause of exceptions.slice(0, -1).toReversed()) {
    lines.push(`  from ${describe(cause)}`)
  }
  const frames = main && isObject(main.stacktrace) ? asArray(main.stacktrace.frames) : []
  if (frames.length > 0) {
    lines.push(
      '',
      '  Stack trace, as sent by the SDK (newest first):',
      ...renderFrames(frames, undefined),
    )
  }
  const details: [string, string | undefined][] = [
    ['Release', hasValue(event.release) ? clean(event.release, 100) : undefined],
    ['Environment', hasValue(event.environment) ? clean(event.environment, 50) : undefined],
    ['Event', clean(eventId)],
    ['Time', isoTimeOf(event.timestamp)],
  ]
  lines.push(
    '',
    ...details
      .filter((detail): detail is [string, string] => detail[1] !== undefined)
      .map(([label, value]) => `  ${label.padEnd(12)}${value}`),
  )
  return `${lines.join('\n')}\n`
}
