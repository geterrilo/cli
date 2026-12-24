import {
  deterministicDebugId,
  isDebugId,
  REGISTRY_GLOBAL,
  readDebugIdComment,
  registrationSnippet,
} from './debug-id.ts'
import { releaseSnippet, replaceReleaseSnippet } from './release.ts'

export type InjectResult =
  | { status: 'injected'; debugId: string; code: string; map: string }
  | { status: 'unchanged'; debugId: string }
  | { status: 'skipped'; reason: string }

/**
 * Injects a debug ID into a JavaScript file and its source map. Pure: takes both texts and
 * returns the new ones.
 *
 * - The ID is the one already in the file (`//# debugId=`) or its map (`debugId`, `debug_id`),
 *   or else a deterministic one computed from both texts.
 * - The runtime registration snippet goes on a new line 1 (line 2 after a shebang); the map's
 *   `mappings` get an empty line at the same place, so no position moves.
 * - `//# debugId=` goes at the end of the file, the map gets `debug_id` and `debugId`.
 * - A file that already registers its ID and carries the comment is not modified again.
 * - A file whose ID is known but not registered (emitted by a bundler) gets the snippet.
 * - With `release`, the file also gives this release to the SDK (`release.ts`): the name replaces
 *   the one of an earlier injection, else its snippet goes on the new line too. The debug ID never
 *   depends on it.
 */
export function injectDebugId(code: string, mapText: string, release?: string): InjectResult {
  let map: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(mapText)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'skipped', reason: 'source map is not a JSON object' }
    }
    map = parsed as Record<string, unknown>
  } catch {
    return { status: 'skipped', reason: 'source map is not valid JSON' }
  }
  if ('sections' in map)
    return { status: 'skipped', reason: 'indexed source maps are not supported' }
  if (typeof map.mappings !== 'string')
    return { status: 'skipped', reason: 'source map has no mappings' }

  const commentId = readDebugIdComment(code)
  const mapId = [map.debugId, map.debug_id].find(isDebugId)?.toLowerCase()
  const debugId = commentId ?? mapId ?? deterministicDebugId(code, mapText)
  const registered = registersDebugId(code, debugId)
  const newline = code.includes('\r\n') ? '\r\n' : '\n'
  const renamed = release === undefined ? undefined : replaceReleaseSnippet(code, release)
  let newCode = renamed ?? code
  let mappings = map.mappings

  const snippets =
    (release !== undefined && renamed === undefined ? releaseSnippet(release) : '') +
    (registered ? '' : registrationSnippet(debugId))
  if (snippets !== '') {
    const shebang = code.startsWith('#!')
    if (shebang && !newCode.includes('\n')) newCode += newline
    // By position, never by splitting on `newline`: a file may mix both line endings.
    const at = shebang ? newCode.indexOf('\n') + 1 : 0
    const rest = newCode.slice(at)
    const directives = leadingDirectives(rest.split(/\r?\n/, 1)[0] ?? '')
    newCode = `${newCode.slice(0, at)}${directives}${snippets}${newline}${rest}`
    mappings = insertEmptyLine(mappings, shebang ? 1 : 0)
  }

  if (!commentId) {
    newCode = `${newCode}${newline}//# debugId=${debugId}${newline}`
  }

  const newMap: Record<string, unknown> = { ...map, mappings }
  if (!isDebugId(map.debug_id)) newMap.debug_id = debugId
  if (!isDebugId(map.debugId)) newMap.debugId = debugId

  const mapChanged =
    mappings !== map.mappings || !isDebugId(map.debug_id) || !isDebugId(map.debugId)
  if (newCode === code && !mapChanged) return { status: 'unchanged', debugId }

  const trailing = mapText.endsWith('\n') ? '\n' : ''
  return {
    status: 'injected',
    debugId,
    code: newCode,
    map: mapChanged ? `${JSON.stringify(newMap)}${trailing}` : mapText,
  }
}

/**
 * Whether the file already registers this ID at runtime: it uses the registry global and holds
 * the ID as a string literal. The global alone is not enough: a bundle that contains the Sentry
 * SDK reads it.
 */
function registersDebugId(code: string, debugId: string): boolean {
  if (!code.includes(REGISTRY_GLOBAL)) return false
  const lower = code.toLowerCase()
  return lower.includes(`"${debugId}"`) || lower.includes(`'${debugId}'`)
}

/**
 * Directives that open a line (`"use strict";`), repeated at the start of the snippet's line so
 * that the file keeps its strict mode once the snippet comes first. The original line keeps them
 * too: a string expression that is no longer a directive is harmless.
 */
function leadingDirectives(line: string): string {
  const match = /^(?:\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*;)+/.exec(line)
  if (match) return match[0].trim()
  const whole = /^\s*("[^"\\\n]*"|'[^'\\\n]*')\s*$/.exec(line)
  return whole ? `${whole[1]};` : ''
}

/** Inserts an empty generated line in VLQ mappings: positions after it move down one line. */
export function insertEmptyLine(mappings: string, line: number): string {
  const groups = mappings.split(';')
  while (groups.length < line) groups.push('')
  groups.splice(line, 0, '')
  return groups.join(';')
}
