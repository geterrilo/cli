import { parseCommandArgs, splitList } from '../args.ts'
import type { Config } from '../config.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import type { Command, CommandContext } from './types.ts'

/** What errilo-cli reads of a release returned by Errilo (Sentry's release format). */
interface Release {
  version: string
  url?: string | null
  dateCreated?: string | null
  dateReleased?: string | null
  lastEvent?: string | null
  newGroups?: number | null
  ref?: string | null
  projects?: { slug: string }[]
}

const CREATE_HELP = `Usage: errilo-cli release create [<org>/]<version> [options]

Create a release in Errilo, for the configured project or the given ones. Creating a release
that already exists changes nothing.

Options:
  -p, --project <project>...  Projects of the release, repeatable or comma-separated
                              (default: the configured project)
  --finalize                  Finalize the release at once (sets its release date)
  --ref <ref>                 Git ref (branch or tag) of the release
  --url <url>                 URL of the release source
  -n, --dry-run               Show what would be done, without any request
  --json                      Print the release as JSON`

const FINALIZE_HELP = `Usage: errilo-cli release finalize [<org>/]<version> [options]

Finalize a release: set its release date, now by default.

Options:
  --released <date>  Release date (ISO 8601), default: now
  --url <url>        URL of the release
  -n, --dry-run      Show what would be done, without any request
  --json             Print the release as JSON`

const VIEW_HELP = `Usage: errilo-cli release view [<org>/]<version> [options]

Show a release.

Options:
  -f, --fresh  Accepted for compatibility with Sentry CLI (errilo-cli keeps no cache)
  --json       Print the release as JSON`

const SUBCOMMANDS = {
  create: { help: CREATE_HELP, run: create },
  finalize: { help: FINALIZE_HELP, run: finalize },
  view: { help: VIEW_HELP, run: view },
} as const

export const releaseCommand: Command = {
  name: 'release',
  summary: 'Create, finalize and view releases',
  help: `Usage: errilo-cli release <subcommand> [options]

Subcommands:
  create [<org>/]<version>    Create a release
  finalize [<org>/]<version>  Finalize a release
  view [<org>/]<version>      Show a release

Run 'errilo-cli release <subcommand> --help' for the options of a subcommand.`,
  handlesHelp: true,
  run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${releaseCommand.help}\n`)
      return ExitCode.Success
    }
    if (name === undefined) {
      throw new UsageError('release needs a subcommand: create, finalize or view')
    }
    const subcommand = SUBCOMMANDS[name as keyof typeof SUBCOMMANDS]
    if (!subcommand) throw new UsageError(`unknown subcommand 'release ${name}'`)
    if (rest.includes('--help')) {
      context.io.stdout(`${subcommand.help}\n`)
      return ExitCode.Success
    }
    return subcommand.run(rest, context)
  },
}

/** `acme/1.0.0` → organization `acme`, version `1.0.0`; `1.0.0` → the configured organization. */
function parseReleaseRef(
  subcommand: string,
  positionals: readonly string[],
  config: Config,
): { org: string; version: string } {
  if (positionals.length !== 1) {
    throw new UsageError(`release ${subcommand} takes exactly one version`)
  }
  const value = positionals[0] as string
  const slash = value.indexOf('/')
  const org = slash > 0 ? value.slice(0, slash) : config.org?.value
  const version = slash > 0 ? value.slice(slash + 1) : value
  if (version.trim() === '') throw new UsageError(`release ${subcommand}: the version is empty`)
  if (!org) throw new CliError('missing organization: set SENTRY_ORG, --org or <org>/<version>')
  return { org, version }
}

/** `--json`: the release as Errilo returns it. */
function printJson(context: CommandContext, release: Release): number {
  context.io.stdout(`${JSON.stringify(release, null, 2)}\n`)
  return ExitCode.Success
}

function releasesPath(org: string, version?: string): string {
  const base = `api/0/organizations/${encodeURIComponent(org)}/releases/`
  return version === undefined ? base : `${base}${encodeURIComponent(version)}/`
}

function isoDate(value: string, option: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new UsageError(`invalid ${option} '${value}': expected an ISO 8601 date`)
  }
  return value
}

async function create(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('release create', args, {
    project: { type: 'string', multiple: true, short: 'p' },
    finalize: { type: 'boolean' },
    ref: { type: 'string' },
    url: { type: 'string' },
    'dry-run': { type: 'boolean', short: 'n' },
    json: { type: 'boolean' },
  })
  const config = context.config()
  const { org, version } = parseReleaseRef('create', positionals, config)
  const given = splitList([...context.projectFlags, ...(values.project ?? [])])
  // A global `--project org/project` sets the configured project: keep its project part.
  const projects = [
    ...new Set(given.length > 0 ? given.map((slug) => slug.split('/').at(-1) as string) : []),
  ]
  if (projects.length === 0 && config.project) projects.push(config.project.value)
  if (projects.length === 0) {
    throw new CliError('missing project: set SENTRY_PROJECT, --project or -p')
  }

  const body: Record<string, unknown> = { version, projects }
  if (values.ref) body.ref = values.ref
  if (values.url) body.url = values.url
  if (values.finalize) body.dateReleased = new Date().toISOString()

  if (values['dry-run']) {
    context.io.stdout(
      `Would create release ${version} in ${org} for ${projects.join(', ')}` +
        `${values.finalize ? ', finalized' : ''} (dry run: nothing sent)\n`,
    )
    return ExitCode.Success
  }

  const client = new ErriloClient(config, context.logger)
  const release = await client.json<Release>('POST', releasesPath(org), body)
  if (values.json) return printJson(context, release)
  context.io.stdout(
    `Created release ${version} for ${projects.join(', ')}${values.finalize ? ', finalized' : ''}\n`,
  )
  if (!values.finalize) {
    context.io.stdout(`Finalize it with: errilo-cli release finalize ${version}\n`)
  }
  return ExitCode.Success
}

async function finalize(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('release finalize', args, {
    released: { type: 'string' },
    url: { type: 'string' },
    'dry-run': { type: 'boolean', short: 'n' },
    json: { type: 'boolean' },
  })
  const config = context.config()
  const { org, version } = parseReleaseRef('finalize', positionals, config)
  const released = values.released
    ? isoDate(values.released, '--released')
    : new Date().toISOString()
  const body: Record<string, unknown> = { dateReleased: released }
  if (values.url) body.url = values.url

  if (values['dry-run']) {
    context.io.stdout(
      `Would finalize release ${version} in ${org}, released ${released} (dry run: nothing sent)\n`,
    )
    return ExitCode.Success
  }

  const client = new ErriloClient(config, context.logger)
  const release = await client.json<Release>('PUT', releasesPath(org, version), body)
  if (values.json) return printJson(context, release)
  context.io.stdout(`Finalized release ${version}, released ${release.dateReleased ?? released}\n`)
  return ExitCode.Success
}

async function view(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('release view', args, {
    fresh: { type: 'boolean', short: 'f' },
    json: { type: 'boolean' },
  })
  const config = context.config()
  const { org, version } = parseReleaseRef('view', positionals, config)
  const client = new ErriloClient(config, context.logger)
  const release = await client.json<Release>('GET', releasesPath(org, version))
  if (values.json) return printJson(context, release)
  const rows: [string, string][] = [
    ['Version', release.version],
    ['Status', release.dateReleased ? 'Finalized' : 'Unreleased'],
    ['Created', release.dateCreated ?? '—'],
    ['Released', release.dateReleased ?? '—'],
    ['Last event', release.lastEvent ?? '—'],
    ['New issues', String(release.newGroups ?? 0)],
    ['Projects', (release.projects ?? []).map((project) => project.slug).join(', ') || '—'],
  ]
  if (release.ref) rows.splice(4, 0, ['Ref', release.ref])
  if (release.url) rows.splice(4, 0, ['URL', release.url])
  context.io.stdout(
    `${rows.map(([label, value]) => `${`${label}:`.padEnd(12)}${value}`).join('\n')}\n`,
  )
  return ExitCode.Success
}
