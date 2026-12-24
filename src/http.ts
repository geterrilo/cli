import type { Config } from './config.ts'
import { CliError } from './errors.ts'
import type { Logger } from './logger.ts'
import { oneLine } from './text.ts'
import { VERSION } from './version.ts'

const TIMEOUT_MS = 60_000

export class HttpError extends CliError {
  readonly status: number
  /** The `code` of the `{ code, message }` body of a route of /api/v1 (`payload_expired`...), when plain. */
  readonly code: string | undefined

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

/** No answer: Errilo is down, too slow, or the network is. */
export class UnreachableError extends CliError {
  constructor(message: string) {
    super(message)
    this.name = 'UnreachableError'
  }
}

/**
 * Talks to the configured Errilo, and to nothing else: every URL is checked against the
 * configured origin before the token is sent. The token never appears in logs or errors.
 */
export class ErriloClient {
  readonly baseUrl: URL
  readonly #token: string
  readonly #logger: Logger
  readonly #scope: string

  /** `scope`: what the token needs for the command, named when Errilo answers 403. */
  constructor(config: Config, logger: Logger, scope = 'project:releases') {
    if (!config.authToken) {
      throw new CliError('missing auth token: set SENTRY_AUTH_TOKEN (or ERRILO_AUTH_TOKEN)')
    }
    this.baseUrl = new URL(`${config.url.value}/`)
    this.#token = config.authToken.value
    this.#logger = logger
    this.#scope = scope
  }

  /** Resolves a path (`api/0/...`) or an absolute URL, refused if it leaves the configured origin. */
  resolve(pathOrUrl: string): URL {
    const url = new URL(pathOrUrl.replace(/^\/+/, ''), this.baseUrl)
    if (url.origin !== this.baseUrl.origin) {
      throw new CliError(
        `Errilo answered with a URL on another server (${url.origin}); errilo-cli only talks to ${this.baseUrl.origin}`,
      )
    }
    return url
  }

  async json<T>(method: string, pathOrUrl: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method }
    if (body !== undefined) {
      init.body = JSON.stringify(body)
      init.headers = { 'content-type': 'application/json' }
    }
    const response = await this.request(pathOrUrl, init)
    try {
      return (await response.json()) as T
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
      throw new UnreachableError(`Errilo at ${this.baseUrl.origin} did not finish its answer`)
    }
  }

  async request(pathOrUrl: string, init: RequestInit): Promise<Response> {
    const url = this.resolve(pathOrUrl)
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${this.#token}`)
    headers.set('user-agent', `errilo-cli/${VERSION}`)
    headers.set('accept', 'application/json')
    const started = Date.now()
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new UnreachableError(`cannot reach Errilo at ${url.origin}: ${this.#redact(reason)}`)
    }
    this.#logger.debug(
      `${init.method ?? 'GET'} ${url.pathname} ${response.status} (${Date.now() - started} ms)`,
    )
    if (response.ok) return response
    const { message, code } = await this.#errorOf(response, url)
    throw new HttpError(message, response.status, code)
  }

  async #errorOf(
    response: Response,
    url: URL,
  ): Promise<{ message: string; code: string | undefined }> {
    let detail = ''
    let code: string | undefined
    try {
      // sentry-cli routes answer `{ detail }`, the routes of /api/v1 `{ code, message }`.
      const body = (await response.json()) as {
        code?: unknown
        detail?: unknown
        message?: unknown
        errors?: unknown
      }
      // A code is a short identifier (`payload_expired`): anything else is not kept.
      if (typeof body.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(body.code)) {
        code = body.code
      }
      // The 422 of /api/v1 name the refused fields: `{ errors: [{ field, code, message }] }`.
      const fields = Array.isArray(body.errors)
        ? body.errors
            .map((error: { field?: unknown }) => error?.field)
            .filter((field): field is string => typeof field === 'string')
        : []
      const text =
        body.detail ??
        body.message ??
        (fields.length > 0 ? `invalid field: ${fields.join(', ')}` : undefined)
      if (typeof text === 'string') {
        // Shown in a terminal, on one line: no control characters from the server.
        const safe = oneLine(this.#redact(text))
        detail = `: ${safe}`
      }
    } catch {
      // Not JSON: the status says enough.
    }
    const hint =
      response.status === 401
        ? ' (check the auth token)'
        : response.status === 403
          ? ` (the token needs the ${this.#scope} scope)`
          : ''
    return {
      message: `Errilo answered ${response.status} on ${url.pathname}${detail}${hint}`,
      code,
    }
  }

  #redact(text: string): string {
    return text.replaceAll(this.#token, '********')
  }
}
