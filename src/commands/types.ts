import type { Config, Env } from '../config.ts'
import type { Io } from '../io.ts'
import type { Logger } from '../logger.ts'

/** What a command receives besides its own arguments. */
export interface CommandContext {
  io: Io
  logger: Logger
  /** Every command of the running CLI, for `help`. */
  commands: readonly Command[]
  /**
   * Resolved configuration. Read on first call only, so that commands that need none
   * (`help`) never fail on an invalid configuration. Throws a `CliError` if it is invalid.
   */
  config(): Config
  /** Every `--project` of the command line, in order (the configuration keeps the last one). */
  projectFlags: readonly string[]
  /** Working directory: where `.sentryclirc` and the git history are read. */
  cwd: string
  /** Home directory: `~/.sentryclirc` and the credentials of `errilo-cli login`. */
  homeDir: string
  /** One line typed or piped by the user. */
  readLine(): Promise<string>
  /** Environment variables (`CI`...). */
  env: Env
  /** Waits, between two checks of the server. Replaced in tests. */
  sleep(ms: number): Promise<void>
}

export interface Command {
  /** Name typed on the command line, e.g. `release`. */
  name: string
  /** One line, shown in the command list of `--help`. */
  summary: string
  /** Full help, shown by `errilo-cli help <command>` and `errilo-cli <command> --help`. */
  help: string
  /**
   * Other names that Sentry CLI's latest version itself accepts (v4: `sourcemaps` for
   * `sourcemap`). Never an alias of an older version's syntax.
   */
  aliases?: readonly string[]
  /**
   * The command shows its own help: `--help` is passed to it with the other arguments, so that
   * a subcommand (`sourcemap inject --help`) can show its own.
   */
  handlesHelp?: boolean
  /**
   * `auth`: reads and writes the credentials of `auth login` itself, so a credentials file that
   * cannot be used (readable by others, broken) never stops it: it writes it again.
   */
  ownsCredentials?: boolean
  /** Needs no token (`dev`): the login is not read before it runs (no keychain access). */
  noToken?: boolean
  /** Runs the command and returns its exit code. Throws a `CliError` to fail with a message. */
  run(args: readonly string[], context: CommandContext): Promise<number> | number
}
