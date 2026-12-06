import type { Config } from '../config.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import type { CommandContext } from './types.ts'

/** What errilo-cli reads of a release returned by Errilo (Sentry's release format). */
export interface Release {
  version: string
  url?: string | null
  dateCreated?: string | null
  dateReleased?: string | null
  lastEvent?: string | null
  newGroups?: number | null
  ref?: string | null
  projects?: { slug: string }[]
}

/** `acme/1.0.0` → organization `acme`, version `1.0.0`; `1.0.0` → the configured organization. */
export function parseReleaseRef(
  subcommand: string,
  positionals: readonly string[],
  config: Config,
  command = 'release',
): { org: string; version: string } {
  if (positionals.length !== 1) {
    throw new UsageError(`${command} ${subcommand} takes exactly one version`)
  }
  const value = positionals[0] as string
  const slash = value.indexOf('/')
  const org = slash > 0 ? value.slice(0, slash) : config.org?.value
  const version = slash > 0 ? value.slice(slash + 1) : value
  if (version.trim() === '') throw new UsageError(`${command} ${subcommand}: the version is empty`)
  if (!org) throw new CliError('missing organization: set SENTRY_ORG, --org or <org>/<version>')
  return { org, version }
}

/** Path of the releases of an organization, or of one release. */
export function releasesPath(org: string, version?: string): string {
  const base = `api/0/organizations/${encodeURIComponent(org)}/releases/`
  return version === undefined ? base : `${base}${encodeURIComponent(version)}/`
}

/** `--json`: what Errilo returned, as is. */
export function printJson(context: CommandContext, value: unknown): number {
  context.io.stdout(`${JSON.stringify(value, null, 2)}\n`)
  return ExitCode.Success
}
