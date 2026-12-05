/** A stack frame in the Sentry event format. */
export interface Frame {
  function?: string
  filename: string
  abs_path: string
  lineno?: number
  colno?: number
  in_app: boolean
}

export interface ParsedStack {
  type: string
  value: string
  /** Oldest call first, as in a Sentry event. */
  frames: Frame[]
}

/** `    at fn (file:12:5)`, `    at file:12:5`, `    at async fn (file:12:5)`. */
const V8_FRAME =
  /^\s*at (?:(?:async |new )?(.+?) \((.+?)(?::(\d+))?(?::(\d+))?\)|(.+?)(?::(\d+))?(?::(\d+))?)\s*$/

const MAX_FRAMES = 100

/**
 * Parses a V8 (Node.js) stack trace: `TypeError: message` then `at ...` lines. A stack trace with no
 * frame still gives its type and message.
 */
export function parseStack(stack: string): ParsedStack | undefined {
  const lines = stack.split(/\r?\n/)
  const firstFrame = lines.findIndex((line) => /^\s*at /.test(line))
  const header = (firstFrame === -1 ? lines : lines.slice(0, firstFrame)).join('\n').trim()
  if (header === '' && firstFrame === -1) return undefined
  const match = /^([\w$.]*(?:Error|Exception|Rejection)[\w$.]*|[A-Z][\w$.]*):\s?([\s\S]*)$/.exec(
    header,
  )
  const type = match?.[1] ?? 'Error'
  const value = match ? (match[2] ?? '') : header

  const frames: Frame[] = []
  for (const line of firstFrame === -1 ? [] : lines.slice(firstFrame)) {
    const parsed = V8_FRAME.exec(line)
    if (!parsed) continue
    const fn = parsed[1]
    const file = parsed[2] ?? parsed[5] ?? '<unknown>'
    const lineno = parsed[3] ?? parsed[6]
    const colno = parsed[4] ?? parsed[7]
    const frame: Frame = {
      filename: file,
      abs_path: file,
      in_app: !file.includes('node_modules') && !file.startsWith('node:') && file !== 'native',
    }
    if (fn) frame.function = fn
    if (lineno) frame.lineno = Number(lineno)
    if (colno) frame.colno = Number(colno)
    frames.push(frame)
    if (frames.length >= MAX_FRAMES) break
  }
  return { type, value, frames: frames.toReversed() }
}
