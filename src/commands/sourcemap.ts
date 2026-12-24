import { readFileSync } from 'node:fs'
import { parseCommandArgs, splitList } from '../args.ts'
import { explainUnknownSubcommand } from '../compat.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import type { Logger } from '../logger.ts'
import { buildBundle, DEFAULT_URL_PREFIX } from '../sourcemap/bundle.ts'
import {
  DEFAULT_EXTENSIONS,
  type FilePair,
  type Scan,
  type SourceFile,
  scanDirectory,
  writeScannedFile,
} from '../sourcemap/files.ts'
import { injectDebugId } from '../sourcemap/inject.ts'
import { injectReleaseMeta, parseReleaseOption, setsOwnRelease } from '../sourcemap/release.ts'
import { uploadBundle } from '../sourcemap/upload.ts'
import type { Command, CommandContext } from './types.ts'

/** Same default as Sentry CLI v4: wait up to five minutes in CI. */
const DEFAULT_WAIT_SECONDS = 300

const SCAN_OPTIONS_HELP = `  --ext <ext>...           File extensions to process, repeatable or comma-separated
                           (default: ${DEFAULT_EXTENSIONS.join(',')})
  --ignore <pattern>...    gitignore-style patterns to exclude, repeatable or comma-separated
  --ignore-file <file>...  File with gitignore-style patterns to exclude (repeatable)
  --allow-empty            Succeed when no JavaScript file with a source map is found`

const INJECT_HELP = `Usage: errilo-cli sourcemap inject <directory> [options]

Inject debug IDs into the JavaScript files of a directory and their source maps, so that
Errilo finds the source map of a minified stack frame. Local only: no request, no token.

Each file gets a one-line snippet that registers its debug ID at runtime and a
'//# debugId=' comment; its source map gets 'debug_id' and 'debugId'. The debug ID is
deterministic: the same files always get the same ID. Files already injected are left
unchanged. Symbolic links are never followed.

With --release, the build also tells the Sentry SDK its release: no SENTRY_RELEASE to set where
the application runs. The snippet of each file gives the name, and each HTML page of the
directory gets a <meta name="sentry-release">, which wins over a chunk kept in the browser cache.
Sentry.init({ release }) and SENTRY_RELEASE still come first. Files already injected get it too;
another release replaces the name. errilo-cli only: Sentry CLI has no such option.

Options:
  --release <version>      Release written into the build
${SCAN_OPTIONS_HELP}
  --dry-run                Show what would be modified without writing

Run it on the build output, before deploying: serve the injected files.`

const UPLOAD_HELP = `Usage: errilo-cli sourcemap upload <directory> [options]

Upload the JavaScript files of a directory and their source maps to Errilo, as an artifact
bundle. Errilo then symbolicates the minified stack frames of the project by debug ID.
<directory> may also be a glob, such as 'dist/**'.

Files are injected first (see 'sourcemap inject'), unless --no-rewrite: serve the injected
files. Needs an auth token with the project:releases scope, an organization and a project.

Options:
  --release <release>        Release to associate with the upload (optional)
  --dist <dist>              Distribution, to tell builds of a release apart
  --url-prefix <prefix>      URL prefix of the files (default: ${DEFAULT_URL_PREFIX})
  --strip-prefix <prefix>... Strip a prefix from the file paths and from the map sources
                             (repeatable, first match wins)
  --strip-common-prefix      Strip the longest directory prefix common to all files
  --no-rewrite               Upload the files as they are, without injecting debug IDs
${SCAN_OPTIONS_HELP}
  --wait[=<seconds>]         Wait for Errilo to process the upload, up to <seconds>
                             (default: ${DEFAULT_WAIT_SECONDS}, 0 = no limit). On by default in CI
  --no-wait                  Exit once Errilo accepts the upload, even in CI`

export const sourcemapCommand: Command = {
  name: 'sourcemap',
  summary: 'Inject debug IDs and upload source maps',
  help: `Usage: errilo-cli sourcemap <subcommand> [options]

Subcommands:
  inject <directory>  Inject debug IDs into JavaScript files and source maps
  upload <directory>  Upload JavaScript files and source maps to Errilo

Run 'errilo-cli sourcemap <subcommand> --help' for the options of a subcommand.`,
  // Sentry CLI v4 accepts `sourcemaps` too (migration guide): a v4 CI may use either.
  aliases: ['sourcemaps'],
  handlesHelp: true,
  run(args, context) {
    const [subcommand, ...rest] = args
    const help = rest.includes('--help')
    if (subcommand === 'inject') {
      if (!help) return inject(rest, context)
      context.io.stdout(`${INJECT_HELP}\n`)
      return ExitCode.Success
    }
    if (subcommand === 'upload') {
      if (!help) return upload(rest, context)
      context.io.stdout(`${UPLOAD_HELP}\n`)
      return ExitCode.Success
    }
    if (subcommand === '--help') {
      context.io.stdout(`${sourcemapCommand.help}\n`)
      return ExitCode.Success
    }
    if (subcommand === undefined) {
      throw new UsageError('sourcemap needs a subcommand: inject or upload')
    }
    throw new UsageError(
      explainUnknownSubcommand('sourcemap', subcommand, rest, ['inject', 'upload']),
    )
  },
}

const SCAN_OPTIONS = {
  ext: { type: 'string', multiple: true },
  ignore: { type: 'string', multiple: true },
  'ignore-file': { type: 'string', multiple: true },
  'allow-empty': { type: 'boolean' },
} as const

interface ScanValues {
  ext?: string[] | undefined
  ignore?: string[] | undefined
  'ignore-file'?: string[] | undefined
  'allow-empty'?: boolean | undefined
}

/** Scans the directory; `undefined` when there is nothing to do and `--allow-empty` is set. */
function scanPairs(
  target: string,
  values: ScanValues,
  { io, logger }: CommandContext,
  emptyMessage: string,
): Scan | undefined {
  const allowEmpty = values['allow-empty'] === true
  const { directory, glob } = splitGlob(target)
  const extensions = splitList(values.ext)
  let scan: Scan
  try {
    scan = scanDirectory(directory, {
      extensions: extensions.length > 0 ? extensions : DEFAULT_EXTENSIONS,
      ignore: splitList(values.ignore),
      ignoreFiles: values['ignore-file'] ?? [],
    })
  } catch (error) {
    if (allowEmpty && error instanceof CliError && error.message.endsWith('does not exist')) {
      io.stdout(`Skipped: ${error.message}\n`)
      return undefined
    }
    throw error
  }
  if (glob) {
    scan.pairs = scan.pairs.filter(({ code }) => glob.match(code.relativePath))
    scan.unpaired = scan.unpaired.filter((file) => glob.match(file.relativePath))
    scan.html = scan.html.filter((file) => glob.match(file.relativePath))
  }
  for (const warning of scan.warnings) logger.warn(warning)

  if (scan.pairs.length > 0) return scan
  if (allowEmpty) {
    io.stdout(emptyMessage)
    return undefined
  }
  if (scan.unpaired.length > 0) {
    throw new CliError(
      `found ${scan.unpaired.length} JavaScript file(s) in '${target}' but no source map: ` +
        "make your bundler emit them (Vite: build.sourcemap 'hidden', webpack: devtool " +
        "'hidden-source-map'), or pass --allow-empty",
    )
  }
  throw new CliError(
    `no JavaScript file with a source map in '${target}': check that it is your build ` +
      'output, or pass --allow-empty',
  )
}

/** `dist/**` → directory `dist`, files matching `**`. A plain directory has no glob. */
function splitGlob(target: string): { directory: string; glob?: InstanceType<typeof Bun.Glob> } {
  const segments = target.split(/[\\/]/)
  const index = segments.findIndex((segment) => /[*?[\]{}]/.test(segment))
  if (index === -1) return { directory: target }
  const directory = segments.slice(0, index).join('/') || '.'
  return { directory, glob: new Bun.Glob(segments.slice(index).join('/')) }
}

interface InjectCounts {
  injected: number
  unchanged: number
}

interface InjectOptions {
  dryRun: boolean
  /** Also written into each file; without it, a release already there is left as it is. */
  release?: string | undefined
}

/** Injects every pair, writing the files unless `dryRun`. Calls `report` for each injected file. */
function injectPairs(
  pairs: readonly FilePair[],
  logger: Logger,
  { dryRun, release }: InjectOptions,
  report: (pair: FilePair, debugId: string) => void,
): InjectCounts {
  const counts = { injected: 0, unchanged: 0 }
  for (const pair of pairs) {
    const { code, map } = pair
    const source = readFileSync(code.path, 'utf8')
    const result = injectDebugId(source, readFileSync(map.path, 'utf8'), release)
    if (result.status === 'skipped') {
      logger.warn(`${code.relativePath}: skipped, ${result.reason}`)
      continue
    }
    if (release !== undefined && setsOwnRelease(source)) {
      logger.warn(
        `${code.relativePath}: the build already sets a release (a Sentry bundler plugin?), which ` +
          'wins over --release: build with SENTRY_RELEASE set to the same name, or turn off ' +
          'release.inject in the plugin',
      )
    }
    if (result.status === 'unchanged') {
      counts.unchanged++
      logger.debug(`${code.relativePath}: already injected (${result.debugId})`)
      continue
    }
    counts.injected++
    if (!dryRun) {
      writeScannedFile(map.path, result.map)
      writeScannedFile(code.path, result.code)
    }
    report(pair, result.debugId)
  }
  return counts
}

/** Writes the release into the HTML pages, unless `dryRun`; returns how many pages carry it. */
function injectPages(
  pages: readonly SourceFile[],
  { io, logger }: CommandContext,
  { dryRun, release }: InjectOptions & { release: string },
): number {
  let count = 0
  for (const page of pages) {
    // One character per byte: the page keeps its encoding.
    const html = readFileSync(page.path, 'latin1')
    const result = injectReleaseMeta(html, release)
    if (result === undefined) {
      logger.debug(`${page.relativePath}: not a whole HTML page, left as it is`)
      continue
    }
    count++
    if (result === html) continue
    if (!dryRun) writeScannedFile(page.path, result, 'latin1')
    io.stdout(`${dryRun ? 'would inject' : 'injected'} ${page.relativePath} → release\n`)
  }
  return count
}

function inject(args: readonly string[], context: CommandContext): number {
  const { io, logger } = context
  const { values, positionals } = parseCommandArgs('sourcemap inject', args, {
    ...SCAN_OPTIONS,
    'dry-run': { type: 'boolean' },
    release: { type: 'string' },
  })
  if (positionals.length !== 1) {
    throw new UsageError('sourcemap inject takes exactly one directory')
  }
  const release = values.release === undefined ? undefined : parseReleaseOption(values.release)
  const scan = scanPairs(positionals[0] as string, values, context, 'Injected: 0, unchanged: 0\n')
  if (!scan) return ExitCode.Success

  const dryRun = values['dry-run'] === true
  const counts = injectPairs(scan.pairs, logger, { dryRun, release }, ({ code }, debugId) => {
    io.stdout(`${dryRun ? 'would inject' : 'injected'} ${code.relativePath} → ${debugId}\n`)
  })
  for (const file of scan.unpaired) logger.debug(`${file.relativePath}: no source map, ignored`)
  const pages = release === undefined ? 0 : injectPages(scan.html, context, { dryRun, release })

  io.stdout(
    `${dryRun ? 'Would inject' : 'Injected'}: ${counts.injected}, unchanged: ${counts.unchanged}\n`,
  )
  if (release !== undefined) {
    const files = counts.injected + counts.unchanged
    io.stdout(`Release ${release}: ${files} JavaScript file(s), ${pages} HTML page(s)\n`)
  }
  return ExitCode.Success
}

async function upload(args: readonly string[], context: CommandContext): Promise<number> {
  const { io, logger, env } = context
  const { args: rest, wait } = extractWait(args)
  const { values, positionals } = parseCommandArgs('sourcemap upload', rest, {
    ...SCAN_OPTIONS,
    release: { type: 'string' },
    dist: { type: 'string' },
    'url-prefix': { type: 'string' },
    'strip-prefix': { type: 'string', multiple: true },
    'strip-common-prefix': { type: 'boolean' },
    'no-rewrite': { type: 'boolean' },
    'no-wait': { type: 'boolean' },
  })
  if (positionals.length !== 1) {
    throw new UsageError('sourcemap upload takes exactly one directory or glob')
  }
  if (values['no-wait'] && wait !== undefined) {
    throw new UsageError('--wait and --no-wait cannot be used together')
  }

  const config = context.config()
  const missing: string[] = []
  if (!config.authToken) missing.push('auth token (SENTRY_AUTH_TOKEN)')
  if (!config.org) missing.push('organization (SENTRY_ORG or --org)')
  if (!config.project) missing.push('project (SENTRY_PROJECT or --project)')
  if (missing.length > 0) throw new CliError(`missing ${missing.join(', ')}`)
  const org = config.org?.value as string
  const project = config.project?.value as string
  const client = new ErriloClient(config, logger)

  const scan = scanPairs(positionals[0] as string, values, context, 'Uploaded: 0 files\n')
  if (!scan) return ExitCode.Success

  if (values['no-rewrite'] !== true) {
    const counts = injectPairs(scan.pairs, logger, { dryRun: false }, ({ code }, debugId) =>
      logger.debug(`injected ${code.relativePath} → ${debugId}`),
    )
    logger.debug(`injected: ${counts.injected}, already injected: ${counts.unchanged}`)
  }

  const bundle = buildBundle(scan.pairs, {
    org,
    project,
    release: values.release,
    dist: values.dist,
    urlPrefix: values['url-prefix'] ?? DEFAULT_URL_PREFIX,
    stripPrefixes: values['strip-prefix'] ?? [],
    stripCommonPrefix: values['strip-common-prefix'] === true,
  })
  const withoutDebugId = Object.values(bundle.files).filter(
    (file) => file.type === 'minified_source' && !file.headers['debug-id'],
  ).length
  if (withoutDebugId > 0) {
    logger.warn(
      `${withoutDebugId} JavaScript file(s) have no debug ID: Errilo cannot use them to ` +
        'symbolicate. Run sourcemap inject first, or drop --no-rewrite',
    )
  }

  const waitSeconds = values['no-wait']
    ? undefined
    : (wait ?? (isCi(env) ? DEFAULT_WAIT_SECONDS : undefined))
  const result = await uploadBundle(client, logger, bundle.zip, {
    org,
    project,
    release: values.release,
    dist: values.dist,
    waitSeconds,
    sleep: context.sleep,
  })

  const details = [
    values.release ? `release ${values.release}` : '',
    values.dist ? `dist ${values.dist}` : '',
  ].filter(Boolean)
  io.stdout(
    `Uploaded ${bundle.fileCount} files to ${org}/${project}` +
      `${details.length > 0 ? ` (${details.join(', ')})` : ''}\n`,
  )
  io.stdout(
    result.state === 'ok'
      ? 'Processed by Errilo: source maps are ready.\n'
      : 'Accepted by Errilo: processing continues on the server.\n',
  )
  return ExitCode.Success
}

/**
 * `--wait` takes an optional value, which `parseArgs` cannot express: `--wait` alone means the
 * default delay, `--wait=<seconds>` a given one. As in Sentry CLI v4, `--wait 600` is not read
 * as a value.
 */
function extractWait(args: readonly string[]): { args: string[]; wait?: number } {
  let wait: number | undefined
  const rest: string[] = []
  for (const arg of args) {
    if (arg === '--wait') wait = DEFAULT_WAIT_SECONDS
    else if (arg.startsWith('--wait=')) {
      const value = arg.slice('--wait='.length)
      if (!/^\d+$/.test(value)) throw new UsageError(`invalid --wait '${value}': expected seconds`)
      wait = Number(value)
    } else rest.push(arg)
  }
  return wait === undefined ? { args: rest } : { args: rest, wait }
}

function isCi(env: CommandContext['env']): boolean {
  return [env.CI, env.GITHUB_ACTIONS].some(
    (value) =>
      value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false',
  )
}
