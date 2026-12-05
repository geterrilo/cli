import { readFileSync } from 'node:fs'
import { decode, type SourceMapMappings } from '@jridgewell/sourcemap-codec'
import { DEFAULT_EXTENSIONS, scanDirectory } from '../sourcemap/files.ts'

export interface OriginalPosition {
  source: string
  line: number
  column: number
  name: string | undefined
}

interface LoadedMap {
  sources: string[]
  names: string[]
  mappings: SourceMapMappings
}

interface IndexedMap {
  /** JavaScript file, relative to its build directory, with `/`. */
  codePath: string
  mapPath: string
  debugId: string | undefined
}

/**
 * Finds the source maps of local build directories and maps a minified position back to the
 * source. Only reads files that the scan of these directories found (never through a link,
 * never outside them). The index is read again on each event, so that a rebuild is seen.
 */
export class LocalSourceMaps {
  readonly #directories: readonly string[]
  #index: IndexedMap[] = []
  readonly #maps = new Map<string, { mtime: number; map: LoadedMap | undefined }>()
  readonly #debugIds = new Map<string, { mtime: number; debugId: string | undefined }>()

  constructor(directories: readonly string[]) {
    this.#directories = directories
  }

  /** Scans the build directories again. */
  refresh(): void {
    const index: IndexedMap[] = []
    for (const directory of this.#directories) {
      let scan: ReturnType<typeof scanDirectory>
      try {
        scan = scanDirectory(directory, {
          extensions: DEFAULT_EXTENSIONS,
          ignore: ['node_modules/'],
          ignoreFiles: [],
        })
      } catch {
        continue
      }
      for (const pair of scan.pairs) {
        index.push({
          codePath: pair.code.relativePath,
          mapPath: pair.map.path,
          debugId: this.#debugIdOf(pair.map.path),
        })
      }
    }
    this.#index = index
  }

  /**
   * The original position of a frame: its source map is the one whose debug ID the event names
   * for this file, else the one of the build file whose path ends the frame's URL or path.
   */
  lookup(
    file: string,
    line: number,
    column: number,
    debugId: string | undefined,
  ): OriginalPosition | undefined {
    const entry =
      (debugId && this.#index.find((candidate) => candidate.debugId === debugId)) ||
      this.#index.find((candidate) => pathOf(file).endsWith(`/${candidate.codePath}`))
    if (!entry) return undefined
    const map = this.#load(entry.mapPath)
    return map && originalPosition(map, line, column)
  }

  /** The debug ID of a source map, read again only when the file changed. */
  #debugIdOf(mapPath: string): string | undefined {
    const mtime = Bun.file(mapPath).lastModified
    const cached = this.#debugIds.get(mapPath)
    if (cached?.mtime === mtime) return cached.debugId
    const map = this.#readJson(mapPath)
    const id = map?.debug_id ?? map?.debugId
    const debugId = typeof id === 'string' ? id.toLowerCase() : undefined
    this.#debugIds.set(mapPath, { mtime, debugId })
    return debugId
  }

  #readJson(path: string): Record<string, unknown> | undefined {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    } catch {
      return undefined
    }
  }

  #load(path: string): LoadedMap | undefined {
    let mtime: number
    try {
      mtime = Bun.file(path).lastModified
    } catch {
      return undefined
    }
    const cached = this.#maps.get(path)
    if (cached?.mtime === mtime) return cached.map
    const json = this.#readJson(path)
    let map: LoadedMap | undefined
    if (json && typeof json.mappings === 'string' && Array.isArray(json.sources)) {
      try {
        map = {
          sources: json.sources.map(String),
          names: Array.isArray(json.names) ? json.names.map(String) : [],
          mappings: decode(json.mappings),
        }
      } catch {
        map = undefined
      }
    }
    this.#maps.set(path, { mtime, map })
    return map
  }
}

/** The path of a URL (`http://localhost:5173/assets/app.js` → `/assets/app.js`) or of a file. */
function pathOf(file: string): string {
  try {
    const url = new URL(file)
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'file:') {
      return url.pathname
    }
  } catch {
    // Not a URL: a path.
  }
  return `/${file.replaceAll('\\', '/').replace(/^\/+/, '')}`
}

/** `line` and `column` are 1-based, as in a stack frame. */
function originalPosition(
  map: LoadedMap,
  line: number,
  column: number,
): OriginalPosition | undefined {
  const segments = map.mappings[line - 1]
  if (!segments || segments.length === 0) return undefined
  // The last segment that starts at or before the column.
  let found: (typeof segments)[number] | undefined
  for (const segment of segments) {
    if (segment[0] > column - 1) break
    found = segment
  }
  if (!found || found.length < 4) return undefined
  const source = map.sources[found[1] as number]
  if (source === undefined) return undefined
  return {
    source: source.replace(/^webpack:\/\/[^/]*\//, '').replace(/^(\.\.\/)+/, ''),
    line: (found[2] as number) + 1,
    column: (found[3] as number) + 1,
    name: found.length === 5 ? map.names[found[4]] : undefined,
  }
}
