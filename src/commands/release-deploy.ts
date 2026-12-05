import { parseCommandArgs } from '../args.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import { parseReleaseRef, printJson, releasesPath } from './release-common.ts'
import type { CommandContext } from './types.ts'

/** A deploy as Errilo returns it (Sentry's format). */
interface Deploy {
  id?: string
  environment?: string
  name?: string | null
  url?: string | null
  dateStarted?: string | null
  dateFinished?: string | null
}

export const DEPLOY_HELP = `Usage: errilo-cli release deploy [<org>/]<version> <environment> [name] [options]

Record that a release was deployed to an environment.

Options:
  --url <url>          URL of the deploy (a CI run, for instance)
  --started <date>     Start of the deploy (ISO 8601)
  --finished <date>    End of the deploy (ISO 8601), default: now
  -t, --time <seconds> Duration of the deploy: started = now - seconds, finished = now
  -n, --dry-run        Show what would be sent, without any request
  --json               Print the deploy as JSON`

export const DEPLOYS_HELP = `Usage: errilo-cli release deploys [<org>/]<version> [--json]

List the deploys of a release, the most recent first.`

function isoDate(value: string, option: string): string {
  if (Number.isNaN(new Date(value).getTime())) {
    throw new UsageError(`invalid ${option} '${value}': expected an ISO 8601 date`)
  }
  return value
}

export async function deploy(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('release deploy', args, {
    url: { type: 'string' },
    started: { type: 'string' },
    finished: { type: 'string' },
    time: { type: 'string', short: 't' },
    'dry-run': { type: 'boolean', short: 'n' },
    json: { type: 'boolean' },
  })
  const [ref, environment, name, ...extra] = positionals
  if (ref === undefined || environment === undefined || extra.length > 0) {
    throw new UsageError('release deploy takes a version, an environment and an optional name')
  }
  if (environment.trim() === '') throw new UsageError('release deploy: the environment is empty')
  const config = context.config()
  const { org, version } = parseReleaseRef('deploy', [ref], config)

  const body: Record<string, unknown> = { environment }
  if (name !== undefined) body.name = name
  if (values.url !== undefined) body.url = values.url
  if (values.time !== undefined) {
    if (values.started !== undefined || values.finished !== undefined) {
      throw new UsageError(
        '--time sets the start and the end: do not combine it with --started or --finished',
      )
    }
    if (!/^\d+$/.test(values.time)) {
      throw new UsageError(`invalid --time '${values.time}': expected a number of seconds`)
    }
    const now = Date.now()
    body.dateStarted = new Date(now - Number(values.time) * 1000).toISOString()
    body.dateFinished = new Date(now).toISOString()
  } else {
    if (values.started !== undefined) body.dateStarted = isoDate(values.started, '--started')
    if (values.finished !== undefined) body.dateFinished = isoDate(values.finished, '--finished')
  }

  const label = `${version} to ${environment}${name === undefined ? '' : ` (${name})`}`
  if (values['dry-run']) {
    context.io.stdout(`Would record the deploy of ${label} in ${org} (dry run: nothing sent)\n`)
    return ExitCode.Success
  }

  const client = new ErriloClient(config, context.logger)
  const created = await client.json<Deploy>('POST', `${releasesPath(org, version)}deploys/`, body)
  if (values.json) return printJson(context, created)
  context.io.stdout(`Recorded the deploy of ${label}\n`)
  return ExitCode.Success
}

export async function deploys(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('release deploys', args, {
    json: { type: 'boolean' },
  })
  const config = context.config()
  const { org, version } = parseReleaseRef('deploys', positionals, config)
  const client = new ErriloClient(config, context.logger)
  const list = await client.json<Deploy[]>('GET', `${releasesPath(org, version)}deploys/`)
  if (values.json) return printJson(context, list)
  if (!Array.isArray(list) || list.length === 0) {
    context.io.stdout(`No deploy of release ${version}\n`)
    return ExitCode.Success
  }
  for (const item of list) {
    const when = item.dateFinished ?? item.dateStarted ?? '—'
    const name = item.name ? ` (${item.name})` : ''
    const url = item.url ? `  ${item.url}` : ''
    context.io.stdout(`${when}  ${item.environment ?? '—'}${name}${url}\n`)
  }
  return ExitCode.Success
}
