import {
  decodeBody,
  type EnvelopeItem,
  MAX_BODY_BYTES,
  parseEnvelope,
  parseEvent,
} from '../dev/envelope.ts'
import { clean, type Json } from '../dev/render.ts'
import { CliError } from '../errors.ts'

export interface ScrubItem {
  type: 'event' | 'feedback'
  payload: Json
}

export interface ScrubInput {
  items: ScrubItem[]
  /** Types of the other items of an envelope, in order. */
  others: string[]
}

const startsWith = (bytes: Uint8Array, ...start: number[]) =>
  start.every((byte, index) => bytes[index] === byte)

/**
 * The bytes of a file as UTF-8, without byte order mark: gzip (a captured request) is decompressed,
 * and UTF-16 is what `>` writes in Windows PowerShell.
 */
function normalize(bytes: Uint8Array): Uint8Array {
  const plain = startsWith(bytes, 0x1f, 0x8b) ? decodeBody(bytes, 'gzip') : bytes
  if (startsWith(plain, 0xff, 0xfe)) {
    return new TextEncoder().encode(new TextDecoder('utf-16le').decode(plain))
  }
  return startsWith(plain, 0xef, 0xbb, 0xbf) ? plain.subarray(3) : plain
}

/** The JSON object of these bytes, if it is one. */
function parseObject(bytes: Uint8Array): Json | undefined {
  try {
    return parseEvent(bytes)
  } catch {
    return undefined
  }
}

/** A feedback without its envelope says so itself; anything else is scrubbed as an event. */
const typeOf = (payload: Json): ScrubItem['type'] =>
  payload.type === 'feedback' ? 'feedback' : 'event'

/** The events and feedback of a file: the JSON of one of them, or a Sentry envelope. */
export function readScrubInput(file: Uint8Array, name: string): ScrubInput {
  const invalid = (reason: string) => new CliError(`${name}: ${reason}`)
  if (file.length > MAX_BODY_BYTES) throw invalid('larger than 20 MiB, Errilo refuses it')
  let bytes: Uint8Array
  try {
    bytes = normalize(file)
  } catch {
    throw invalid('the gzip content cannot be read, or is larger than 20 MiB')
  }
  const json = parseObject(bytes)
  if (json?.type === 'transaction') {
    throw invalid('a transaction: this command covers events and feedback')
  }
  if (json) return { items: [{ type: typeOf(json), payload: json }], others: [] }

  // An envelope starts with a JSON header, even when it is empty (`{}`).
  const notReadable = 'not the JSON of an event (an object), nor a Sentry envelope'
  const newline = bytes.indexOf(0x0a)
  if (newline === -1 || !parseObject(bytes.subarray(0, newline))) throw invalid(notReadable)
  let envelope: EnvelopeItem[]
  try {
    envelope = parseEnvelope(bytes)
  } catch {
    throw invalid(notReadable)
  }
  const items: ScrubItem[] = []
  const others: string[] = []
  for (const { type, payload } of envelope) {
    if (type !== 'event' && type !== 'feedback') {
      others.push(type)
      continue
    }
    const value = parseObject(payload)
    if (!value) throw invalid(`the ${type} of the envelope is not a JSON object`)
    items.push({ type, payload: value })
  }
  if (items.length === 0) {
    const found =
      others.length > 0 ? `, only: ${others.map((type) => clean(type, 40)).join(', ')}` : ''
    throw invalid(`no event nor feedback in this envelope${found}`)
  }
  return { items, others }
}
