import { UsageError } from '../errors.ts'

export interface Dsn {
  /** The DSN without its key, to show it: `https://ingest.errilo.com/42`. */
  display: string
  publicKey: string
  projectId: string
  /** Where envelopes are sent: `<origin>[/<path>]/api/<projectId>/envelope/`. */
  envelopeUrl: string
}

/** Parses a DSN: `https://<public key>@<host>[:<port>][/<path>]/<project id>`. */
export function parseDsn(value: string, source: string): Dsn {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new UsageError(`invalid DSN (${source}): expected https://<key>@<host>/<project id>`)
  }
  const segments = url.pathname.split('/').filter(Boolean)
  const projectId = segments.pop()
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username === '' ||
    projectId === undefined ||
    !/^\d+$/.test(projectId)
  ) {
    throw new UsageError(`invalid DSN (${source}): expected https://<key>@<host>/<project id>`)
  }
  const path = segments.length > 0 ? `/${segments.join('/')}` : ''
  return {
    display: `${url.protocol}//${url.host}${path}/${projectId}`,
    publicKey: decodeURIComponent(url.username),
    projectId,
    envelopeUrl: `${url.protocol}//${url.host}${path}/api/${projectId}/envelope/`,
  }
}
