import { createHash } from 'node:crypto'

/** Debug ID comment of the TC39 proposal (ecma426, proposals/debug-id.md). */
const DEBUG_ID_COMMENT =
  /^\/\/# debugId=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*$/m

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Global read by the Sentry JavaScript SDKs to find the debug ID of a file from a stack trace. */
export const REGISTRY_GLOBAL = '_sentryDebugIds'

/**
 * Deterministic debug ID: the same file and source map always get the same ID, so that
 * rebuilding identical files does not upload new ones. Formatted as a UUID version 5
 * (name-based), as the TC39 proposal recommends for deterministic IDs.
 */
export function deterministicDebugId(code: string, map: string): string {
  const hash = createHash('sha256').update(code).update('\0').update(map).digest()
  const bytes = hash.subarray(0, 16)
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function isDebugId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/** The debug ID of the last `//# debugId=` comment of a file. */
export function readDebugIdComment(code: string): string | undefined {
  let found: string | undefined
  for (const match of code.matchAll(new RegExp(DEBUG_ID_COMMENT, 'gm'))) found = match[1]
  return found?.toLowerCase()
}

/**
 * Registers the debug ID at runtime: `globalThis._sentryDebugIds[<stack of this file>] = <id>`.
 * The SDK parses the stack and maps the file of its last frame to the ID. Written for errilo-cli;
 * one line, ES5, never throws.
 */
export function registrationSnippet(debugId: string): string {
  return (
    ';(function(){try{' +
    "var r=typeof globalThis=='object'?globalThis:typeof self=='object'?self:" +
    "typeof window=='object'?window:typeof global=='object'?global:null;" +
    `var t=r&&new Error().stack;if(t){(r.${REGISTRY_GLOBAL}=r.${REGISTRY_GLOBAL}||{})[t]='${debugId}';}` +
    '}catch(_){}})();'
  )
}
