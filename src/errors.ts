import { ExitCode } from './exit-codes.ts'

/** An error shown to the user as a single message, without a stack trace. */
export class CliError extends Error {
  readonly exitCode: ExitCode

  constructor(message: string, exitCode: ExitCode = ExitCode.Error) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

/** The command line is invalid. Exits with code 2. */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, ExitCode.Usage)
    this.name = 'UsageError'
  }
}
