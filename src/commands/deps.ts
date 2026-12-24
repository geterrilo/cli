import { parseCommandArgs, unexpectedWord } from '../args.ts'
import {
  collectDependencies,
  type Inventory,
  type LeftOut,
  type ReleasePackage,
} from '../deps/collect.ts'
import { DirectoryReader } from '../deps/files.ts'
import {
  detectNodeRuntime,
  type RuntimeChoice,
  runtimeDryRunLines,
  runtimeFromOptions,
  runtimeSummary,
  skippedLines,
} from '../deps/runtime.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { GitRepository } from '../git.ts'
import { ErriloClient, HttpError } from '../http.ts'
import { oneLine } from '../text.ts'
import type { Command, CommandContext } from './types.ts'

const UPLOAD_HELP = `Usage: errilo-cli deps upload [options]

Send the production dependencies of a release to Errilo, read from the lock files of a
directory, so that Errilo can tell when a vulnerability affects what runs in production.
The list replaces the one errilo-cli sent for the release before. With no production
package found, nothing is sent and the previous list is kept. The organization and the
project come from the configuration (--org, --project, SENTRY_ORG, SENTRY_PROJECT...). The
token needs the project:releases scope. Nothing else is requested: no registry is queried.

Lock files, read at the root of the directory only (never a link, never a file outside it):
  package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock (npm), composer.lock (Packagist),
  poetry.lock, uv.lock (PyPI), Cargo.lock (crates.io)
Manifests and settings read to tell production from development and public from private:
  package.json, Cargo.toml (and the members of its workspace), .npmrc, .yarnrc, .yarnrc.yml,
  bunfig.toml, and the environment (npm_config_registry...). Their content is never shown.

Runtime: the Node.js version the release runs on is sent too, when the directory declares an
exact one (x.y.z, a leading v allowed), read at the root in this order, the first one wins:
  .nvmrc, .node-version, package.json engines.node, then the last FROM of Dockerfile (only
  the last one counts: the final stage is what runs in production; node:26.15.0-alpine). A range (>=26, ^26.1.0), an alias (lts/*) or a tag (node:26) is never
  sent: --dry-run says why. An upload with no runtime removes the one Errilo had declared for the release.

pnpm workspaces: --workspace <path> reads the pnpm-lock.yaml at the root of the directory and
lists only what the importer <path> (as written under importers, apps/api) reaches in
production, with the production dependencies of the workspace members it uses (link:); the
members themselves are local code, never sent. No other lock file is read. An unknown
importer fails and names the known ones. The runtime is read in <path> first, then at the
root. A package that a production package only declares as an optional peer is never
followed: it is production only when a production path reaches it on its own.

Provenance (npm only): for each package, whether the project declares it, the direct
dependencies it is reached through and one shortest path from one of them, read from the lock
files (package-lock.json v2 and v3, pnpm-lock.yaml, yarn.lock, bun.lock), so that Errilo can tell
which dependency to upgrade. A private package, local code or a development package never shows
in it, and a path that would name one is not sent. --dry-run shows it. An Errilo that does not
know it yet refuses it: errilo-cli then sends the list again without it, and says so.

Left out: development dependencies, local code (paths, links, workspace members) and
packages from a private registry or a git repository, unless --include-private. A lock file
that does not note the registry of a package (pnpm, Yarn 2+, Bun) is completed with the
registry settings of the directory, and only those: a registry set elsewhere (~/.npmrc) is
not seen. Check with --dry-run.

Options:
  --release <version>  Release to send the list for (default: SENTRY_RELEASE, else the
                       commit HEAD of the git checkout)
  --dir <path>         Directory holding the lock files (default: the current directory)
  --workspace <path>   Importer of pnpm-lock.yaml to list, relative to --dir (apps/api)
  --include-private    Also send the packages of a private registry or a git repository
  --runtime <version>  Node.js version of the release (an exact x.y.z), instead of the files
  --no-runtime         Send no runtime, whatever the files declare
  -n, --dry-run        Print what would be sent, without any request (no token needed)`

export const depsCommand: Command = {
  name: 'deps',
  summary: 'Send the dependencies of a release to Errilo',
  help: `Usage: errilo-cli deps <subcommand> [options]

Subcommands:
  upload  Send the production dependencies read from the lock files of a release

Run 'errilo-cli deps upload --help' for the options.`,
  handlesHelp: true,
  async run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${depsCommand.help}\n`)
      return ExitCode.Success
    }
    if (name === undefined) throw new UsageError('deps needs a subcommand: upload')
    if (name !== 'upload') {
      throw new UsageError(`unknown subcommand 'deps ${unexpectedWord(name)}' (available: upload)`)
    }
    if (rest.includes('--help')) {
      context.io.stdout(`${UPLOAD_HELP}\n`)
      return ExitCode.Success
    }
    return await upload(rest, context)
  },
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** `--release`, else `SENTRY_RELEASE`, else the commit of the checkout (what Sentry CLI v4 does). */
function resolveRelease(given: string | undefined, context: CommandContext): string {
  // An empty or blank SENTRY_RELEASE counts as unset.
  const fromEnv = context.env.SENTRY_RELEASE?.trim()
  const release = given ?? (fromEnv ? fromEnv : undefined) ?? headCommit(context.cwd)
  const value = release?.trim()
  if (value === undefined || value === '') {
    throw new UsageError(
      given === undefined
        ? 'deps upload needs a release: pass --release, set SENTRY_RELEASE, or run it in a git checkout that has a commit'
        : 'invalid --release: it is empty',
    )
  }
  // A control character, a tab or a line break would end up in the path and the terminal.
  if (value === '.' || value === '..' || oneLine(value) !== value) {
    throw new UsageError(`invalid release '${oneLine(value, { max: 80 })}'`)
  }
  return value
}

function headCommit(cwd: string): string | undefined {
  try {
    return new GitRepository(cwd).headCommit()
  } catch {
    return undefined
  }
}

function countsByEcosystem(packages: readonly ReleasePackage[]): string {
  const counts = new Map<string, number>()
  for (const entry of packages) counts.set(entry.ecosystem, (counts.get(entry.ecosystem) ?? 0) + 1)
  return [...counts].map(([ecosystem, count]) => `${ecosystem} ${count}`).join(', ')
}

function leftOut(left: LeftOut): string | undefined {
  const parts = [
    left.development > 0 ? `${left.development} development` : undefined,
    left.otherWorkspaces > 0 ? `${left.otherWorkspaces} of other workspaces only` : undefined,
    left.private > 0 ? `${left.private} private (--include-private sends them)` : undefined,
    left.local > 0 ? `${left.local} local` : undefined,
    left.invalid > 0 ? `${left.invalid} invalid` : undefined,
  ].filter((part) => part !== undefined)
  return parts.length > 0 ? `Left out: ${parts.join(', ')}` : undefined
}

/** Workspace members listed by `--dry-run`, at most. */
const MAX_MEMBERS_SHOWN = 20

/** `Workspace: apps/api (members followed: packages/shared)`; member names come from the lock file. */
function workspaceLine(workspace: NonNullable<Inventory['workspace']>): string {
  const { name, members } = workspace
  if (members.length === 0) return `Workspace: ${name}`
  const shown = members.slice(0, MAX_MEMBERS_SHOWN).map((member) => oneLine(member, { max: 100 }))
  const more =
    members.length > MAX_MEMBERS_SHOWN ? `, and ${members.length - MAX_MEMBERS_SHOWN} more` : ''
  return `Workspace: ${name} (members followed: ${shown.join(', ')}${more})`
}

/**
 * `--workspace`: an importer of `pnpm-lock.yaml`, a plain path inside `--dir` (`apps/api`). A
 * leading `./` and a trailing `/` are dropped; `..`, an absolute path, a backslash, a drive or a
 * control character is refused before anything is read.
 */
export function parseWorkspace(given: string | undefined): string | undefined {
  if (given === undefined) return undefined
  if (given.trim() === '') throw new UsageError('invalid --workspace: it is empty')
  let value = given
  while (value.startsWith('./')) value = value.slice(2)
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  if (value === '') value = '.'
  const parts = value.split('/')
  const plain =
    value === '.' ||
    (oneLine(value) === value &&
      parts.every((part) => part !== '' && part !== '.' && part !== '..' && !/[\\:]/.test(part)))
  if (!plain) {
    throw new UsageError(
      `invalid --workspace '${oneLine(given, { max: 200 })}': expected a path inside --dir as written under importers in pnpm-lock.yaml (apps/api), never '..', an absolute path or a backslash`,
    )
  }
  return value
}

/** The workspace directory, when it is there, must be a real directory: a link is never followed. */
function assertWorkspaceFolder(reader: DirectoryReader, workspace: string): void {
  if (workspace === '.') return
  const kind = reader.kind(workspace)
  if (kind === 'other' || kind === 'file') {
    throw new CliError(
      `--workspace ${workspace} is a symbolic link or not a directory (links are never followed); nothing sent`,
    )
  }
}

/** What Errilo answers to the upload: the number of packages stored and whether it made the release. */
function isUploadAnswer(answer: unknown): answer is { packages: number; releaseCreated: boolean } {
  return (
    typeof answer === 'object' &&
    answer !== null &&
    typeof (answer as Record<string, unknown>).packages === 'number' &&
    typeof (answer as Record<string, unknown>).releaseCreated === 'boolean'
  )
}

/** `  npm css-what 6.2.2  via mjml: mjml > mjml-core` for a transitive package. */
function dryRunLine(entry: ReleasePackage): string {
  const line = `  ${entry.ecosystem} ${entry.name} ${entry.version}`
  if (entry.direct === true || (entry.via === undefined && entry.path === undefined)) return line
  const via = entry.via && entry.via.length > 0 ? `via ${entry.via.join(', ')}` : ''
  const path = entry.path ? entry.path.join(' > ') : ''
  return `${line}  ${[via, path].filter((part) => part !== '').join(': ')}`.trimEnd()
}

function dryRun(
  inventory: Inventory,
  filesRead: readonly string[],
  release: string,
  runtimeChoice: RuntimeChoice,
  context: CommandContext,
): number {
  const byEcosystem = countsByEcosystem(inventory.packages)
  const left = leftOut(inventory.left)
  const lines = [
    `Release: ${release}`,
    ...(inventory.workspace ? [workspaceLine(inventory.workspace)] : []),
    `Files read: ${filesRead.join(', ')}`,
    `Packages: ${inventory.packages.length}${byEcosystem === '' ? '' : ` (${byEcosystem})`}`,
    ...inventory.packages.map(dryRunLine),
    ...(left ? [left] : []),
    ...runtimeDryRunLines(runtimeChoice),
    'Dry run: nothing was sent.',
  ]
  context.io.stdout(`${lines.join('\n')}\n`)
  return ExitCode.Success
}

async function send(
  inventory: Inventory,
  release: string,
  shownRelease: string,
  runtimeChoice: RuntimeChoice,
  context: CommandContext,
): Promise<number> {
  const config = context.config()
  const org = config.org?.value
  const project = config.project?.value
  if (!org) throw new CliError('missing organization: set SENTRY_ORG or --org')
  if (!project) throw new CliError('missing project: set SENTRY_PROJECT or --project')
  const client = new ErriloClient(config, context.logger, 'project:releases')
  const path = `api/v1/organizations/${encodeURIComponent(org)}/projects/${encodeURIComponent(project)}/releases/${encodeURIComponent(release)}/packages`
  // Without a runtime the key is omitted: Errilo then clears the declared one.
  const runtime = runtimeChoice.runtime
    ? { runtime: { name: 'node', version: runtimeChoice.runtime.version } }
    : {}
  let answer: unknown
  let withoutProvenance = false
  try {
    answer = await client.json<unknown>('PUT', path, { packages: inventory.packages, ...runtime })
  } catch (error) {
    // An Errilo older than geterrilo/errilo#746 refuses the provenance keys with a 422.
    const hasProvenance = inventory.packages.some(
      (entry) => entry.direct !== undefined || entry.via !== undefined || entry.path !== undefined,
    )
    if (!(error instanceof HttpError) || error.status !== 422 || !hasProvenance) throw error
    const plain = inventory.packages.map(({ ecosystem, name, version }) => ({
      ecosystem,
      name,
      version,
    }))
    answer = await client.json<unknown>('PUT', path, { packages: plain, ...runtime })
    withoutProvenance = true
  }
  if (!isUploadAnswer(answer)) {
    throw new CliError('Errilo answered something errilo-cli does not understand')
  }
  const byEcosystem = countsByEcosystem(inventory.packages)
  const details = byEcosystem === '' ? '' : ` (${byEcosystem})`
  const left = leftOut(inventory.left)
  const lines = [
    `Sent ${plural(inventory.packages.length, 'package')}${details} for release ${shownRelease}${inventory.workspace ? `, workspace ${inventory.workspace.name}` : ''}: Errilo stored ${plural(answer.packages, 'package')}${answer.releaseCreated ? ', release created' : ''}${runtimeSummary(runtimeChoice)}.`,
    ...(withoutProvenance
      ? [
          'Errilo refused the provenance of the packages (an older version?): the list was sent without it.',
        ]
      : []),
    ...(left ? [left] : []),
    ...skippedLines(runtimeChoice),
  ]
  context.io.stdout(`${lines.join('\n')}\n`)
  return ExitCode.Success
}

async function upload(args: readonly string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('deps upload', args, {
    release: { type: 'string' },
    dir: { type: 'string' },
    workspace: { type: 'string' },
    'include-private': { type: 'boolean' },
    runtime: { type: 'string' },
    'no-runtime': { type: 'boolean' },
    'dry-run': { type: 'boolean', short: 'n' },
  })
  if (positionals.length > 0) {
    throw new UsageError(
      `deps upload takes no argument (got '${oneLine(unexpectedWord(positionals[0] as string), { max: 80 })}'): use --dir to choose the directory`,
    )
  }
  const workspace = parseWorkspace(values.workspace)
  const release = resolveRelease(values.release, context)
  const reader = new DirectoryReader(values.dir ?? '.', context.cwd)
  // The options are validated first; the files of the runtime are read after the lock files.
  const fixedRuntime = runtimeFromOptions(values)
  if (workspace !== undefined) assertWorkspaceFolder(reader, workspace)
  const inventory = collectDependencies(reader, {
    includePrivate: values['include-private'] === true,
    env: context.env,
    workspace,
  })
  const warningsOfInventory = reader.warnings.length
  // A workspace declares its own runtime, else the root of the monorepo does (`.nvmrc`).
  const runtimeFolders = workspace === undefined || workspace === '.' ? [''] : [workspace, '']
  const runtimeChoice = fixedRuntime ?? detectNodeRuntime(reader, runtimeFolders)
  // The runtime files go through the same reader: their warnings and their names join the others.
  const warnings = [...inventory.warnings, ...reader.warnings.slice(warningsOfInventory)]
  const filesRead = [...new Set(reader.filesRead)]
  for (const warning of warnings) context.logger.warn(oneLine(warning, { max: 300 }))
  const empty = inventory.packages.length === 0
  if (empty) {
    // An empty list would replace the release's inventory with nothing: it is never sent.
    const files = inventory.lockFiles.join(', ')
    const where = workspace === undefined ? files : `${files} for workspace ${workspace}`
    let warning = `no production dependency found in ${where}`
    if (inventory.left.private > 0) {
      warning = `no public production dependency found in ${where}; private packages are left out unless --include-private`
    } else if (workspace === undefined) {
      warning += '; Yarn and npm workspaces are not followed'
    }
    context.logger.warn(warning)
    if (runtimeChoice.runtime) {
      context.logger.warn('a runtime was found, but it is never sent without packages')
    }
  }
  const shownRelease = oneLine(release, { max: 200 })
  if (values['dry-run']) return dryRun(inventory, filesRead, shownRelease, runtimeChoice, context)
  if (empty) {
    const left = leftOut(inventory.left)
    context.io.stdout(
      `Nothing sent for release ${shownRelease}: Errilo's list for it is unchanged.\n${left ? `${left}\n` : ''}`,
    )
    return ExitCode.Success
  }
  return await send(inventory, release, shownRelease, runtimeChoice, context)
}
