import { CliError } from '../errors.ts'
import type { Io } from '../io.ts'
import { decodeBody, MAX_BODY_BYTES, parseEnvelope, parseEvent } from './envelope.ts'
import { clean, renderEvent } from './render.ts'
import { LocalSourceMaps } from './symbolicate.ts'

export interface DevServerOptions {
  port: number
  host: string
  buildDirectories: readonly string[]
}

export interface DevServer {
  url: string
  dsn: string
  stop(): void
}

/**
 * Browser SDKs send from the page of the app: without CORS, the browser reports every send as
 * failed. Any page can then post an event here, which is only printed (cleaned, see `clean`).
 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers':
    'content-type, content-encoding, x-sentry-auth, sentry-trace, baggage',
  'access-control-allow-methods': 'POST, OPTIONS',
}

/** `envelope` for current SDKs, `store` for old ones (a JSON event as the body). */
const ROUTE = /^\/api\/\d+\/(envelope|store)\/?$/

/** The local ingestion server of `dev`: prints the events it receives, sends nothing anywhere. */
export function startDevServer(options: DevServerOptions, io: Io): DevServer {
  const maps = new LocalSourceMaps(options.buildDirectories)
  const warn = (text: string) => io.stderr(`errilo-cli dev: ${clean(text, 300)}\n`)
  const print = (event: Record<string, unknown>) => {
    // The build may have changed since the last event: read its source maps again, if needed.
    if (JSON.stringify(event.exception ?? '').includes('"lineno"')) maps.refresh()
    io.stdout(renderEvent(event, maps))
  }

  async function receive(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    const route = ROUTE.exec(new URL(request.url).pathname)
    if (!route || request.method !== 'POST') {
      return Response.json({ detail: 'not found' }, { status: 404, headers: CORS })
    }
    let events: Record<string, unknown>[]
    try {
      const body = decodeBody(
        new Uint8Array(await request.arrayBuffer()),
        request.headers.get('content-encoding'),
      )
      events =
        route[1] === 'store'
          ? [parseEvent(body)]
          : parseEnvelope(body)
              .filter((item) => item.type === 'event')
              .flatMap((item) => {
                // One unreadable event does not drop the others: the SDK would send them again.
                try {
                  return [parseEvent(item.payload)]
                } catch (error) {
                  warn(
                    `unreadable event (${error instanceof Error ? error.message : String(error)})`,
                  )
                  return []
                }
              })
    } catch (error) {
      warn(`unreadable envelope (${error instanceof Error ? error.message : String(error)})`)
      return Response.json({ detail: 'invalid envelope' }, { status: 400, headers: CORS })
    }
    for (const event of events) print(event)
    const id = events.at(-1)?.event_id
    return Response.json(typeof id === 'string' ? { id } : {}, { headers: CORS })
  }

  let server: ReturnType<typeof Bun.serve>
  try {
    server = Bun.serve({
      hostname: options.host,
      port: options.port,
      maxRequestBodySize: MAX_BODY_BYTES,
      fetch: receive,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(
      `cannot listen on ${options.host}:${options.port} (${reason}): choose another port with --port`,
    )
  }
  const host = options.host.includes(':') ? `[${options.host}]` : options.host
  return {
    url: `http://${host}:${server.port}`,
    // The SDKs only accept letters and digits in the key.
    dsn: `http://errilolocal@${host}:${server.port}/1`,
    stop: () => server.stop(true),
  }
}
