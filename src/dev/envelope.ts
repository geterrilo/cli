import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'

/** Largest body accepted once decompressed: beyond, a body is refused (zip bomb). */
export const MAX_BODY_BYTES = 20 * 1024 * 1024

export interface EnvelopeItem {
  type: string
  payload: Uint8Array
}

/** Decompresses a request body as its `Content-Encoding` says (gzip, deflate, br). */
export function decodeBody(body: Uint8Array, encoding: string | null): Uint8Array {
  const options = { maxOutputLength: MAX_BODY_BYTES }
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case '':
    case 'identity':
      return body
    case 'gzip':
      return new Uint8Array(gunzipSync(body, options))
    case 'deflate':
      return new Uint8Array(inflateSync(body, options))
    case 'br':
      return new Uint8Array(brotliDecompressSync(body, options))
    default:
      throw new Error(`unsupported content encoding '${encoding}'`)
  }
}

const NEWLINE = 0x0a
const decoder = new TextDecoder()

/** An event (JSON object) from an envelope item or a `store` body. */
export function parseEvent(bytes: Uint8Array): Record<string, unknown> {
  const value: unknown = JSON.parse(decoder.decode(bytes))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('the event is not a JSON object')
  }
  return value as Record<string, unknown>
}

/** The next line of `bytes` from `start`, without its `\n`, and where the following one starts. */
function readLine(bytes: Uint8Array, start: number): { line: string; next: number } {
  const end = bytes.indexOf(NEWLINE, start)
  const stop = end === -1 ? bytes.length : end
  return { line: decoder.decode(bytes.subarray(start, stop)), next: stop + 1 }
}

/**
 * The items of a Sentry envelope: a header line, then for each item a header line (`type`, and
 * `length` in bytes when the payload may hold newlines) followed by its payload.
 */
export function parseEnvelope(bytes: Uint8Array): EnvelopeItem[] {
  const items: EnvelopeItem[] = []
  let position = readLine(bytes, 0).next
  while (position < bytes.length) {
    const header = readLine(bytes, position)
    position = header.next
    if (header.line.trim() === '') continue
    const { type, length } = JSON.parse(header.line) as { type?: unknown; length?: unknown }
    let payload: Uint8Array
    if (typeof length === 'number' && Number.isInteger(length) && length >= 0) {
      if (position + length > bytes.length) throw new Error('truncated envelope item')
      payload = bytes.subarray(position, position + length)
      position += length
      if (bytes[position] === NEWLINE) position++
    } else {
      const line = readLine(bytes, position)
      payload = bytes.subarray(position, line.next - 1)
      position = line.next
    }
    items.push({ type: typeof type === 'string' ? type : 'unknown', payload })
  }
  return items
}
