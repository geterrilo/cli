import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { type Zippable, zipSync } from 'fflate'
import { isDebugId, readDebugIdComment } from './debug-id.ts'
import type { FilePair } from './files.ts'

export const DEFAULT_URL_PREFIX = '~/'

/** Every entry has this date, so that the same files always give the same zip and checksum. */
const ZIP_DATE = new Date(1980, 0, 1)

export interface BundleOptions {
  org: string
  project: string
  release?: string | undefined
  dist?: string | undefined
  urlPrefix: string
  /** Stripped from the start of the file paths and of the map `sources`, first match wins. */
  stripPrefixes: readonly string[]
  /** Strip the longest directory prefix common to every file. */
  stripCommonPrefix: boolean
}

interface ManifestFile {
  url: string
  type: 'minified_source' | 'source_map'
  headers: Record<string, string>
}

export interface Bundle {
  zip: Uint8Array
  /** Number of JavaScript files and source maps in the bundle. */
  fileCount: number
  files: Record<string, ManifestFile>
}

/**
 * Builds an artifact bundle: a zip with `manifest.json` and each file under a path derived from
 * its URL (`~/assets/app.js` → `_/_/assets/app.js`), as Sentry CLI v4 builds it. Each file gets
 * a `debug-id` header when it has one, and a JavaScript file a `Sourcemap` header with the path
 * of its map, relative to it.
 */
export function buildBundle(pairs: readonly FilePair[], options: BundleOptions): Bundle {
  const common = options.stripCommonPrefix ? commonDirectory(pairs) : ''
  const strip = (path: string) => {
    if (common && path.startsWith(common)) return path.slice(common.length)
    const prefix = options.stripPrefixes.find((candidate) => path.startsWith(candidate))
    return prefix ? path.slice(prefix.length) : path
  }
  // Observed with Sentry CLI 4.2.0: `--strip-prefix` also strips the map `sources`,
  // `--strip-common-prefix` leaves them as they are.
  const prefixes = options.stripPrefixes

  const entries = new Map<string, { file: ManifestFile; data: Uint8Array }>()
  for (const { code, map } of pairs) {
    const codeText = readFileSync(code.path, 'utf8')
    const mapText = readFileSync(map.path, 'utf8')
    const codePath = strip(code.relativePath)
    const mapPath = strip(map.relativePath)
    const debugId = readDebugIdComment(codeText)
    const mapDebugId = readMapDebugId(mapText)

    const codeHeaders: Record<string, string> = {}
    if (debugId) codeHeaders['debug-id'] = debugId
    codeHeaders.Sourcemap = posix.relative(posix.dirname(codePath), mapPath)
    add(entries, codePath, options.urlPrefix, 'minified_source', codeHeaders, codeText)

    const mapHeaders: Record<string, string> = {}
    const id = mapDebugId ?? debugId
    if (id) mapHeaders['debug-id'] = id
    add(
      entries,
      mapPath,
      options.urlPrefix,
      'source_map',
      mapHeaders,
      stripSources(mapText, prefixes),
    )
  }

  const sorted = [...entries.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const files = Object.fromEntries(sorted.map(([path, { file }]) => [path, file]))
  const manifest: Record<string, unknown> = { org: options.org, project: options.project }
  if (options.release) manifest.release = options.release
  if (options.dist) manifest.dist = options.dist
  manifest.files = files

  const zippable: Zippable = {
    'manifest.json': [new TextEncoder().encode(JSON.stringify(manifest)), { mtime: ZIP_DATE }],
  }
  for (const [path, { data }] of sorted) zippable[path] = [data, { mtime: ZIP_DATE }]
  return { zip: zipSync(zippable, { level: 6 }), fileCount: sorted.length, files }
}

function add(
  entries: Map<string, { file: ManifestFile; data: Uint8Array }>,
  path: string,
  urlPrefix: string,
  type: ManifestFile['type'],
  headers: Record<string, string>,
  text: string,
): void {
  const url = joinUrl(urlPrefix, path)
  const entryPath = bundlePath(url)
  if (entries.has(entryPath)) return
  entries.set(entryPath, { file: { url, type, headers }, data: new TextEncoder().encode(text) })
}

/** `~/` + `assets/app.js`; a `/` is added when the prefix does not end with one. */
export function joinUrl(prefix: string, path: string): string {
  const base = prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`
  return `${base}${path}`
}

/**
 * Path of a file in the zip, from its URL: `~/a/b.js` → `_/_/a/b.js`,
 * `https://cdn.example.com/a/b.js` → `https/cdn.example.com/a/b.js`. Always a safe relative
 * path: no empty, `.` or `..` segment.
 */
export function bundlePath(url: string): string {
  let segments: string[]
  const absolute = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/i.exec(url)
  if (url.startsWith('~/')) segments = ['_', '_', ...url.slice(2).split('/')]
  else if (absolute) {
    segments = [
      absolute[1] as string,
      (absolute[2] as string) || '_',
      ...(absolute[3] as string).split('/'),
    ]
  } else segments = ['_', '_', ...url.split('/')]
  return segments
    .map((segment) => segment.replaceAll('\\', '_').replaceAll('\0', ''))
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/')
}

/** Longest directory (`a/b/`) that starts the path of every file. */
function commonDirectory(pairs: readonly FilePair[]): string {
  const paths = pairs.flatMap(({ code, map }) => [code.relativePath, map.relativePath])
  if (paths.length === 0) return ''
  let common = (paths[0] as string).split('/').slice(0, -1)
  for (const path of paths.slice(1)) {
    const directories = path.split('/').slice(0, -1)
    let length = 0
    while (length < common.length && common[length] === directories[length]) length++
    common = common.slice(0, length)
  }
  return common.length > 0 ? `${common.join('/')}/` : ''
}

function readMapDebugId(mapText: string): string | undefined {
  try {
    const map = JSON.parse(mapText) as Record<string, unknown>
    return [map.debugId, map.debug_id].find(isDebugId)?.toLowerCase()
  } catch {
    return undefined
  }
}

/** Strips the prefixes from the `sources` of a map (bundle copy only, the file on disk is untouched). */
function stripSources(mapText: string, prefixes: readonly string[]): string {
  if (prefixes.length === 0) return mapText
  let map: Record<string, unknown>
  try {
    map = JSON.parse(mapText) as Record<string, unknown>
  } catch {
    return mapText
  }
  if (!Array.isArray(map.sources)) return mapText
  let changed = false
  const sources = map.sources.map((source: unknown) => {
    if (typeof source !== 'string') return source
    const prefix = prefixes.find((candidate) => source.startsWith(candidate))
    if (!prefix) return source
    changed = true
    return source.slice(prefix.length)
  })
  return changed ? JSON.stringify({ ...map, sources }) : mapText
}
