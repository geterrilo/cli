import { parseCommandArgs, splitList } from '../args.ts'
import { explainUnknownSubcommand } from '../compat.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import { parseReleaseRef, printJson, type Release, releasesPath } from './release-common.ts'
import { DEPLOY_HELP, DEPLOYS_HELP, deploy, deploys } from './release-deploy.ts'
import { PROPOSE_VERSION_HELP, proposeVersionCommand } from './release-propose-version.ts'
import { SET_COMMITS_HELP, setCommits } from './release-set-commits.ts'
import type { Command, CommandContext } from './types.ts'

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

/** Subcommand names that Sentry CLI v4 itself accepts (checked with `sentry` 4.2.0). */
const SUBCOMMAND_ALIASES: Readonly<Record<string, string>> = { new: 'create' }

const SUBCOMMANDS = {
  create: { help: CREATE_HELP, run: create },
  finalize: { help: FINALIZE_HELP, run: finalize },
  view: { help: VIEW_HELP, run: view },
  'set-commits': { help: SET_COMMITS_HELP, run: setCommits },
  deploy: { help: DEPLOY_HELP, run: deploy },
  deploys: { help: DEPLOYS_HELP, run: deploys },
  'propose-version': { help: PROPOSE_VERSION_HELP, run: proposeVersionCommand },
} as const

export const releaseCommand: Command = {
  name: 'release',
  summary: 'Create, finalize, view releases and set their commits',
  help: `Usage: errilo-cli release <subcommand> [options]

Subcommands:
  create [<org>/]<version>    Create a release
  finalize [<org>/]<version>  Finalize a release
  view [<org>/]<version>      Show a release
  set-commits [<org>/]<version>  Associate commits with a release
  deploy [<org>/]<version> <environment> [name]  Record a deploy
  deploys [<org>/]<version>  List the deploys of a release
  propose-version             Print a version for the release (--calver: a readable one)

'release new' is accepted for 'release create', as in Sentry CLI v4.

Run 'errilo-cli release <subcommand> --help' for the options of a subcommand.`,
  handlesHelp: true,
  run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${releaseCommand.help}\n`)
      return ExitCode.Success
    }
    if (name === undefined) {
      throw new UsageError(
        'release needs a subcommand: create, finalize, view, set-commits, deploy, deploys or propose-version',
      )
    }
    const subcommand = SUBCOMMANDS[(SUBCOMMAND_ALIASES[name] ?? name) as keyof typeof SUBCOMMANDS]
    if (!subcommand) {
      throw new UsageError(
        explainUnknownSubcommand('release', name, rest, Object.keys(SUBCOMMANDS)),
      )
    }
    if (rest.includes('--help')) {
      context.io.stdout(`${subcommand.help}\n`)
      return ExitCode.Success
    }
    return subcommand.run(rest, context)
  },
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
