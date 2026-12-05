import { CliError } from '../errors.ts'
import type { Logger } from '../logger.ts'
import { VERSION } from '../version.ts'
import type { Dsn } from './dsn.ts'

const TIMEOUT_MS = 30_000
/** Longest wait accepted for a rate limit: beyond, the rest is counted as refused. */
const MAX_WAIT_SECONDS = 60
const MAX_ATTEMPTS = 3

/** Limits of one send: `ingest` uses the defaults, `run` sends once and quickly. */
export interface SendLimits {
  /** Timeout of each request (default 30 s). */
  timeoutMs?: number
  /** Attempts when Errilo asks to slow down (default 3). */
  maxAttempts?: number
}

export type SendResult =
  | { status: 'sent' }
  /** Refused for good (invalid event, project or key refused...). */
  | { status: 'refused'; reason: string }
  /** The organization quota is exceeded: nothing more is sent. */
  | { status: 'quota'; reason: string }

/** Seconds to wait from `Retry-After` (seconds), 60 when absent or unreadable. */
function retryAfter(response: Response): number {
  const header = response.headers.get('retry-after')
  const value = header === null || header.trim() === '' ? Number.NaN : Number(header)
  return Number.isFinite(value) && value >= 0 ? value : 60
}

async function reasonOf(response: Response): Promise<string> {
  try {
    // Errilo's ingestion answers `{ code, message }`; Sentry-style servers `{ error }` or `{ detail }`.
    const body = (await response.json()) as { code?: unknown; error?: unknown; detail?: unknown }
    const reason = body.code ?? body.error ?? body.detail
    if (typeof reason === 'string') return reason
  } catch {
    // Not JSON: the status says enough.
  }
  return `HTTP ${response.status}`
}

/**
 * Sends one event in an envelope to the DSN, the only place it ever goes. Respects the rate
 * limits of Errilo: waits for `Retry-After` (60 s at most) and tries again, up to 3 times.
 */
export async function sendEvent(
  dsn: Dsn,
  event: Record<string, unknown>,
  logger: Logger,
  sleep: (ms: number) => Promise<void>,
  limits: SendLimits = {},
): Promise<SendResult> {
  const timeoutMs = limits.timeoutMs ?? TIMEOUT_MS
  const maxAttempts = limits.maxAttempts ?? MAX_ATTEMPTS
  const envelope = [
    JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() }),
    JSON.stringify({ type: 'event' }),
    JSON.stringify(event),
  ].join('\n')

  for (let attempt = 1; ; attempt++) {
    let response: Response
    try {
      response = await fetch(dsn.envelopeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'user-agent': `errilo-cli/${VERSION}`,
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=errilo-cli/${VERSION}`,
        },
        body: envelope,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new CliError(`cannot reach Errilo at ${new URL(dsn.envelopeUrl).origin}: ${reason}`)
    }
    if (response.ok) {
      await response.body?.cancel()
      return { status: 'sent' }
    }
    const reason = await reasonOf(response)
    const rateLimits = response.headers.get('x-sentry-rate-limits') ?? ''
    if (
      response.status === 429 &&
      (reason === 'quota_exceeded' || rateLimits.includes('usage_exceeded'))
    ) {
      return { status: 'quota', reason }
    }
    const retryable = response.status === 429 || response.status === 503
    if (!retryable) return { status: 'refused', reason }
    const wait = retryAfter(response)
    if (attempt >= maxAttempts || wait > MAX_WAIT_SECONDS) return { status: 'refused', reason }
    logger.warn(`Errilo asks to slow down (${reason}): waiting ${wait} s`)
    await sleep(wait * 1000)
  }
}
