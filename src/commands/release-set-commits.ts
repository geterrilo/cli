import { parseCommandArgs, splitList } from '../args.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { type Commit, GitRepository } from '../git.ts'
import { ErriloClient } from '../http.ts'
import { parseReleaseRef, releasesPath } from './release-common.ts'
import type { CommandContext } from './types.ts'

/** Same default as Sentry CLI v4. */
const DEFAULT_DEPTH = 20

const SHA_PATTERN = /^[0-9a-f]{7,64}$/i

export const SET_COMMITS_HELP = `Usage: errilo-cli release set-commits [<org>/]<version> [options]

Associate commits with a release, read from the local git history. Only metadata is sent:
sha, author name, date, message and the paths of the files changed, never their content.

Without option: the commits since the last commit of the previous release, or the last
${DEFAULT_DEPTH} commits when there is none.

Options:
  --local                    The last commits of the local history (see --initial-depth)
  --from <ref>               The commits after <ref> (a tag, a sha), up to HEAD; implies --local
  --path <path>...           Only the commits touching these paths, comma-separated; implies --local
  --initial-depth <n>        Number of commits read when there is no --from and no previous
                             release with a commit (default: ${DEFAULT_DEPTH})
  --commit <repo@sha>...     Set the commit explicitly: REPO@SHA or REPO@PREV..SHA
                             (comma-separated)
  --clear                    Remove the commits of the release
  --auto                     Not available: Errilo has no repository integration. Use the
                             default (no option) or --local`

/** A git ref given on the command line: never read as an option by git. */
function gitRef(value: string, option: string): string {
  if (value.startsWith('-') || /\s/.test(value)) {
    throw new UsageError(`invalid ${option} '${value}': expected a tag, a branch or a sha`)
  }
  return value
}

/** `owner/repo@sha` or `owner/repo@prev..sha` → a ref of the Sentry release API. */
function parseCommitRef(value: string) {
  const match = /^(.+)@(?:([0-9a-f]+)\.\.)?([0-9a-f]+)$/i.exec(value)
  const [, repository, previous, commit] = match ?? []
  if (
    !repository ||
    !commit ||
    !SHA_PATTERN.test(commit) ||
    (previous && !SHA_PATTERN.test(previous))
  ) {
    throw new UsageError(`invalid --commit '${value}': expected REPO@SHA or REPO@PREV..SHA`)
  }
  return previous ? { repository, commit, previousCommit: previous } : { repository, commit }
}

/**
 * The range of the commits of a release without option: after the last commit of the previous
 * release when this history has it, else the last `depth` commits.
 */
async function sincePreviousRelease(
  client: ErriloClient,
  releasePath: string,
  git: GitRepository,
  depth: number,
  context: CommandContext,
): Promise<{ from: string | undefined; since: string }> {
  const previous = await client.json<{ version?: string; lastCommit?: { id?: unknown } }>(
    'GET',
    `${releasePath}previous-with-commits/`,
  )
  const lastCommit = previous.lastCommit?.id
  // A sha from the server goes into a git argument: it must be one, and in this history.
  if (typeof lastCommit === 'string' && SHA_PATTERN.test(lastCommit) && git.hasCommit(lastCommit)) {
    return {
      from: lastCommit,
      since: `since release ${previous.version ?? lastCommit.slice(0, 12)}`,
    }
  }
  if (typeof lastCommit === 'string') {
    context.logger.warn(
      `the last commit of the previous release (${lastCommit.slice(0, 12)}) is not in the local ` +
        `history (shallow clone?): sending the last ${depth} commits`,
    )
  }
  return { from: undefined, since: `last ${depth}` }
}

export async function setCommits(
  args: readonly string[],
  context: CommandContext,
): Promise<number> {
  const { values, positionals } = parseCommandArgs('release set-commits', args, {
    auto: { type: 'boolean' },
    local: { type: 'boolean' },
    clear: { type: 'boolean' },
    commit: { type: 'string', multiple: true },
    path: { type: 'string', multiple: true },
    from: { type: 'string' },
    'initial-depth': { type: 'string' },
  })
  const config = context.config()
  const { org, version } = parseReleaseRef('set-commits', positionals, config)
  const paths = splitList(values.path)
  const refs = splitList(values.commit).map(parseCommitRef)
  const local = values.local === true || values.from !== undefined || paths.length > 0
  const selectedModes = [values.auto, values.clear, refs.length > 0, local].filter(Boolean).length
  if (selectedModes > 1) {
    throw new UsageError(
      'use only one of --auto, --clear, --commit and --local (or --from, --path)',
    )
  }
  const depthText = values['initial-depth'] ?? String(DEFAULT_DEPTH)
  if (!/^[1-9]\d*$/.test(depthText)) {
    throw new UsageError(`invalid --initial-depth '${depthText}': expected a positive number`)
  }
  const depth = Number(depthText)

  if (values.auto) {
    throw new CliError(
      '--auto needs a repository integration, which Errilo does not have: run ' +
        `'errilo-cli release set-commits ${version}' (commits since the previous release) or add --local`,
    )
  }

  const client = new ErriloClient(config, context.logger)
  const putRelease = (body: Record<string, unknown>) =>
    client.json<unknown>('PUT', releasesPath(org, version), body)

  if (values.clear) {
    // Sentry CLI v4 sends `refs: []`; Errilo only replaces the commit list when `commits` is there.
    await putRelease({ refs: [], commits: [] })
    context.io.stdout(`Cleared the commits of release ${version}\n`)
    return ExitCode.Success
  }

  if (refs.length > 0) {
    await putRelease({ refs })
    context.io.stdout(
      `Set ${refs.map((ref) => `${ref.repository}@${ref.commit.slice(0, 12)}`).join(', ')} on release ${version}\n`,
    )
    return ExitCode.Success
  }

  const git = new GitRepository(context.cwd)
  const range = local
    ? values.from === undefined
      ? { from: undefined, since: `last ${depth}` }
      : { from: gitRef(values.from, '--from'), since: `after ${values.from}` }
    : await sincePreviousRelease(client, releasesPath(org, version), git, depth, context)
  const { from, since } = range

  const repository = git.repositoryName()
  const commits: Commit[] = git
    .log({ from, depth, paths })
    .map((commit) => ({ ...commit, repository }))
  await putRelease({ commits })
  context.io.stdout(
    `Set ${commits.length} commit${commits.length === 1 ? '' : 's'} (${since}) on release ${version}\n`,
  )
  return ExitCode.Success
}
