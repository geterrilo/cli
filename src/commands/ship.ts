import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseCommandArgs, splitList } from '../args.ts'
import { runChild } from '../child.ts'
import { missingSettings } from '../config.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { HttpError, UnreachableError } from '../http.ts'
import { invalidReleaseName, readableVersion } from '../release-name.ts'
import { oneLine } from '../text.ts'
import { depsCommand, parseWorkspace } from './deps.ts'
import { releaseCommand } from './release.ts'
import { maskedCommand } from './run.ts'
import { sourcemapCommand } from './sourcemap.ts'
import type { Command, CommandContext } from './types.ts'

const DEFAULT_ENVIRONMENT = 'production'
/** The deploy does not wait longer than this for Errilo to process the source maps. */
const PROCESSING_SECONDS = 60

const HELP = `Usage: errilo-cli ship [<build directory>] [options] -- <deploy command>

Deploy, and tell Errilo everything about the release, under one name:
  1. choose the name of the release: --release, else SENTRY_RELEASE, else a readable one made
     from the commit (see 'release propose-version --calver')
  2. with a build directory: write the debug IDs and the release into it, then upload its source
     maps ('sourcemap inject --release', 'sourcemap upload')
  3. create the release and associate its commits ('release create', 'release set-commits')
  4. run the deploy command, with SENTRY_RELEASE and SENTRY_ENVIRONMENT in its environment
  5. record the deploy, then send the production dependencies ('release deploy', 'deps upload')

The deploy command runs without a shell, with the stdin and stdout of errilo-cli (which writes
on stderr then), and errilo-cli exits with its exit code. When it fails, no deploy is recorded
and no dependency is sent.

Errilo never blocks a deploy: a step that fails is a warning, and once Errilo does not answer,
the deploy command runs at once; the steps it missed are tried again after it. A missing token, organization or project is an error before
anything runs. The token needs the project:releases scope.

Give the build directory when the application is built before. When the deploy command builds it
(Next.js, Docker), leave it out: the build reads SENTRY_RELEASE.

Options:
  --release <version>   Name of the release
  --environment <name>  Environment of the deploy (default: SENTRY_ENVIRONMENT, else ${DEFAULT_ENVIRONMENT})
  --dir <path>          Directory holding the lock files (default: the current directory)
  --workspace <path>    Importer of pnpm-lock.yaml to list, relative to --dir (apps/api)
  -n, --dry-run         Print the name and the steps: nothing is sent, written or run`

interface Plan {
  release: string
  /** Where the name comes from, for the user. */
  releaseSource: string
  environment: string
  buildDirectory: string | undefined
  dir: string
  workspace: string | undefined
  command: string[]
  dryRun: boolean
}

export const shipCommand: Command = {
  name: 'ship',
  summary: 'Deploy a release: source maps, commits, deploy and dependencies in one command',
  help: HELP,
  async run(args, context) {
    const plan = readPlan(args, context)
    const config = context.config()
    const missing = missingSettings(config)
    const shownCommand = showCommand(plan.command, config.authToken?.value)
    if (plan.dryRun) {
      if (missing.length > 0) context.logger.warn(`missing ${missing.join(', ')}`)
      context.io.stdout(describe(plan, shownCommand))
      return ExitCode.Success
    }
    if (missing.length > 0) {
      throw new CliError(`missing ${missing.join(', ')}; the deploy command was not run`)
    }
    return await ship(plan, shownCommand, context)
  },
}

/** Reads the command line and checks all that can be before anything runs. */
function readPlan(args: readonly string[], context: CommandContext): Plan {
  const separator = args.indexOf('--')
  const command = separator === -1 ? [] : args.slice(separator + 1)
  if (command.length === 0) {
    throw new UsageError(
      'ship needs the deploy command after --: errilo-cli ship ./dist -- <command>',
    )
  }
  const { values, positionals } = parseCommandArgs('ship', args.slice(0, separator), {
    release: { type: 'string' },
    environment: { type: 'string' },
    dir: { type: 'string' },
    workspace: { type: 'string' },
    'dry-run': { type: 'boolean', short: 'n' },
  })
  if (positionals.length > 1) {
    throw new UsageError(
      'ship takes at most one build directory (the deploy command goes after --)',
    )
  }
  if (new Set(splitList(context.projectFlags)).size > 1) {
    throw new UsageError('ship takes one project: run it once per project')
  }

  const environment =
    values.environment ?? (context.env.SENTRY_ENVIRONMENT?.trim() || DEFAULT_ENVIRONMENT)
  if (environment.trim() === '' || oneLine(environment) !== environment) {
    throw new UsageError('invalid environment: it is empty or holds a control character')
  }
  const [buildDirectory] = positionals
  if (buildDirectory !== undefined && !isDirectory(resolve(context.cwd, buildDirectory))) {
    throw new CliError(
      `build directory '${buildDirectory}' does not exist: build the application first`,
    )
  }
  const dir = values.dir ?? '.'
  if (!isDirectory(resolve(context.cwd, dir)))
    throw new CliError(`directory '${dir}' does not exist`)

  const { version, source } = resolveRelease(values.release, context)
  return {
    release: version,
    releaseSource: source,
    environment,
    buildDirectory,
    dir,
    workspace: parseWorkspace(values.workspace),
    command,
    dryRun: values['dry-run'] === true,
  }
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
}

/** The one name of every step: `--release`, else `SENTRY_RELEASE`, else the readable name. */
function resolveRelease(given: string | undefined, context: CommandContext) {
  const fromEnv = context.env.SENTRY_RELEASE?.trim()
  if (given !== undefined || fromEnv) {
    const [version, source] =
      given === undefined ? [fromEnv as string, 'SENTRY_RELEASE'] : [given, '--release']
    const reason = invalidReleaseName(version)
    if (reason) throw new UsageError(`invalid release (${source}): ${reason}`)
    return { version, source }
  }
  const readable = readableVersion(context.env, context.cwd)
  if (readable.fallback) {
    context.logger.warn(
      `no commit that git can read here: the release is named after the full SHA of ${readable.source}`,
    )
  }
  return readable
}

/** The deploy command for the terminal: what looks like a secret masked, the token always. */
function showCommand(command: readonly string[], token: string | undefined): string {
  const shown = maskedCommand(command).join(' ')
  return oneLine(token ? shown.replaceAll(token, '********') : shown, { max: 300 })
}

function describe(plan: Plan, shownCommand: string): string {
  const { buildDirectory, dir, environment, workspace } = plan
  const steps = [
    ...(buildDirectory === undefined
      ? []
      : [
          `Write the debug IDs and the release into ${buildDirectory}`,
          `Upload the source maps of ${buildDirectory}`,
        ]),
    'Create the release and associate its commits',
    `Run: ${shownCommand}`,
    `Record the deploy to ${environment}`,
    `Send the production dependencies of ${workspace === undefined ? dir : `${workspace} (${dir})`}`,
  ]
  return [
    `Release: ${plan.release} (${plan.releaseSource})`,
    `Environment: ${environment}`,
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    'Dry run: nothing was sent, the deploy command was not run.\n',
  ].join('\n')
}

async function ship(plan: Plan, shownCommand: string, context: CommandContext): Promise<number> {
  const { release, environment } = plan
  // stdout belongs to the deploy command: `url=$(errilo-cli ship -- <command>)` keeps working.
  const say = (text: string) => context.io.stderr(text)
  const errilo = new ErriloSteps({ ...context, io: { stdout: say, stderr: say } })
  say(`Release ${release} (${plan.releaseSource}), environment ${environment}\n`)

  const { buildDirectory } = plan
  const injected = buildDirectory !== undefined && (await inject(plan, buildDirectory, errilo))
  const sendRelease = async () => {
    if (injected) await uploadSourceMaps(release, buildDirectory, errilo)
    await declareRelease(release, errilo)
  }
  await sendRelease()

  say(`Running: ${shownCommand}\n`)
  const { exitCode, spawnError } = await runChild(plan.command, {
    cwd: context.cwd,
    env: { ...context.env, SENTRY_RELEASE: release, SENTRY_ENVIRONMENT: environment },
  })
  if (exitCode !== 0) {
    // The reason is not shown: it quotes the first word, which may be `TOKEN=...`.
    context.logger.error(
      `the deploy command ${spawnError ? 'could not start: not found, or not a program' : 'failed'} ` +
        `(exit code ${exitCode}): no deploy recorded, no dependency sent`,
    )
    return exitCode
  }

  // The deploy is done: stopping errilo-cli from here on does not make it a failure.
  const stop = () => process.exit(exitCode)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    // It took a while: Errilo may be back.
    if (errilo.takeDown()) await sendRelease()
    await errilo.step('deploy not recorded', releaseCommand, ['deploy', '--', release, environment])
    await errilo.step('dependencies not sent', depsCommand, [
      'upload',
      `--release=${release}`,
      `--dir=${plan.dir}`,
      ...(plan.workspace === undefined ? [] : [`--workspace=${plan.workspace}`]),
    ])
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  return exitCode
}

/** The build is already injected: nothing is written into it. */
async function uploadSourceMaps(release: string, directory: string, errilo: ErriloSteps) {
  await errilo.step('source maps not uploaded', sourcemapCommand, [
    'upload',
    `--release=${release}`,
    `--wait=${PROCESSING_SECONDS}`,
    '--no-rewrite',
    '--',
    directory,
  ])
}

/**
 * Writes the debug IDs and the release into the build. No source map there is a warning; a file
 * that cannot be read or written stops everything: a build cut short must not be deployed.
 */
async function inject(plan: Plan, directory: string, errilo: ErriloSteps): Promise<boolean> {
  try {
    await sourcemapCommand.run(
      ['inject', `--release=${plan.release}`, '--', directory],
      errilo.context,
    )
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!(error instanceof CliError)) {
      throw new CliError(
        `cannot inject '${directory}' (${message}): the deploy command was not run`,
      )
    }
    errilo.context.logger.warn(
      `source maps skipped, and the release is not written into the build: ${message}`,
    )
    return false
  }
}

/** Creates the release, then associates its commits. */
async function declareRelease(release: string, errilo: ErriloSteps): Promise<void> {
  const { context } = errilo
  // `release create` ends with how to finalize the release: not something to do here.
  const silent = { ...context, io: { ...context.io, stdout: () => {} } }
  const create = ['create', '--', release]
  if (!(await errilo.step('release not created', releaseCommand, create, silent))) return
  context.io.stdout(`Created release ${release}\n`)
  await errilo.step('commits not associated', releaseCommand, ['set-commits', '--', release])
}

/**
 * Runs existing commands as steps that never stop a deploy: a failure is a warning. After a
 * request without any answer, the next steps are skipped, so that an Errilo that is down costs one
 * timeout, not one per step.
 */
class ErriloSteps {
  readonly context: CommandContext
  /** The last request got no answer: the next steps are skipped. */
  #unreachable = false
  /** A step failed because of the state of Errilo, not of what was asked. */
  #down = false

  constructor(context: CommandContext) {
    this.context = context
  }

  /** Whether Errilo was down for a step so far; from now on, it is asked again. */
  takeDown(): boolean {
    const down = this.#down
    this.#unreachable = false
    this.#down = false
    return down
  }

  async step(
    failure: string,
    command: Command,
    args: readonly string[],
    context = this.context,
  ): Promise<boolean> {
    if (this.#unreachable) {
      context.logger.warn(`${failure}: Errilo does not answer`)
      return false
    }
    try {
      if ((await command.run(args, context)) === ExitCode.Success) return true
      context.logger.warn(failure)
    } catch (error) {
      this.#unreachable = error instanceof UnreachableError
      if (this.#unreachable || (error instanceof HttpError && error.status >= 500)) {
        this.#down = true
      }
      context.logger.warn(`${failure}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return false
  }
}
