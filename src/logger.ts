import type { Io } from './io.ts'

/** Same levels as Sentry CLI's `--log-level`. */
export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error'] as const

export type LogLevel = (typeof LOG_LEVELS)[number]

export const DEFAULT_LOG_LEVEL: LogLevel = 'warn'

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value)
}

/** Diagnostic messages, written to stderr so that stdout stays parsable. */
export class Logger {
  readonly level: LogLevel
  readonly #io: Io
  readonly #threshold: number

  constructor(io: Io, level: LogLevel = DEFAULT_LOG_LEVEL) {
    this.#io = io
    this.level = level
    this.#threshold = LOG_LEVELS.indexOf(level)
  }

  trace(message: string): void {
    this.#log('trace', message)
  }

  debug(message: string): void {
    this.#log('debug', message)
  }

  info(message: string): void {
    this.#log('info', message)
  }

  warn(message: string): void {
    this.#log('warn', message)
  }

  error(message: string): void {
    this.#log('error', message)
  }

  #log(level: LogLevel, message: string): void {
    if (LOG_LEVELS.indexOf(level) < this.#threshold) return
    this.#io.stderr(`${level.toUpperCase()} ${message}\n`)
  }
}
