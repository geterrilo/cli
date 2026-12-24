import { homedir } from 'node:os'
import { unexpectedWord } from './args.ts'
import { commands as defaultCommands } from './commands/index.ts'
import type { Command } from './commands/types.ts'
import { explainUnknownCommand } from './compat.ts'
import { type Config, type Env, forcesEnvToken, resolveConfig } from './config.ts'
import { type LoginToken, readStoredLogins, tokenOf } from './credentials.ts'
import { CliError, UsageError } from './errors.ts'
import { ExitCode } from './exit-codes.ts'
import { formatCommandHelp, formatHelp } from './help.ts'
import type { Io } from './io.ts'
import { DEFAULT_LOG_LEVEL, isLogLevel, LOG_LEVELS, Logger, type LogLevel } from './logger.ts'
import { VERSION } from './version.ts'

export interface ParsedLine {
  help: boolean
  version: boolean
  /** `--log-level`, or `debug` for `--verbose`. Undefined when not given. */
  logLevel: LogLevel | undefined
  org: string | undefined
  project: string | undefined
  /** Every `--project` given, in order: `release create` associates them all. */
  projects: string[]
  command: string | undefined
  args: string[]
}

/** Global options that take a value, as in Sentry CLI v4. */
const VALUE_OPTIONS = ['--log-level', '--org', '--project'] as const

/**
 * Splits the command line into global options, the command name and its arguments.
 * Global options are recognized anywhere before `--`, before or after the command,
 * like Sentry CLI v4's.
 */
export function parseLine(argv: readonly string[]): ParsedLine {
  const parsed: ParsedLine = {
    help: false,
    version: false,
    logLevel: undefined,
    org: undefined,
    project: undefined,
    projects: [],
    command: undefined,
    args: [],
  }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] as string
    if (token === '--') {
      parsed.args.push(...argv.slice(index))
      break
    }
    const option = VALUE_OPTIONS.find((name) => token === name || token.startsWith(`${name}=`))
    if (option) {
      const value = token === option ? argv[++index] : token.slice(option.length + 1)
      if (value === undefined || value === '') throw new UsageError(`${option} needs a value`)
      if (option === '--log-level') parsed.logLevel = parseLogLevel(value, option)
      else if (option === '--org') parsed.org = value
      else {
        parsed.project = value
        parsed.projects.push(value)
      }
    } else if (token === '-h' || token === '--help') {
      parsed.help = true
    } else if (token === '-V' || token === '--version') {
      parsed.version = true
    } else if (token === '-v' || token === '--verbose') {
      parsed.logLevel = 'debug'
    } else if (parsed.command === undefined) {
      if (token.startsWith('-')) throw new UsageError(`unknown option '${unexpectedWord(token)}'`)
      parsed.command = token
    } else {
      parsed.args.push(token)
    }
  }
  return parsed
}

function parseLogLevel(value: string, source: string): LogLevel {
  if (!isLogLevel(value)) {
    throw new UsageError(
      `invalid log level '${value}' (${source}), expected ${LOG_LEVELS.join(', ')}`,
    )
  }
  return value
}

/** `--log-level`, then `ERRILO_LOG_LEVEL`, then `SENTRY_LOG_LEVEL`. */
function resolveLogLevel(line: ParsedLine, env: Env): LogLevel {
  if (line.logLevel) return line.logLevel
  for (const name of ['ERRILO_LOG_LEVEL', 'SENTRY_LOG_LEVEL']) {
    const value = env[name]
    if (value) return parseLogLevel(value, name)
  }
  return DEFAULT_LOG_LEVEL
}

export interface RunOptions {
  commands?: readonly Command[]
  env?: Env
  cwd?: string
  homeDir?: string
  sleep?: (ms: number) => Promise<void>
  /** Reads one line typed or piped by the user (`login --token`). Replaced in tests. */
  readLine?: () => Promise<string>
}

/** One line of stdin: typed in a terminal, or the first line of a pipe. */
async function readStdinLine(): Promise<string> {
  for await (const line of console) return line
  return ''
}

/** Runs errilo-cli and returns its exit code. Never throws. */
export async function run(
  argv: readonly string[],
  io: Io,
  options: RunOptions = {},
): Promise<number> {
  const commands = options.commands ?? defaultCommands
  const env = options.env ?? process.env
  let logger = new Logger(io)
  try {
    const line = parseLine(argv)
    logger = new Logger(io, resolveLogLevel(line, env))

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

    const command = commands.find(
      (candidate) =>
        candidate.name === line.command || candidate.aliases?.includes(line.command as string),
    )
    if (!command) {
      const names = commands.flatMap((candidate) => [candidate.name, ...(candidate.aliases ?? [])])
      throw new UsageError(explainUnknownCommand([line.command, ...line.args], names))
    }

    if (line.help && !command.handlesHelp) {
      io.stdout(formatCommandHelp(command))
      return ExitCode.Success
    }

    const cwd = options.cwd ?? process.cwd()
    const homeDir = options.homeDir ?? homedir()
    const flags = { org: line.org, project: line.project }
    // The login of `errilo-cli auth login` for the Errilo of the configuration, read before the
    // command (the keychain is asynchronous, the configuration is not). An error (a credentials
    // file readable by others) stops the commands that read the configuration.
    let login: LoginToken | undefined
    let loginUrl: string | undefined
    let loginError: unknown
    if (!command.noToken) {
      try {
        const stored = readStoredLogins(env, homeDir)
        loginUrl = stored.active
        const resolved = resolveConfig({ flags, env, cwd, homeDir, loginUrl })
        const origin = new URL(resolved.url.value).origin
        const entry = stored.logins[origin]
        if (entry && !(resolved.authToken && forcesEnvToken(env))) {
          login = await tokenOf(origin, entry, env, homeDir)
        }
      } catch (error) {
        loginError = error
      }
    }
    let config: Config | undefined
    const context = {
      io,
      logger,
      commands,
      env,
      cwd,
      projectFlags: line.projects,
      sleep: options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))),
      homeDir,
      readLine: options.readLine ?? readStdinLine,
      config: () => {
        if (loginError && !command.ownsCredentials) throw loginError
        config ??= resolveConfig({ flags, env, cwd, homeDir, loginUrl, login })
        return config
      },
    }

    logger.debug(`running '${command.name}'`)
    const args = line.help ? [...line.args, '--help'] : line.args
    return await command.run(args, context)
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
