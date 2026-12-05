/**
 * Control characters of a text from elsewhere (an event, a server answer), replaced before it
 * reaches a terminal: escape sequences could move the cursor, change the title or hide text. Tab,
 * line feed and carriage return are kept; the caller decides what a newline may do.
 */
export function replaceControls(text: string, replacement = '?'): string {
  // oxlint-disable-next-line no-control-regex -- finding them is the point.
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, replacement)
}
