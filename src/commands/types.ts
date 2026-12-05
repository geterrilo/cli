import type { Config } from '../config.ts'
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
}

export interface Command {
  /** Name typed on the command line, e.g. `release`. */
  name: string
  /** One line, shown in the command list of `--help`. */
  summary: string
  /** Full help, shown by `errilo-cli help <command>` and `errilo-cli <command> --help`. */
  help: string
  /** Runs the command and returns its exit code. Throws a `CliError` to fail with a message. */
  run(args: readonly string[], context: CommandContext): Promise<number> | number
}
