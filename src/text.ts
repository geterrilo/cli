/**
 * Control characters of a text from elsewhere (an event, a server answer), replaced before it
 * reaches a terminal: escape sequences could move the cursor, change the title or hide text. Tab,
 * line feed and carriage return are kept; the caller decides what a newline may do.
 */
export function replaceControls(text: string, replacement = '?'): string {
  // oxlint-disable-next-line no-control-regex -- finding them is the point.
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, replacement)
}

/**
 * A text from elsewhere on one line: control characters replaced, tabs and line breaks gone
 * (a space, or `lineBreak` for each line feed), cut at `max` characters with an ellipsis.
 */
export function oneLine(text: string, options: { max?: number; lineBreak?: string } = {}): string {
  const { max, lineBreak } = options
  const safe = replaceControls(text)
  const line =
    lineBreak === undefined
      ? safe.replace(/[\t\r\n]+/g, ' ')
      : safe.replaceAll('\r', '').replaceAll('\n', lineBreak).replaceAll('\t', ' ')
  return max !== undefined && line.length > max ? `${line.slice(0, max)}…` : line
}
