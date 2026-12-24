import { basename } from 'node:path'
import { unexpectedWord } from '../args.ts'
import { runChild } from '../child.ts'
import { CliError, UsageError } from '../errors.ts'
import { type Dsn, parseDsn } from '../ingest/dsn.ts'
import { sendEvent } from '../ingest/send.ts'
import { parseStack } from '../ingest/stack.ts'
import { TraceScanner } from '../ingest/text-traces.ts'
import { VERSION } from '../version.ts'
import type { Command, CommandContext } from './types.ts'

const DEFAULT_LINES = 50
const MAX_LINES = 1000
/** The tail of stderr is also capped in bytes: an event over 1 MiB is refused by Errilo. */
const MAX_TAIL_BYTES = 64 * 1024
/** A down Errilo never holds the command's exit for longer than this. */
const SEND_TIMEOUT_MS = 5000

const HELP = `Usage: errilo-cli run [options] -- <command> [args]...

Run a command (a script, a job, a migration) and report it to Errilo when it fails, without an
SDK. stdin and stdout go straight to the command; stderr is shown as it comes and its last lines
are kept. errilo-cli exits with the command's exit code, always. The command runs without a shell:
write 'env NAME=value <command>', not 'NAME=value <command>'.

When the command fails (exit code other than 0), one event is sent with the command, its exit
code, its duration and the end of stderr (a Node.js stack trace, a Python traceback or a PHP
stack trace there becomes the exception).
Nothing is sent when it succeeds. The environment of the command is never sent, and the value of
what looks like a secret is masked in the command line (best effort): values of --token,
--password... options, NAME=value words, credentials in URLs, Authorization headers.

Options:
  --dsn <dsn>             The DSN of the project (default: ERRILO_DSN, then SENTRY_DSN)
  --release <release>     Release of the event
  --environment <env>     Environment of the event
  --lines <n>             Lines of stderr kept for the event (default: ${DEFAULT_LINES}, max ${MAX_LINES})
  -n, --dry-run           Print the event on stderr instead of sending it

Without a DSN the command still runs, with a warning. If Errilo cannot be reached within
${SEND_TIMEOUT_MS / 1000} seconds, the event is dropped with a warning: the exit code does not change.`

interface RunOptions {
  dsn?: string
  release?: string
  environment?: string
  lines: number
  dryRun: boolean
  command: string[]
}

const VALUE_OPTIONS = ['--dsn', '--release', '--environment', '--lines'] as const

/** errilo-cli's own options come first; the command starts at `--` or at the first word. */
export function parseRunArgs(args: readonly string[]): RunOptions {
  const options: RunOptions = { lines: DEFAULT_LINES, dryRun: false, command: [] }
  for (let index = 0; index < args.length; index++) {
    const token = args[index] as string
    if (token === '--') {
      options.command = args.slice(index + 1)
      break
    }
    if (token === '-n' || token === '--dry-run') {
      options.dryRun = true
      continue
    }
    const option = VALUE_OPTIONS.find((name) => token === name || token.startsWith(`${name}=`))
    if (option) {
      const value = token === option ? args[++index] : token.slice(option.length + 1)
      if (value === undefined || value === '') throw new UsageError(`run: ${option} needs a value`)
      if (option === '--lines') {
        if (!/^\d+$/.test(value) || Number(value) > MAX_LINES) {
          throw new UsageError(`run: invalid --lines '${value}': expected 0 to ${MAX_LINES}`)
        }
        options.lines = Number(value)
      } else options[option.slice(2) as 'dsn' | 'release' | 'environment'] = value
      continue
    }
    if (token.startsWith('-')) {
      throw new UsageError(
        `run: unknown option '${unexpectedWord(token)}' (put the command after --)`,
      )
    }
    options.command = args.slice(index)
    break
  }
  if (options.command.length === 0)
    throw new UsageError('run needs a command: errilo-cli run -- <command>')
  return options
}

/**
 * The name of an option or of a variable that says it holds a secret (`--password`, `API_KEY`,
 * `AWS_ACCESS_KEY_ID`, `STRIPE_KEY`): its value never leaves the machine. `key` alone says too little.
 */
const SECRET_NAME =
  /token|secret|password|passwd|pass|pwd|auth|credential|bearer|cookie|(?:api|access|private)[-_.]?key|[a-z0-9][-_.]key$/i

const MASK = '********'

/** Options whose value is `user:password` (curl, wget): the password part is masked. */
const USER_PASSWORD_OPTIONS = new Set(['-u', '--user', '--proxy-user'])

/** A header given as a value: `Authorization: Bearer x`, `Cookie: y`, `X-Api-Key: z`. */
const SECRET_HEADER =
  /^((?:proxy-)?authorization|cookie|x-[\w-]*(?:key|token|secret|auth)[\w-]*)(\s*:\s*).+$/i

/** Masks what a single word may hold on its own: URL credentials, a secret header, NAME=value. */
function maskWord(word: string): string {
  let result = word.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi, `$1${MASK}@`)
  const header = SECRET_HEADER.exec(result)
  if (header) return `${header[1]}${header[2]}${MASK}`
  const assignment = /^(-{0,2}[\w.-]+)=/.exec(result)
  if (assignment && SECRET_NAME.test(assignment[1] as string)) {
    result = `${assignment[1]}=${MASK}`
  }
  return result
}

/**
 * The command line to send, with what looks like a secret masked: the value of an option whose
 * name says so (`--password x`, `--api-key=y`), `NAME=value` words (`DB_PASSWORD=x`), credentials
 * in URLs (`postgres://user:****@host`), secret headers (`Authorization: ****`) and the password of
 * `-u user:password`. Best effort: a secret written any other way is sent as typed.
 */
export function maskedCommand(command: readonly string[]): string[] {
  return command.map((word, index) => {
    // The word before decides as it was typed, even when it is masked itself: an option taken for
    // the value of another one still hides its own value (`--sort-key --password x`).
    const before = command[index - 1] ?? ''
    if (/^--?[\w-]+$/.test(before) && SECRET_NAME.test(before)) return MASK
    const own = maskWord(word)
    if (USER_PASSWORD_OPTIONS.has(before) && own.includes(':')) {
      return `${own.slice(0, own.indexOf(':'))}:${MASK}`
    }
    return own
  })
}

/** Keeps the last lines (and at most MAX_TAIL_BYTES) of a stream. */
class Tail {
  #text = ''
  readonly #lines: number
  constructor(lines: number) {
    this.#lines = lines
  }
  push(chunk: string) {
    if (this.#lines === 0) return
    this.#text = (this.#text + chunk).slice(-MAX_TAIL_BYTES)
  }
  value(): string {
    return this.#text.replace(/\s+$/, '').split(/\r?\n/).slice(-this.#lines).join('\n')
  }
}

/** The last Python traceback or PHP stack trace of stderr, as `platform` and `exception`. */
function textTraceOf(stderr: string): { platform: unknown; exception: unknown } | undefined {
  const scanner = new TraceScanner()
  const events = stderr.split(/\r?\n/).flatMap((line) => scanner.push(line).events)
  const last = [...events, ...scanner.end()].at(-1)
  return last && { platform: last.platform, exception: last.exception }
}

/** The last Node.js stack trace of stderr: a line that names an error, then `at ...` lines. */
function stackOf(stderr: string) {
  const lines = stderr.split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!/^\s+at /.test(lines[index] as string)) continue
    let start = index
    while (start > 0 && /^\s+at /.test(lines[start - 1] as string)) start--
    if (start === 0) return undefined
    let end = index
    while (end + 1 < lines.length && /^\s+at /.test(lines[end + 1] as string)) end++
    return parseStack(lines.slice(start - 1, end + 1).join('\n'))
  }
  return undefined
}

/** `NAME=value command` is the syntax of a shell, and there is none here. */
const ASSIGNMENT_HINT =
  'errilo-cli runs the command without a shell: set the variable before errilo-cli, or run it ' +
  "with 'env NAME=value <command>' or 'sh -c \"...\"'"

/**
 * Why the command could not start. The error of the system quotes the words of the command, maybe
 * escaped: once one of them is masked, it is replaced as a whole.
 */
function startErrorToShow(
  error: string,
  command: readonly string[],
  masked: readonly string[],
): string {
  const hidden = command.some((word, index) => word !== masked[index])
  return hidden ? 'not found, or cannot be run' : error
}

export const runCommand: Command = {
  name: 'run',
  summary: 'Run a command and report its failure to Errilo, without an SDK',
  help: HELP,
  async run(args, context) {
    const options = parseRunArgs(args)
    const dsn = options.dryRun ? undefined : resolveDsn(options.dsn, context)
    const tail = new Tail(options.lines)
    const started = Date.now()

    const { exitCode, signal, spawnError } = await runChild(options.command, {
      cwd: context.cwd,
      onStderr: (text) => {
        context.io.stderr(text)
        tail.push(text)
      },
    })
    if (exitCode === 0) return 0

    const durationMs = Date.now() - started
    // From here on, only the masked words are used, the program included: it may be `TOKEN=...`.
    const command = maskedCommand(options.command)
    const program = command[0] as string
    const startError = spawnError && startErrorToShow(spawnError, options.command, command)
    if (startError) {
      context.io.stderr(`errilo-cli: cannot run ${program}: ${startError}\n`)
      if (/^[A-Za-z_]\w*=/.test(program)) context.io.stderr(`${ASSIGNMENT_HINT}\n`)
    }
    const stderr = tail.value()
    const stack = stackOf(stderr)
    const event: Record<string, unknown> = {
      event_id: crypto.randomUUID().replaceAll('-', ''),
      timestamp: Date.now() / 1000,
      platform: 'other',
      level: 'error',
      logger: 'errilo-cli.run',
      sdk: { name: 'errilo-cli.run', version: VERSION },
      message: `Command failed: ${command.join(' ')} (exit code ${exitCode}${signal ? `, ${signal}` : ''})`,
      fingerprint: ['errilo-cli-run', basename(program), String(exitCode)],
      tags: { command: basename(program), exit_code: String(exitCode) },
      extra: {
        command,
        exit_code: exitCode,
        duration_ms: durationMs,
        ...(signal ? { signal } : {}),
        ...(startError ? { error: startError } : {}),
        ...(stderr ? { stderr_tail: stderr } : {}),
      },
    }
    if (stack) {
      event.platform = 'node'
      const exception: Record<string, unknown> = { type: stack.type, value: stack.value }
      if (stack.frames.length > 0) exception.stacktrace = { frames: stack.frames }
      event.exception = { values: [exception] }
      event.fingerprint = undefined
    } else {
      const trace = textTraceOf(stderr)
      if (trace) Object.assign(event, trace, { fingerprint: undefined })
    }
    if (options.release) event.release = options.release
    if (options.environment) event.environment = options.environment

    if (options.dryRun) {
      context.io.stderr(`${JSON.stringify(event)}\n`)
      return exitCode
    }
    if (!dsn) return exitCode
    try {
      const result = await sendEvent(dsn, event, context.logger, context.sleep, {
        timeoutMs: SEND_TIMEOUT_MS,
        maxAttempts: 1,
      })
      if (result.status === 'sent') context.logger.info(`failure reported to ${dsn.display}`)
      else context.logger.warn(`Errilo did not take the failure report (${result.reason})`)
    } catch (error) {
      context.logger.warn(
        `failure not reported: ${error instanceof CliError ? error.message : String(error)}`,
      )
    }
    return exitCode
  },
}

/** `--dsn`, then `ERRILO_DSN`, then `SENTRY_DSN`. Without one, the command still runs. */
function resolveDsn(flag: string | undefined, context: CommandContext): Dsn | undefined {
  if (flag) return parseDsn(flag, '--dsn')
  for (const name of ['ERRILO_DSN', 'SENTRY_DSN']) {
    const value = context.env[name]
    if (!value) continue
    try {
      return parseDsn(value, name)
    } catch (error) {
      // A wrong DSN in the environment never stops the command: it runs, unreported.
      context.logger.warn(
        `${error instanceof Error ? error.message : String(error)}: a failure will not be reported`,
      )
      return undefined
    }
  }
  context.logger.warn('no DSN (--dsn, ERRILO_DSN or SENTRY_DSN): a failure will not be reported')
  return undefined
}
