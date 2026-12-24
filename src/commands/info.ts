import { unexpectedWord } from '../args.ts'
import { type Config, MASKED_TOKEN, type Setting } from '../config.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { replaceControls } from '../text.ts'
import type { Command } from './types.ts'

export const infoCommand: Command = {
  name: 'info',
  summary: 'Print the resolved configuration and where each value comes from',
  help: `Usage: errilo-cli info [--no-defaults]

Print the resolved configuration: Errilo URL, organization, project and auth token
(always masked), each with where it comes from.

Sources, by priority:
  1. --org, --project
  2. ERRILO_URL, ERRILO_AUTH_TOKEN, ERRILO_ORG, ERRILO_PROJECT
  3. SENTRY_HOST or SENTRY_URL, SENTRY_AUTH_TOKEN or SENTRY_TOKEN, SENTRY_ORG, SENTRY_PROJECT
  4. .sentryclirc, from the current directory up to the root, then ~/.sentryclirc
     ([defaults] url, org, project; [auth] token)
  5. Default URL: the Errilo of errilo-cli auth login, else https://app.errilo.com

As with Sentry CLI v4, the token of errilo-cli auth login comes before the others (unless
SENTRY_FORCE_ENV_TOKEN is set), for its own Errilo only. The user of the login is shown.

SENTRY_PROJECT (or any project source) accepts <org>/<project>.

Options:
  --no-defaults  Only require an auth token, not a default organization and project

Exits with 1 if the auth token, or the organization or project, is missing.`,
  run(args, { io, config }) {
    let requireDefaults = true
    for (const arg of args) {
      if (arg === '--no-defaults') requireDefaults = false
      else throw new UsageError(`unexpected argument '${unexpectedWord(arg)}' for info`)
    }

    const resolved = config()
    io.stdout(formatInfo(resolved))

    const missing: string[] = []
    if (!resolved.authToken) missing.push('auth token (SENTRY_AUTH_TOKEN)')
    if (requireDefaults && !resolved.org) missing.push('organization (SENTRY_ORG)')
    if (requireDefaults && !resolved.project) missing.push('project (SENTRY_PROJECT)')
    if (missing.length > 0) throw new CliError(`missing ${missing.join(', ')}`)
    return ExitCode.Success
  },
}

export function formatInfo(config: Config): string {
  const rows: [string, Setting | undefined, string?][] = [
    ['URL', config.url],
    ['Organization', config.org],
    ['Project', config.project],
    ['Auth token', config.authToken, MASKED_TOKEN],
  ]
  const lines = rows.map(([label, setting, shown]) => {
    const value = setting ? `${shown ?? setting.value} (${setting.source})` : '(not set)'
    return `${`${label}:`.padEnd(14)}${value}`
  })
  // The user of `errilo-cli auth login`, when its token is the one used.
  if (config.user) {
    lines.push(`${'User:'.padEnd(14)}${replaceControls(config.user)} (errilo-cli auth login)`)
  }
  return `${lines.join('\n')}\n`
}
