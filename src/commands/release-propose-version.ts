import { parseCommandArgs } from '../args.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { proposeVersion, readableVersion } from '../release-name.ts'
import { printJson } from './release-common.ts'
import type { CommandContext } from './types.ts'

export const PROPOSE_VERSION_HELP = `Usage: errilo-cli release propose-version [options]

Print a version for the release, alone on stdout. Local only: no request, no token.

  export SENTRY_RELEASE="$(errilo-cli release propose-version --calver)"

Without option, the same version as Sentry CLI v4: SENTRY_RELEASE, else the commit given by
the CI or the host (GITHUB_SHA, CI_COMMIT_SHA, VERCEL_GIT_COMMIT_SHA...), else the commit HEAD
of the git checkout.

Options:
  --calver  Print a readable version made from the date of the commit, such as
            2026.52.32020+a1b2c3d: year 2026, week 52, day 3 (Wednesday), 20:20 UTC,
            commit a1b2c3d
  --json    Print the version and where it comes from as JSON

With --calver, SENTRY_RELEASE is not read, and the same commit always gives the same version:
one commit is enough, the git history is not needed. When git cannot read a commit there (a
Docker build without .git, for example), the full commit SHA given by the CI is printed
instead, with a warning.`

export function proposeVersionCommand(args: readonly string[], context: CommandContext): number {
  const { values, positionals } = parseCommandArgs('release propose-version', args, {
    calver: { type: 'boolean' },
    json: { type: 'boolean' },
  })
  if (positionals.length > 0) {
    throw new UsageError('release propose-version takes no argument')
  }
  const { env, cwd, io, logger } = context
  let proposed: { version: string; source: string }
  if (values.calver) {
    const readable = readableVersion(env, cwd)
    if (readable.fallback) {
      logger.warn(
        `no commit that git can read here (no checkout, git not installed, or a directory owned by another user): using the full commit SHA of ${readable.source} instead of a readable version`,
      )
    }
    proposed = { version: readable.version, source: readable.source }
  } else {
    proposed = proposeVersion(env, cwd)
  }
  if (values.json) return printJson(context, proposed)
  io.stdout(`${proposed.version}\n`)
  io.stderr(`Detected from ${proposed.source === 'git' ? 'git HEAD' : proposed.source}\n`)
  return ExitCode.Success
}
