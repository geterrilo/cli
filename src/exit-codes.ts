/** Process exit codes. Documented in the README: keep both in sync. */
export const ExitCode = {
  /** The command succeeded. */
  Success: 0,
  /** The command failed (network, server, invalid input data...). */
  Error: 1,
  /** The command line is invalid: unknown command or option, missing argument. */
  Usage: 2,
} as const

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode]
