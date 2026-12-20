import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { strFromU8, unzipSync } from 'fflate'

export interface RecordedRequest {
  method: string
  path: string
  /** The query string, without `?` (empty when none). */
  query: string
  authorization: string | null
  json?: unknown
  /** Chunk parts of a chunk upload: field and file name (the sha1). */
  parts?: { field: string; name: string }[]
}

export interface MockErriloOptions {
  chunkSize?: number
  chunksPerRequest?: number
  compression?: string[]
  /** Overrides the `url` of the chunk upload options. */
  chunkUploadUrl?: string
  /** States answered once all chunks are there, in order; the last one repeats. Default: ['ok']. */
  assembleStates?: string[]
  /** `PUT .../packages`: a package with `direct`, `via` or `path` gets a 422, like an Errilo older than #746. */
  refuseProvenance?: boolean
  /** Answer every request with this status and `{ detail }`. */
  failWith?: { status: number; detail: string }
  /** Answer of `previous-with-commits` (default: `{}`, no previous release with commits). */
  previousRelease?: Record<string, unknown>
  /** Answers of the envelope endpoint, in order; then 200. */
  envelopeResponses?: { status: number; error: string; retryAfter?: number; rateLimits?: string }[]
  /** `doctor`: `/api/v1/meta` answers 404, like a server that is not Errilo. */
  notErrilo?: boolean
  /** `doctor`: `/api/v1/auth/me` refuses the token (401). */
  rejectToken?: boolean
  /** `doctor`: status of `GET .../chunk-upload/` (403: no project:releases scope, 404: unknown org). */
  organizationStatus?: number
  /** `doctor`: slugs of `GET /api/v1/organizations/<org>/projects`, or the status it answers. */
  projects?: string[] | number
  /** Paths that answer 500, like an Errilo that breaks. */
  serverErrors?: string[]
  /** `context` and `curl`: the issues of organization `acme`, by id. Others answer 404. */
  issues?: Record<
    number,
    {
      prompt?: string
      events?: string[]
      requests?: Record<string, unknown>
      /** `event view <link>`: the `project.slug` of `GET .../issues/<id>` (default: web), as sent. */
      project?: unknown
    }
  >
  /** Status of every route of the issues (403: a token without issues:read). */
  issuesStatus?: number
  /**
   * `auth login`: the answers of `/oauth/token`, in order (default: pending, then approved), the
   * `verification_uri` answered, the token issued, the status of `/oauth/revoke`.
   */
  device?: {
    steps?: ('pending' | 'slow_down' | 'denied' | 'expired' | 'approved' | 'throttled')[]
    verificationUri?: string
    token?: string
    revokeStatus?: number
  }
  /**
   * `deploy check`: the answer of `GET /api/v1/organizations/<org>/projects/<project>/release-check`.
   * `body` is merged over a healthy answer built from the query (a string is sent as is, not as
   * JSON); with a `status` other than 200 it is the error body.
   */
  releaseCheck?: { status?: number; body?: Record<string, unknown> | string }
  /**
   * `event view`: the raw payload of the events of acme/web, by event id, sent as is (a string
   * or bytes); `{ expired: true }` answers 404 `payload_expired`. Others: 404 `event_not_found`.
   * Honours `issuesStatus`.
   */
  eventPayloads?: Record<string, string | Uint8Array | { expired: true }>
  /** `doctor sourcemaps`: the diagnosis of the events of acme/web, by event id (others: 404). */
  symbolication?: Record<string, unknown>
}

export interface Bundle {
  checksum: string
  manifest: {
    org: string
    project: string
    release?: string
    dist?: string
    files: Record<string, { url: string; type: string; headers: Record<string, string> }>
  }
  files: Record<string, string>
}

/** 404 of the routes of /api/v1: `{ code, message }`. */
const notFound = (code: string) =>
  Response.json({ code, message: code.replace('_', ' ') }, { status: 404 })

/** An Errilo that speaks the chunk upload protocol, records requests and keeps the bundles. */
export function startMockErrilo(options: MockErriloOptions = {}) {
  const requests: RecordedRequest[] = []
  const chunks = new Map<string, Uint8Array>()
  const bundles: Bundle[] = []
  const states = [...(options.assembleStates ?? ['ok'])]
  const deploys = new Map<string, Record<string, unknown>[]>()
  const envelopes: {
    projectId: string
    auth: string | null
    header: Record<string, unknown>
    item: Record<string, unknown>
    event: Record<string, unknown>
  }[] = []
  const envelopeResponses = [...(options.envelopeResponses ?? [])]
  const releases = new Map<string, Record<string, unknown> & { dateReleased: string | null }>()
  const deviceSteps = [...(options.device?.steps ?? ['pending', 'approved'])]
  const revoked = new Set<string>()

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const recorded: RecordedRequest = {
        method: request.method,
        path: url.pathname,
        query: url.search.slice(1),
        authorization: request.headers.get('authorization'),
      }
      requests.push(recorded)
      if (options.failWith) {
        return Response.json(
          { detail: options.failWith.detail },
          { status: options.failWith.status },
        )
      }
      if (options.serverErrors?.includes(url.pathname)) {
        return Response.json({ code: 'internal_error' }, { status: 500 })
      }
      const issueRoute =
        /^\/api\/v1\/organizations\/acme\/issues\/(\d+)\/(ai-prompt|events)(?:\/([^/]+)\/request)?$/.exec(
          url.pathname,
        )
      if (issueRoute) {
        if (options.issuesStatus) {
          return Response.json(
            { code: 'forbidden', message: 'Forbidden' },
            { status: options.issuesStatus },
          )
        }
        const issue = options.issues?.[Number(issueRoute[1])]
        if (!issue) return notFound('issue_not_found')
        if (issueRoute[2] === 'ai-prompt') return Response.json({ prompt: issue.prompt ?? '' })
        if (!issueRoute[3]) {
          return Response.json({
            events: (issue.events ?? []).map((id) => ({ id })),
            nextCursor: null,
          })
        }
        const event = issueRoute[3]
        if (!(issue.events ?? []).includes(event)) return notFound('event_not_found')
        return Response.json({ request: issue.requests?.[event] ?? null })
      }
      const issueOnly = /^\/api\/v1\/organizations\/acme\/issues\/(\d+)$/.exec(url.pathname)
      if (issueOnly) {
        if (options.issuesStatus) {
          return Response.json(
            { code: 'forbidden', message: 'Forbidden' },
            { status: options.issuesStatus },
          )
        }
        const issue = options.issues?.[Number(issueOnly[1])]
        if (!issue) return notFound('issue_not_found')
        return Response.json({
          issue: {
            id: Number(issueOnly[1]),
            project: { slug: 'project' in issue ? issue.project : 'web' },
          },
        })
      }
      const eventJson =
        /^\/api\/v1\/organizations\/acme\/projects\/([^/]+)\/events\/([^/]+)\/json$/.exec(
          url.pathname,
        )
      if (eventJson) {
        if (options.issuesStatus) {
          return Response.json(
            { code: 'forbidden', message: 'Forbidden' },
            { status: options.issuesStatus },
          )
        }
        if (eventJson[1] !== 'web') return notFound('project_not_found')
        const payload = options.eventPayloads?.[eventJson[2] as string]
        if (payload === undefined) return notFound('event_not_found')
        if (typeof payload === 'object' && 'expired' in payload) return notFound('payload_expired')
        return new Response(payload, { headers: { 'content-type': 'application/json' } })
      }
      const packagesRoute =
        /^\/api\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/releases\/([^/]+)\/packages$/.exec(
          url.pathname,
        )
      if (packagesRoute && request.method === 'PUT') {
        const body = (await request.json()) as {
          packages: { ecosystem: string; name: string; version: string }[]
        }
        recorded.json = body
        if (
          options.refuseProvenance &&
          body.packages.some((p) => 'direct' in p || 'via' in p || 'path' in p)
        ) {
          return Response.json(
            { errors: [{ field: 'packages.0.direct', message: 'Unrecognized key' }] },
            { status: 422 },
          )
        }
        const version = decodeURIComponent(packagesRoute[3] as string)
        const releaseCreated = !releases.has(version)
        if (releaseCreated) releases.set(version, { version, dateReleased: null })
        const unique = new Set(body.packages.map((p) => `${p.ecosystem}\0${p.name}\0${p.version}`))
        return Response.json({ version, packages: unique.size, releaseCreated })
      }
      const releaseCheck =
        /^(?:\/errilo)?\/api\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/release-check$/.exec(
          url.pathname,
        )
      if (releaseCheck) {
        const { status = 200, body } = options.releaseCheck ?? {}
        if (typeof body === 'string') return new Response(body, { status })
        if (status !== 200) return Response.json(body ?? { code: 'error' }, { status })
        const now = new Date().toISOString()
        return Response.json({
          project: { slug: decodeURIComponent(releaseCheck[2] as string), name: 'Web' },
          version: url.searchParams.get('version'),
          environment: url.searchParams.get('environment'),
          since: url.searchParams.get('since'),
          until: now,
          verdict: 'ok',
          reasons: [],
          newIssues: { total: 0, items: [] },
          regressedIssues: { total: 0, items: [] },
          events: { count: 40, perMinute: 4, previous: null, ratio: null },
          thresholds: { degradedRatio: 2, minEvents: 10 },
          ...body,
        })
      }
      const symbolication =
        /^\/api\/v1\/organizations\/acme\/projects\/web\/events\/([^/]+)\/symbolication$/.exec(
          url.pathname,
        )
      if (symbolication) {
        if (options.issuesStatus) {
          return Response.json(
            { code: 'forbidden', message: 'Forbidden' },
            { status: options.issuesStatus },
          )
        }
        const diagnosis = options.symbolication?.[symbolication[1] as string]
        return diagnosis ? Response.json(diagnosis) : notFound('event_not_found')
      }
      if (request.method === 'POST' && url.pathname.startsWith('/oauth/')) {
        const form = Object.fromEntries(new URLSearchParams(await request.text()))
        recorded.json = form
        if (url.pathname === '/oauth/device_authorization') {
          return Response.json({
            device_code: 'errilo_odc_DEVICE_CODE_SECRET',
            user_code: 'BCDF-GHJK',
            verification_uri: options.device?.verificationUri ?? `${url.origin}/device`,
            verification_uri_complete: `${url.origin}/device?code=BCDFGHJK`,
            expires_in: 600,
            interval: 5,
          })
        }
        if (url.pathname === '/oauth/token') {
          const step = deviceSteps.length > 1 ? deviceSteps.shift() : deviceSteps[0]
          if (step === 'approved') {
            return Response.json({
              access_token: options.device?.token ?? 'errilo_device.TOKEN_FROM_LOGIN',
              token_type: 'Bearer',
              scope: form.scope ?? '',
            })
          }
          if (step === 'throttled') {
            return Response.json(
              { error: 'slow_down' },
              { status: 429, headers: { 'retry-after': '7' } },
            )
          }
          const error = {
            pending: 'authorization_pending',
            slow_down: 'slow_down',
            denied: 'access_denied',
            expired: 'expired_token',
          }[step as 'pending']
          return Response.json({ error }, { status: 400 })
        }
        if (url.pathname === '/oauth/revoke') {
          const status = options.device?.revokeStatus ?? 200
          if (status === 200 && form.token) revoked.add(form.token)
          return new Response(null, { status })
        }
      }
      if (url.pathname === '/api/v1/meta') {
        return options.notErrilo
          ? new Response('Not found', { status: 404 })
          : Response.json({ name: 'errilo', role: 'api' })
      }
      if (url.pathname === '/api/v1/auth/me') {
        const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
        return options.rejectToken || revoked.has(bearer)
          ? Response.json({ code: 'unauthorized' }, { status: 401 })
          : Response.json({ id: '00000000-0000-4000-8000-000000000000', email: 'ada@example.com' })
      }
      if (/^\/api\/v1\/organizations\/[^/]+\/projects$/.test(url.pathname)) {
        const projects = options.projects ?? ['web']
        return typeof projects === 'number'
          ? Response.json({ code: 'forbidden' }, { status: projects })
          : Response.json({ projects: projects.map((slug, index) => ({ id: index + 1, slug })) })
      }
      if (
        options.organizationStatus &&
        url.pathname.endsWith('/chunk-upload/') &&
        request.method === 'GET'
      ) {
        return Response.json(
          { detail: options.organizationStatus === 404 ? 'Organization not found' : 'Forbidden' },
          { status: options.organizationStatus },
        )
      }
      if (url.pathname.endsWith('/chunk-upload/') && request.method === 'GET') {
        return Response.json({
          url: options.chunkUploadUrl ?? `${url.origin}${url.pathname}`,
          chunkSize: options.chunkSize ?? 8 * 1024 * 1024,
          chunksPerRequest: options.chunksPerRequest ?? 16,
          maxRequestSize: 32 * 1024 * 1024,
          concurrency: 4,
          hashAlgorithm: 'sha1',
          compression: options.compression ?? ['gzip'],
          accept: ['artifact_bundles', 'release_files'],
        })
      }
      if (url.pathname.endsWith('/chunk-upload/') && request.method === 'POST') {
        const form = await request.formData()
        recorded.parts = []
        for (const [field, value] of form) {
          if (typeof value === 'string') continue
          const raw = new Uint8Array(await value.arrayBuffer())
          const data = field === 'file_gzip' ? new Uint8Array(gunzipSync(raw)) : raw
          if (createHash('sha1').update(data).digest('hex') !== value.name) {
            return Response.json({ detail: 'checksum mismatch' }, { status: 400 })
          }
          chunks.set(value.name, data)
          recorded.parts.push({ field, name: value.name })
        }
        return Response.json({})
      }
      if (url.pathname.endsWith('/artifactbundle/assemble/')) {
        const body = (await request.json()) as { checksum: string; chunks: string[] }
        recorded.json = body
        const missing = body.chunks.filter((sha1) => !chunks.has(sha1))
        if (missing.length > 0) return Response.json({ state: 'not_found', missingChunks: missing })
        const state = (states.length > 1 ? states.shift() : states[0]) as string
        if (state === 'ok' && !bundles.some((bundle) => bundle.checksum === body.checksum)) {
          const zip = Buffer.concat(body.chunks.map((sha1) => chunks.get(sha1) as Uint8Array))
          const entries = unzipSync(new Uint8Array(zip))
          const files = Object.fromEntries(
            Object.entries(entries).map(([name, data]) => [name, strFromU8(data)]),
          )
          bundles.push({
            checksum: body.checksum,
            manifest: JSON.parse(files['manifest.json'] as string),
            files,
          } as Bundle)
        }
        return Response.json({
          state,
          missingChunks: [],
          detail: state === 'error' ? 'bundle_invalid_manifest' : null,
        })
      }
      const envelope = /^\/api\/(\d+)\/envelope\/$/.exec(url.pathname)
      if (envelope && request.method === 'POST') {
        const [header, item, payload] = (await request.text()).split('\n')
        envelopes.push({
          projectId: envelope[1] as string,
          auth: request.headers.get('x-sentry-auth'),
          header: JSON.parse(header as string),
          item: JSON.parse(item as string),
          event: JSON.parse(payload as string),
        })
        const next = envelopeResponses.shift()
        if (next) {
          const headers: Record<string, string> = {}
          if (next.retryAfter !== undefined) headers['retry-after'] = String(next.retryAfter)
          if (next.rateLimits) headers['x-sentry-rate-limits'] = next.rateLimits
          return Response.json(
            { code: next.error, message: `refused: ${next.error}` },
            { status: next.status, headers },
          )
        }
        return Response.json({
          id: (JSON.parse(payload as string) as { event_id: string }).event_id,
        })
      }
      const deploysPath = /^\/api\/0\/organizations\/[^/]+\/releases\/([^/]+)\/deploys\/$/.exec(
        url.pathname,
      )
      if (deploysPath) {
        const version = decodeURIComponent(deploysPath[1] as string)
        if (!releases.has(version)) {
          return Response.json({ detail: 'Release not found' }, { status: 404 })
        }
        const list = deploys.get(version) ?? []
        if (request.method === 'POST') {
          const body = (await request.json()) as Record<string, unknown>
          recorded.json = body
          const created = {
            id: String(list.length + 1),
            environment: body.environment,
            name: body.name ?? null,
            url: body.url ?? null,
            dateStarted: body.dateStarted ?? null,
            dateFinished: body.dateFinished ?? '2026-12-05T12:00:00.000Z',
          }
          deploys.set(version, [created, ...list])
          return Response.json(created, { status: 201 })
        }
        return Response.json(list)
      }
      if (url.pathname.endsWith('/previous-with-commits/')) {
        return Response.json(options.previousRelease ?? {})
      }
      const release = /^\/api\/0\/organizations\/([^/]+)\/releases\/(?:([^/]+)\/)?$/.exec(
        url.pathname,
      )
      if (release) {
        const version = release[2] && decodeURIComponent(release[2])
        if (request.method === 'POST' && !version) {
          const body = (await request.json()) as { version: string; projects: string[] }
          recorded.json = body
          const existing = releases.get(body.version)
          if (existing) return Response.json(existing, { status: 208 })
          const created = {
            version: body.version,
            shortVersion: body.version,
            url: null,
            dateCreated: '2026-12-05T10:00:00.000Z',
            dateReleased: (body as { dateReleased?: string }).dateReleased ?? null,
            lastEvent: null,
            newGroups: 0,
            projects: body.projects.map((slug, index) => ({ id: index + 1, slug, name: slug })),
          }
          releases.set(body.version, created)
          return Response.json(created, { status: 201 })
        }
        const existing = version ? releases.get(version) : undefined
        if (!existing) return Response.json({ detail: 'Release not found' }, { status: 404 })
        if (request.method === 'PUT') {
          const body = (await request.json()) as { dateReleased?: string }
          recorded.json = body
          existing.dateReleased = body.dateReleased ?? new Date().toISOString()
        }
        return Response.json(existing)
      }
      return Response.json({ detail: 'not found' }, { status: 404 })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    bundles,
    chunks,
    releases,
    envelopes,
    revoked,
    stop: () => server.stop(true),
  }
}
