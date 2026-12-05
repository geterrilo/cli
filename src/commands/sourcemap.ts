import { readFileSync, writeFileSync } from 'node:fs'
import { parseCommandArgs, splitList } from '../args.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { DEFAULT_EXTENSIONS, scanDirectory } from '../sourcemap/files.ts'
import { injectDebugId } from '../sourcemap/inject.ts'
import type { Command, CommandContext } from './types.ts'

const INJECT_HELP = `Usage: errilo-cli sourcemap inject <directory> [options]

Inject debug IDs into the JavaScript files of a directory and their source maps, so that
Errilo finds the source map of a minified stack frame. Local only: no request, no token.

Each file gets a one-line snippet that registers its debug ID at runtime and a
'//# debugId=' comment; its source map gets 'debug_id' and 'debugId'. The debug ID is
deterministic: the same files always get the same ID. Files already injected are left
unchanged. Symbolic links are never followed.

Options:
  --ext <ext>...           File extensions to process, repeatable or comma-separated
                           (default: ${DEFAULT_EXTENSIONS.join(',')})
  --ignore <pattern>...    gitignore-style patterns to exclude, repeatable or comma-separated
  --ignore-file <file>...  File with gitignore-style patterns to exclude (repeatable)
  --dry-run                Show what would be modified without writing
  --allow-empty            Succeed when no JavaScript file with a source map is found

Run it on the build output, before deploying: serve the injected files.`

export const sourcemapCommand: Command = {
  name: 'sourcemap',
  summary: 'Inject debug IDs into JavaScript files and source maps',
  help: `Usage: errilo-cli sourcemap <subcommand> [options]

Subcommands:
  inject <directory>  Inject debug IDs into JavaScript files and source maps

Run 'errilo-cli sourcemap <subcommand> --help' for the options of a subcommand.`,
  // Sentry CLI v4 accepts `sourcemaps` too (migration guide): a v4 CI may use either.
  aliases: ['sourcemaps'],
  handlesHelp: true,
  run(args, context) {
    const [subcommand, ...rest] = args
    if (subcommand === 'inject') {
      if (rest.includes('--help')) {
        context.io.stdout(`${INJECT_HELP}\n`)
        return ExitCode.Success
      }
      return inject(rest, context)
    }
    if (subcommand === '--help') {
      context.io.stdout(`${sourcemapCommand.help}\n`)
      return ExitCode.Success
    }
    if (subcommand === undefined) throw new UsageError('sourcemap needs a subcommand: inject')
    throw new UsageError(`unknown subcommand 'sourcemap ${subcommand}'`)
  },
}

function inject(args: readonly string[], { io, logger }: CommandContext): number {
  const { values, positionals } = parseCommandArgs('sourcemap inject', args, {
    ext: { type: 'string', multiple: true },
    ignore: { type: 'string', multiple: true },
    'ignore-file': { type: 'string', multiple: true },
    'dry-run': { type: 'boolean' },
    'allow-empty': { type: 'boolean' },
  })
  if (positionals.length !== 1) {
    throw new UsageError('sourcemap inject takes exactly one directory')
  }
  const directory = positionals[0] as string
  const extensions = splitList(values.ext)
  const dryRun = values['dry-run'] === true
  const allowEmpty = values['allow-empty'] === true

  let scan: ReturnType<typeof scanDirectory>
  try {
    scan = scanDirectory(directory, {
      extensions: extensions.length > 0 ? extensions : DEFAULT_EXTENSIONS,
      ignore: splitList(values.ignore),
      ignoreFiles: values['ignore-file'] ?? [],
    })
  } catch (error) {
    if (allowEmpty && error instanceof CliError && error.message.endsWith('does not exist')) {
      io.stdout(`Skipped: ${error.message}\n`)
      return ExitCode.Success
    }
    throw error
  }

  for (const warning of scan.warnings) logger.warn(warning)

  if (scan.pairs.length === 0) {
    if (allowEmpty) {
      io.stdout('Injected: 0, unchanged: 0\n')
      return ExitCode.Success
    }
    if (scan.unpaired.length > 0) {
      throw new CliError(
        `found ${scan.unpaired.length} JavaScript file(s) in '${directory}' but no source map: ` +
          "make your bundler emit them (Vite: build.sourcemap 'hidden', webpack: devtool " +
          "'hidden-source-map'), or pass --allow-empty",
      )
    }
    throw new CliError(
      `no JavaScript file with a source map in '${directory}': check that it is your build ` +
        'output, or pass --allow-empty',
    )
  }

  let injected = 0
  let unchanged = 0
  for (const { code, map } of scan.pairs) {
    const result = injectDebugId(readFileSync(code.path, 'utf8'), readFileSync(map.path, 'utf8'))
    if (result.status === 'skipped') {
      logger.warn(`${code.relativePath}: skipped, ${result.reason}`)
      continue
    }
    if (result.status === 'unchanged') {
      unchanged++
      logger.debug(`${code.relativePath}: already injected (${result.debugId})`)
      continue
    }
    injected++
    if (!dryRun) {
      writeFileSync(map.path, result.map)
      writeFileSync(code.path, result.code)
    }
    io.stdout(`${dryRun ? 'would inject' : 'injected'} ${code.relativePath} → ${result.debugId}\n`)
  }
  for (const file of scan.unpaired) logger.debug(`${file.relativePath}: no source map, ignored`)

  io.stdout(`${dryRun ? 'Would inject' : 'Injected'}: ${injected}, unchanged: ${unchanged}\n`)
  return ExitCode.Success
}
