import type { Config } from './config.ts'
import { CliError } from './errors.ts'
import type { Logger } from './logger.ts'
import { VERSION } from './version.ts'

const TIMEOUT_MS = 60_000

export class HttpError extends CliError {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'HttpError'
    this.status = status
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

  constructor(config: Config, logger: Logger) {
    if (!config.authToken) {
      throw new CliError('missing auth token: set SENTRY_AUTH_TOKEN (or ERRILO_AUTH_TOKEN)')
    }
    this.baseUrl = new URL(`${config.url.value}/`)
    this.#token = config.authToken.value
    this.#logger = logger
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
    return (await response.json()) as T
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
      throw new CliError(`cannot reach Errilo at ${url.origin}: ${this.#redact(reason)}`)
    }
    this.#logger.debug(
      `${init.method ?? 'GET'} ${url.pathname} ${response.status} (${Date.now() - started} ms)`,
    )
    if (response.ok) return response
    throw new HttpError(await this.#errorMessage(response, url), response.status)
  }

  async #errorMessage(response: Response, url: URL): Promise<string> {
    let detail = ''
    try {
      const body = (await response.json()) as { detail?: unknown }
      if (typeof body.detail === 'string') detail = `: ${this.#redact(body.detail)}`
    } catch {
      // Not JSON: the status says enough.
    }
    const hint =
      response.status === 401
        ? ' (check the auth token)'
        : response.status === 403
          ? ' (the token needs the project:releases scope)'
          : ''
    return `Errilo answered ${response.status} on ${url.pathname}${detail}${hint}`
  }

  #redact(text: string): string {
    return text.replaceAll(this.#token, '********')
  }
}
