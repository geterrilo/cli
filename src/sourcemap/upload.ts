import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { CliError } from '../errors.ts'
import type { ErriloClient } from '../http.ts'
import type { Logger } from '../logger.ts'

export interface ChunkUploadOptions {
  url: string
  chunkSize: number
  chunksPerRequest: number
  maxRequestSize: number
  concurrency: number
  compression?: string[]
  accept?: string[]
}

type AssembleState = 'ok' | 'error' | 'not_found' | 'created' | 'assembling'

interface AssembleResponse {
  state: AssembleState
  missingChunks?: string[]
  detail?: string | null
}

export interface UploadOptions {
  org: string
  project: string
  release?: string | undefined
  dist?: string | undefined
  /** Seconds to wait for the server to process the bundle; 0 = no limit; undefined = no wait. */
  waitSeconds?: number | undefined
  /** Delay between two checks while waiting. */
  pollIntervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

export type UploadResult =
  /** Processed by Errilo: the debug IDs are indexed. */
  | { state: 'ok'; checksum: string }
  /** Accepted by Errilo, still being processed (no wait asked). */
  | { state: 'accepted'; checksum: string }

const sha1 = (data: Uint8Array) => createHash('sha1').update(data).digest('hex')

/**
 * Sends an artifact bundle with Errilo's chunk upload, as Sentry CLI v4 does: options, a first
 * assemble call that lists the missing chunks, the chunks, a second assemble call, then an
 * optional wait until the bundle is processed.
 */
export async function uploadBundle(
  client: ErriloClient,
  logger: Logger,
  zip: Uint8Array,
  options: UploadOptions,
): Promise<UploadResult> {
  const organization = `api/0/organizations/${encodeURIComponent(options.org)}`
  const chunkOptions = await client.json<ChunkUploadOptions>('GET', `${organization}/chunk-upload/`)
  if (chunkOptions.accept && !chunkOptions.accept.includes('artifact_bundles')) {
    throw new CliError('this Errilo does not accept artifact bundles')
  }
  const chunkSize = positive(chunkOptions.chunkSize, 8 * 1024 * 1024)
  const chunks: { sha1: string; data: Uint8Array }[] = []
  for (let offset = 0; offset < zip.length; offset += chunkSize) {
    const data = zip.subarray(offset, offset + chunkSize)
    chunks.push({ sha1: sha1(data), data })
  }
  const checksum = sha1(zip)
  logger.debug(`bundle ${checksum}: ${zip.length} bytes, ${chunks.length} chunk(s)`)

  const body: Record<string, unknown> = {
    checksum,
    chunks: chunks.map((chunk) => chunk.sha1),
    projects: [options.project],
  }
  if (options.release) body.version = options.release
  if (options.dist) body.dist = options.dist
  const assemble = () =>
    client.json<AssembleResponse>('POST', `${organization}/artifactbundle/assemble/`, body)

  let response = await assemble()
  if (response.state === 'not_found') {
    const missing = new Set(response.missingChunks ?? [])
    await uploadChunks(
      client,
      chunkOptions,
      chunks.filter((chunk) => missing.has(chunk.sha1)),
    )
    response = await assemble()
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const interval = options.pollIntervalMs ?? 1000
  const deadline =
    options.waitSeconds === undefined || options.waitSeconds === 0
      ? Number.POSITIVE_INFINITY
      : Date.now() + options.waitSeconds * 1000
  while (true) {
    if (response.state === 'ok') return { state: 'ok', checksum }
    if (response.state === 'error') {
      throw new CliError(
        `Errilo could not process the bundle: ${response.detail ?? 'unknown error'}`,
      )
    }
    if (response.state === 'not_found') {
      throw new CliError('Errilo is still missing chunks after the upload; try again')
    }
    if (options.waitSeconds === undefined) return { state: 'accepted', checksum }
    if (Date.now() >= deadline) {
      throw new CliError(
        `Errilo did not finish processing the bundle within ${options.waitSeconds} s (state: ${response.state})`,
      )
    }
    await sleep(interval)
    response = await assemble()
  }
}

async function uploadChunks(
  client: ErriloClient,
  options: ChunkUploadOptions,
  chunks: readonly { sha1: string; data: Uint8Array }[],
): Promise<void> {
  const gzip = options.compression?.includes('gzip') ?? false
  const prepared = chunks.map((chunk) => ({
    sha1: chunk.sha1,
    body: gzip ? new Uint8Array(gzipSync(chunk.data)) : chunk.data,
  }))
  const perRequest = positive(options.chunksPerRequest, 16)
  const maxRequestSize = positive(options.maxRequestSize, 32 * 1024 * 1024)
  const batches: (typeof prepared)[] = []
  let batch: typeof prepared = []
  let size = 0
  for (const chunk of prepared) {
    if (
      batch.length > 0 &&
      (batch.length >= perRequest || size + chunk.body.length > maxRequestSize)
    ) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(chunk)
    size += chunk.body.length
  }
  if (batch.length > 0) batches.push(batch)

  const send = async (group: typeof prepared) => {
    const form = new FormData()
    for (const chunk of group) {
      form.append(gzip ? 'file_gzip' : 'file', new Blob([chunk.body]), chunk.sha1)
    }
    await client.request(options.url, { method: 'POST', body: form })
  }
  const concurrency = positive(options.concurrency, 1)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (next < batches.length) {
      const group = batches[next++] as typeof prepared
      await send(group)
    }
  })
  await Promise.all(workers)
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}
