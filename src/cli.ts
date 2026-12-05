import { commands as defaultCommands } from './commands/index.ts'
import type { Command } from './commands/types.ts'
import { CliError, UsageError } from './errors.ts'
import { ExitCode } from './exit-codes.ts'
import { formatCommandHelp, formatHelp } from './help.ts'
import type { Io } from './io.ts'
import { DEFAULT_LOG_LEVEL, isLogLevel, LOG_LEVELS, Logger, type LogLevel } from './logger.ts'
import { VERSION } from './version.ts'

interface ParsedLine {
  help: boolean
  version: boolean
  logLevel: LogLevel
  command: string | undefined
  args: string[]
}

/**
 * Splits the command line into global options, the command name and its arguments.
 * Global options are recognized anywhere before `--`, like Sentry CLI's.
 */
export function parseLine(argv: readonly string[]): ParsedLine {
  const parsed: ParsedLine = {
    help: false,
    version: false,
    logLevel: DEFAULT_LOG_LEVEL,
    command: undefined,
    args: [],
  }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] as string
    if (token === '--') {
      parsed.args.push(...argv.slice(index))
      break
    }
    if (token === '-h' || token === '--help') {
      parsed.help = true
    } else if (token === '-V' || token === '--version') {
      parsed.version = true
    } else if (token === '--log-level' || token.startsWith('--log-level=')) {
      const value = token === '--log-level' ? argv[++index] : token.slice('--log-level='.length)
      if (value === undefined || value === '') throw new UsageError('--log-level needs a value')
      if (!isLogLevel(value)) {
        throw new UsageError(`invalid log level '${value}' (expected ${LOG_LEVELS.join(', ')})`)
      }
      parsed.logLevel = value
    } else if (parsed.command === undefined) {
      if (token.startsWith('-')) throw new UsageError(`unknown option '${token}'`)
      parsed.command = token
    } else {
      parsed.args.push(token)
    }
  }
  return parsed
}

/** Runs errilo-cli and returns its exit code. Never throws. */
export async function run(
  argv: readonly string[],
  io: Io,
  commands: readonly Command[] = defaultCommands,
): Promise<number> {
  let logger = new Logger(io)
  try {
    const line = parseLine(argv)
    logger = new Logger(io, line.logLevel)

    if (line.version) {
      io.stdout(`errilo-cli ${VERSION}\n`)
      return ExitCode.Success
    }

    if (line.command === undefined) {
      if (line.help) {
        io.stdout(formatHelp(commands))
        return ExitCode.Success
      }
      io.stderr(formatHelp(commands))
      return ExitCode.Usage
    }

    const command = commands.find((candidate) => candidate.name === line.command)
    if (!command) throw new UsageError(`unknown command '${line.command}'`)

    if (line.help) {
      io.stdout(formatCommandHelp(command))
      return ExitCode.Success
    }

    logger.debug(`running '${command.name}'`)
    return await command.run(line.args, { io, logger, commands })
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(`error: ${error.message}\n`)
      if (error instanceof UsageError) {
        io.stderr("Run 'errilo-cli --help' for usage.\n")
      }
      return error.exitCode
    }
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    if (error instanceof Error && error.stack) logger.debug(error.stack)
    return ExitCode.Error
  }
}
