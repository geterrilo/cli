import { oneLine } from '../text.ts'
import type { LocalSourceMaps, OriginalPosition } from './symbolicate.ts'

export type Json = Record<string, unknown>

interface Frame {
  function?: string
  filename?: string
  abs_path?: string
  lineno?: number
  colno?: number
  in_app?: boolean
}

interface ExceptionValue {
  type?: string
  value?: string
  stacktrace?: { frames?: Frame[] }
}

/** Frames shown per exception; the others are counted. */
const MAX_FRAMES = 15
const MAX_BREADCRUMBS = 10
/** Longest text shown for one value: events come from the app, they can be anything. */
const MAX_TEXT = 500

/**
 * Text from an event, made safe for a terminal: control characters (escape sequences that could
 * move the cursor, change the title or hide text) are replaced, newlines shown as ⏎, and long
 * values are cut.
 */
export function clean(value: unknown, max = MAX_TEXT): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)
  return oneLine(text ?? '', { max, lineBreak: ' ⏎ ' })
}

function timeOf(timestamp: unknown): string {
  const date =
    typeof timestamp === 'number'
      ? new Date(timestamp * 1000)
      : typeof timestamp === 'string'
        ? new Date(timestamp)
        : new Date()
  return Number.isNaN(date.getTime()) ? '--:--:--' : date.toTimeString().slice(0, 8)
}

export const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])

/** A JSON object: not null, not an array. */
export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function messageOf(event: Json): string | undefined {
  const message = event.message ?? (event.logentry as Json | undefined)
  if (typeof message === 'string') return message
  if (message && typeof message === 'object') {
    const { formatted, message: raw } = message as Json
    if (typeof formatted === 'string') return formatted
    if (typeof raw === 'string') return raw
  }
  return undefined
}

/** `code_file` → `debug_id` of the source maps the SDK knows (debug IDs). */
function debugIdsOf(event: Json): Map<string, string> {
  const images = asArray<Json>((event.debug_meta as Json | undefined)?.images)
  return new Map(
    images
      .filter((image) => typeof image.code_file === 'string' && typeof image.debug_id === 'string')
      .map((image) => [image.code_file as string, (image.debug_id as string).toLowerCase()]),
  )
}

/** A frame and, when a local source map covers it, its original position. */
interface MappedFrame {
  frame: Frame
  original: OriginalPosition | undefined
}

function mapFrame(
  frame: Frame,
  maps: LocalSourceMaps | undefined,
  debugIds: Map<string, string>,
): MappedFrame {
  const file = frame.abs_path ?? frame.filename
  const original =
    maps && typeof file === 'string' && frame.lineno && frame.colno
      ? maps.lookup(file, frame.lineno, frame.colno, debugIds.get(file))
      : undefined
  return { frame, original }
}

/**
 * `calledAs`: the original name of the token at the call site, in the calling frame. In a
 * minified bundle, it is the source name of the function this frame runs in.
 */
function renderFrame({ frame, original }: MappedFrame, calledAs: string | undefined): string {
  const fn = clean((original && calledAs) ?? frame.function ?? '<anonymous>', 120)
  if (original) {
    return `    at ${fn} (${clean(original.source, 200)}:${original.line}:${original.column})`
  }
  const where = [frame.filename ?? frame.abs_path ?? '?', frame.lineno, frame.colno]
    .filter((part) => part !== undefined)
    .join(':')
  return `    at ${fn} (${clean(where, 200)})`
}

/**
 * Newest call first, like a Node.js stack trace; dependencies are folded when the app has frames.
 * Without `maps`, the frames are shown as they are. Entries that are not objects are ignored.
 */
export function renderFrames(
  rawFrames: readonly unknown[],
  maps: LocalSourceMaps | undefined,
  debugIds: Map<string, string> = new Map(),
): string[] {
  const frames = rawFrames.filter(isObject) as Frame[]
  // Oldest first, as the SDK sends them: frame i is called from frame i - 1.
  const mapped = frames.map((frame) => mapFrame(frame, maps, debugIds))
  const named = mapped.map((entry, index) => ({
    entry,
    line: renderFrame(entry, mapped[index - 1]?.original?.name),
  }))
  const newestFirst = named.toReversed()
  const hasApp = newestFirst.some(({ entry }) => entry.frame.in_app === true)
  const shown = (
    hasApp ? newestFirst.filter(({ entry }) => entry.frame.in_app === true) : newestFirst
  ).slice(0, MAX_FRAMES)
  const lines = shown.map(({ line }) => line)
  const hidden = frames.length - shown.length
  if (hidden > 0) {
    lines.push(
      `    … ${hidden} more frame${hidden === 1 ? '' : 's'}${hasApp ? ' (dependencies)' : ''}`,
    )
  }
  return lines
}

function renderBreadcrumbs(event: Json): string[] {
  const raw = event.breadcrumbs
  const crumbs = asArray<Json>(Array.isArray(raw) ? raw : (raw as Json | undefined)?.values)
  if (crumbs.length === 0) return []
  const last = crumbs.slice(-MAX_BREADCRUMBS)
  return [
    `  Breadcrumbs (last ${last.length} of ${crumbs.length}):`,
    ...last.map((crumb) => {
      const data = (crumb.data ?? {}) as Json
      const http =
        typeof data.method === 'string' || typeof data.url === 'string'
          ? `${data.method ?? ''} ${data.url ?? ''}${data.status_code ? ` [${data.status_code}]` : ''}`.trim()
          : undefined
      const text = crumb.message ?? http ?? ''
      return `    ${timeOf(crumb.timestamp)}  ${clean(crumb.category ?? crumb.type ?? 'default', 20).padEnd(12)} ${clean(text, 200)}`
    }),
  ]
}

/** One event, readable in a terminal: what happened, where, and what led to it. */
export function renderEvent(event: Json, maps: LocalSourceMaps): string {
  const exceptions = asArray<ExceptionValue>((event.exception as Json | undefined)?.values)
  const main = exceptions.at(-1)
  const debugIds = debugIdsOf(event)
  const meta = [
    clean(event.level ?? 'error', 20),
    clean(event.platform, 20),
    event.release ? `release ${clean(event.release, 100)}` : '',
    clean(event.environment, 50),
  ].filter(Boolean)
  const title = main
    ? `${clean(main.type ?? 'Error', 200)}${main.value ? `: ${clean(main.value)}` : ''}`
    : clean(messageOf(event) ?? '(no message)')
  const lines = [`── ${timeOf(event.timestamp)} · ${meta.join(' · ')}`, `✗ ${title}`]

  const message = messageOf(event)
  if (main && message && message !== main.value) lines.push(`  ${clean(message)}`)
  const request = event.request as Json | undefined
  if (request?.url)
    lines.push(`  ${clean(request.method ?? '', 10)} ${clean(request.url, 300)}`.trimEnd())
  if (event.transaction && !request?.url) lines.push(`  in ${clean(event.transaction, 200)}`)

  if (main) lines.push(...renderFrames(asArray<Frame>(main.stacktrace?.frames), maps, debugIds))
  // The exceptions it was raised from, newest first.
  for (const cause of exceptions.slice(0, -1).toReversed()) {
    lines.push(
      `  from ${clean(cause.type ?? 'Error', 200)}${cause.value ? `: ${clean(cause.value)}` : ''}`,
    )
  }
  lines.push(...renderBreadcrumbs(event))
  return `${lines.join('\n')}\n\n`
}
