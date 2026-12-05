import { randomUUID } from 'node:crypto'
import { VERSION } from '../version.ts'
import { parseStack } from './stack.ts'

export const FORMATS = ['pino', 'winston', 'bunyan'] as const
export type Format = (typeof FORMATS)[number]

type Json = Record<string, unknown>

/** Numeric levels of pino and bunyan: 50 error, 60 fatal. */
const NUMERIC_LEVELS: Record<number, 'error' | 'fatal'> = { 50: 'error', 60: 'fatal' }

/** Named levels that are errors (pino with level labels, winston npm and syslog levels). */
const NAMED_LEVELS: Record<string, 'error' | 'fatal'> = {
  error: 'error',
  err: 'error',
  fatal: 'fatal',
  crit: 'fatal',
  critical: 'fatal',
  alert: 'fatal',
  emerg: 'fatal',
  emergency: 'fatal',
}

/** Fields that become part of the event, not of `extra`. */
const CONSUMED: Record<Format, readonly string[]> = {
  pino: ['level', 'time', 'msg', 'err', 'error', 'hostname', 'pid'],
  bunyan: ['v', 'level', 'time', 'msg', 'err', 'hostname', 'pid', 'name'],
  winston: ['level', 'timestamp', 'message', 'stack', 'error'],
}

/** Guesses the format of a log line: bunyan (`v`, `hostname`), pino (`msg` or a numeric level), winston (`message`). */
export function detectFormat(record: Json): Format | undefined {
  if (typeof record.v === 'number' && 'hostname' in record && typeof record.level === 'number') {
    return 'bunyan'
  }
  if (typeof record.level === 'number' || (typeof record.level === 'string' && 'msg' in record)) {
    return 'pino'
  }
  if (typeof record.level === 'string' && 'message' in record) return 'winston'
  return undefined
}

function levelOf(record: Json): 'error' | 'fatal' | undefined {
  const level = record.level
  // Own keys only: a level written `constructor` or `__proto__` is not an error level.
  if (typeof level === 'number')
    return Object.hasOwn(NUMERIC_LEVELS, level) ? NUMERIC_LEVELS[level] : undefined
  if (typeof level === 'string') {
    const name = level.toLowerCase()
    return Object.hasOwn(NAMED_LEVELS, name) ? NAMED_LEVELS[name] : undefined
  }
  return undefined
}

/** Seconds since the epoch, from an epoch in milliseconds or an ISO date; now when absent. */
function timestampOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value / 1000 : value
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed / 1000
  }
  return Date.now() / 1000
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/** The error object of a log line: pino's `err`, bunyan's `err`, winston's top-level `stack`. */
function errorOf(
  record: Json,
  format: Format,
): { stack?: string; type?: string; message?: string } {
  const candidate = record.err ?? record.error
  if (typeof candidate === 'object' && candidate !== null) {
    const error = candidate as Json
    const result: { stack?: string; type?: string; message?: string } = {}
    const stack = text(error.stack)
    const type = text(error.type) ?? text(error.name)
    const message = text(error.message)
    if (stack) result.stack = stack
    if (type) result.type = type
    if (message) result.message = message
    return result
  }
  if (format === 'winston' && text(record.stack)) return { stack: record.stack as string }
  return {}
}

export type Conversion = { kind: 'event'; event: Json } | { kind: 'ignored'; reason: 'level' }

export interface EventOptions {
  release?: string | undefined
  environment?: string | undefined
}

/**
 * Converts a log line into a Sentry event. Only `error` and `fatal` lines become events: info,
 * debug, warn... are always ignored.
 */
export function toEvent(record: Json, format: Format, options: EventOptions = {}): Conversion {
  const level = levelOf(record)
  if (!level) return { kind: 'ignored', reason: 'level' }

  const message = text(format === 'winston' ? record.message : record.msg)
  const error = errorOf(record, format)
  const parsed = error.stack ? parseStack(error.stack) : undefined

  const event: Json = {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: timestampOf(format === 'winston' ? record.timestamp : record.time),
    platform: 'node',
    level,
    logger: format,
    sdk: { name: 'errilo-cli.ingest', version: VERSION },
  }
  if (parsed || error.type || error.message) {
    const exception: Json = {
      type: error.type ?? parsed?.type ?? 'Error',
      value: error.message ?? parsed?.value ?? message ?? '',
    }
    if (parsed && parsed.frames.length > 0) exception.stacktrace = { frames: parsed.frames }
    event.exception = { values: [exception] }
    if (message && message !== exception.value) event.message = message
  } else if (message) {
    event.message = message
  } else {
    event.message = '(log line without message)'
  }
  if (typeof record.hostname === 'string') event.server_name = record.hostname
  if (options.release) event.release = options.release
  if (options.environment) event.environment = options.environment

  const extra = Object.fromEntries(
    Object.entries(record).filter(([key]) => !CONSUMED[format].includes(key)),
  )
  if (Object.keys(extra).length > 0) event.extra = extra
  return { kind: 'event', event }
}
