import { randomUUID } from 'node:crypto'
import { VERSION } from '../version.ts'

/** A frame in the Sentry event format, oldest call first in a stack trace. */
interface TextFrame {
  filename: string
  abs_path: string
  function?: string
  lineno?: number
  context_line?: string
  in_app: boolean
}

interface TextException {
  type: string
  value: string
  stacktrace?: { frames: TextFrame[] }
}

type Json = Record<string, unknown>

/** A Python traceback being read: exceptions read so far, frames of the current one. */
interface PythonTrace {
  exceptions: TextException[]
  frames: TextFrame[]
  state: 'frames' | 'chain'
  message?: string
}

/** `#n file(line): call` entry of a PHP stack trace; the first one is where it was thrown. */
interface PhpCall {
  file?: string
  line?: number
  call?: string
}

/** A PHP exception being read, with the exceptions it wraps (`[previous exception]`) done. */
interface PhpTrace {
  event: Json
  exception: TextException
  calls: PhpCall[]
  /** Class names are escaped (`App\\Models`) in the JSON context of a Monolog line. */
  escaped: boolean
  /** Done exceptions, outermost first. */
  done: TextException[]
  /** `#n {main}` was read: only the closing lines of the record may follow. */
  ended: boolean
}

export interface TraceOptions {
  release?: string | undefined
  environment?: string | undefined
}

const PYTHON_START = /^\s*Traceback \(most recent call last\):\s*$/
const PYTHON_FRAME = /^\s*File "(.+)", line (\d+), in (.+)$/
const PYTHON_CHAIN =
  /^\s*(During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\s*$/
/** `ValueError: message`, `module.Error: message` or a bare `KeyboardInterrupt`. */
const PYTHON_EXCEPTION = /^([A-Za-z_][\w.]*)(?::\s?(.*))?$/

/** `[2026-12-05 10:00:00] production.ERROR: message {...}` (Laravel, Monolog line format). */
const MONOLOG_LINE =
  /^\[([^\]]+)\]\s+[\w.-]+\.(ERROR|CRITICAL|ALERT|EMERGENCY|WARNING|NOTICE|INFO|DEBUG):\s*(.*)$/
/** `[object] (Class\\Name(code: 0): message at /path/file.php:42)` inside a Monolog context. */
const PHP_OBJECT = /\[object\] \(([\w\\]+)\(code: [^)]*\): (.*) at (.+?):(\d+)\)/
/** `PHP Fatal error:  Uncaught Exception: message in /path/file.php:12`. */
const PHP_UNCAUGHT =
  /^(?:\[[^\]]+\]\s+)?PHP Fatal error:\s+Uncaught ([\w\\]+): (.*) in (.+?):(\d+)\s*$/
/** `#0 /path/file.php(123): Class->method()`, `#1 [internal function]: f()`, `#2 {main}`. */
const PHP_FRAME = /^#\d+ (?:(?<file>.+?)\((?<line>\d+)\)|\[internal function\]): (?<call>.+)$/
const PHP_MAIN = /^#\d+ \{main\}$/
/** `[previous exception] [object] (Class(code: 0): message at /path/file.php:42)` (Laravel). */
const PHP_PREVIOUS =
  /^\[previous exception\] \[object\] \(([\w\\]+)\(code: [^)]*\): (.*) at (.+?):(\d+)\)$/

const PHP_LEVELS: Record<string, 'error' | 'fatal'> = {
  ERROR: 'error',
  CRITICAL: 'fatal',
  ALERT: 'fatal',
  EMERGENCY: 'fatal',
}

/** Installed packages and the standard library (`.../lib/python3.12/json/...`) are not the app. */
const pythonInApp = (file: string) =>
  !/(site-packages|dist-packages)[\\/]|[\\/]lib[\\/]python\d+(\.\d+)?[\\/]/i.test(file) &&
  !file.startsWith('<frozen')
const phpInApp = (file: string) => !/[\\/]vendor[\\/]/.test(file)

/** Inside the JSON context of a Monolog line, backslashes are doubled (`App\\Models\\Order`). */
const unescape = (value: string | undefined, escaped: boolean) =>
  escaped ? (value ?? '').replaceAll('\\\\', '\\') : (value ?? '')

function baseEvent(platform: 'python' | 'php', logger: string, options: TraceOptions): Json {
  const event: Json = {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform,
    level: 'error',
    logger,
    sdk: { name: 'errilo-cli.ingest', version: VERSION },
  }
  if (options.release) event.release = options.release
  if (options.environment) event.environment = options.environment
  return event
}

/** A Monolog date; without a time zone it is read as UTC, never in the zone of this machine. */
function timestampOf(value: string | undefined): number | undefined {
  if (!value) return undefined
  const iso = value.replace(' ', 'T')
  const parsed = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`)
  return Number.isNaN(parsed) ? undefined : parsed / 1000
}

/**
 * Finds Python tracebacks and PHP stack traces in text log lines, fed one by one, and turns each
 * into a Sentry event. Lines that belong to no trace are left aside.
 */
export class TraceScanner {
  readonly #options: TraceOptions
  #python: PythonTrace | undefined
  #php: PhpTrace | undefined
  /** The line just before, when it was not part of a trace: the log message of a traceback. */
  #lineBefore: string | undefined

  constructor(options: TraceOptions = {}) {
    this.#options = options
  }

  /** Feeds a line; returns the events it completes and whether the line belonged to a trace. */
  push(line: string): { events: Json[]; consumed: boolean } {
    const events: Json[] = []
    const consumed = this.#pushPython(line, events) || this.#pushPhp(line, events)
    this.#lineBefore = consumed || line.trim() === '' ? undefined : line.trim()
    return { events, consumed }
  }

  /** Ends the input, or a line of another kind (a JSON log line): returns the trace still open. */
  end(): Json[] {
    this.#lineBefore = undefined
    const events: Json[] = []
    if (this.#python) events.push(this.#finishPython())
    if (this.#php) events.push(this.#finishPhp())
    return events
  }

  #pushPython(line: string, events: Json[]): boolean {
    const current = this.#python
    if (!current) {
      if (!PYTHON_START.test(line)) return false
      this.#python = { exceptions: [], frames: [], state: 'frames' }
      if (this.#lineBefore) this.#python.message = this.#lineBefore
      return true
    }
    if (current.state === 'chain') {
      if (line.trim() === '' || PYTHON_CHAIN.test(line)) return true
      if (PYTHON_START.test(line)) {
        current.state = 'frames'
        current.frames = []
        return true
      }
      events.push(this.#finishPython())
      return this.#pushPython(line, events)
    }
    const frame = PYTHON_FRAME.exec(line)
    if (frame) {
      const file = frame[1] as string
      current.frames.push({
        filename: file,
        abs_path: file,
        lineno: Number(frame[2]),
        function: (frame[3] as string).trim(),
        in_app: pythonInApp(file),
      })
      return true
    }
    if (/^\s/.test(line) && current.frames.length > 0) {
      const last = current.frames.at(-1) as TextFrame
      if (last.context_line === undefined && line.trim() !== '' && !/^\s*\^+\s*$/.test(line)) {
        last.context_line = line.trim()
      }
      return true
    }
    if (/^\s/.test(line) || line.trim() === '') return true
    const exception = PYTHON_EXCEPTION.exec(line.trim())
    if (!exception) {
      // A truncated traceback: the line belongs to the log, not to the trace.
      events.push(this.#finishPython())
      return false
    }
    current.exceptions.push({
      type: exception[1] as string,
      value: exception[2] ?? '',
      ...(current.frames.length > 0 ? { stacktrace: { frames: current.frames } } : {}),
    })
    current.state = 'chain'
    return true
  }

  #finishPython(): Json {
    const current = this.#python as PythonTrace
    this.#python = undefined
    const event = baseEvent('python', 'python', this.#options)
    if (current.exceptions.length === 0) {
      current.exceptions.push({
        type: 'Exception',
        value: '',
        stacktrace: { frames: current.frames },
      })
    }
    // Oldest exception first: the last one is the one that ended the program, as in Sentry.
    event.exception = { values: current.exceptions }
    if (current.message) event.message = current.message
    return event
  }

  #pushPhp(line: string, events: Json[]): boolean {
    const current = this.#php
    if (current) {
      const text = line.trim()
      const frame = current.ended ? undefined : PHP_FRAME.exec(text)
      if (frame?.groups) {
        const { file, line: lineno, call } = frame.groups
        current.calls.push({
          ...(file ? { file, line: Number(lineno) } : {}),
          call: call as string,
        })
        return true
      }
      // Laravel puts a blank line before each `[previous exception]`.
      if (text === '' || /^(\[stacktrace\]|Stack trace:)$/.test(text)) return true
      if (PHP_MAIN.test(text)) {
        current.ended = true
        return true
      }
      const previous = PHP_PREVIOUS.exec(text)
      if (previous) {
        current.done.push(this.#phpException(current))
        const [, type, value, file, lineno] = previous as unknown as string[]
        current.exception = { type: unescape(type, true), value: unescape(value, true) }
        current.calls = [{ file: unescape(file, true), line: Number(lineno) }]
        current.ended = false
        return true
      }
      if (text.startsWith('"}') || text.startsWith('thrown in ')) return true
      events.push(this.#finishPhp())
    }

    const monolog = MONOLOG_LINE.exec(line)
    const uncaught = PHP_UNCAUGHT.exec(line)
    const object = monolog ? PHP_OBJECT.exec(line) : undefined
    if (monolog && !object) return false
    if (!object && !uncaught) return false
    const level = monolog ? PHP_LEVELS[monolog[2] as string] : 'fatal'
    if (!level) return false

    const [, type, value, file, lineno] = (object ?? uncaught) as RegExpExecArray
    const event = baseEvent('php', monolog ? 'monolog' : 'php', this.#options)
    event.level = level
    const timestamp = timestampOf(monolog?.[1])
    if (timestamp) event.timestamp = timestamp
    // The Monolog context (JSON, possibly nested) starts at the first ` {"`: it is not the message.
    const message = monolog?.[3]?.replace(/\s\{".*$/, '').trim()
    if (message && message !== value) event.message = message
    const escaped = monolog !== null
    this.#php = {
      event,
      exception: { type: unescape(type, escaped), value: unescape(value, escaped) },
      calls: [{ file: unescape(file, escaped), line: Number(lineno) }],
      escaped,
      done: [],
      ended: false,
    }
    return true
  }

  /**
   * PHP lists `#n file(line): call()`: the call made at file:line. The frame at file:line runs in
   * the function called by the next entry, so each location takes the call of the entry below it.
   */
  #phpException(current: PhpTrace): TextException {
    const frames: TextFrame[] = []
    for (let index = 0; index < current.calls.length; index++) {
      const location = current.calls[index] as { file?: string; line?: number }
      if (!location.file) continue
      const call = current.calls[index + 1]?.call?.replace(/\(.*\)$/, '')
      const fn = call && unescape(call, current.escaped)
      frames.push({
        filename: location.file,
        abs_path: location.file,
        ...(location.line ? { lineno: location.line } : {}),
        ...(fn ? { function: fn } : {}),
        in_app: phpInApp(location.file),
      })
    }
    const exception: TextException = { ...current.exception }
    if (frames.length > 0) exception.stacktrace = { frames: frames.toReversed() }
    return exception
  }

  #finishPhp(): Json {
    const current = this.#php as PhpTrace
    this.#php = undefined
    // Oldest first, as in Sentry: the wrapped exceptions come before the one that was logged.
    const values = [...current.done, this.#phpException(current)].toReversed()
    current.event.exception = { values }
    return current.event
  }
}
