import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ignore, { type Ignore } from 'ignore'
import { CliError } from '../errors.ts'

/** Same default as Sentry CLI v4. */
export const DEFAULT_EXTENSIONS = ['.js', '.cjs', '.mjs']

/** Usual build directories of JavaScript tools, looked for by `doctor` and `dev`. */
export const BUILD_DIRECTORIES = ['dist', 'build', 'out', '.output', '.next', '.svelte-kit/output']

export interface ScanOptions {
  extensions: readonly string[]
  /** gitignore-style patterns, relative to the scanned directory. */
  ignore: readonly string[]
  /** Files holding more gitignore-style patterns. */
  ignoreFiles: readonly string[]
}

export interface SourceFile {
  /** Absolute path. */
  path: string
  /** Path relative to the scanned directory, with `/`. */
  relativePath: string
}

export interface FilePair {
  code: SourceFile
  map: SourceFile
}

export interface Scan {
  pairs: FilePair[]
  /** JavaScript files without a source map. */
  unpaired: SourceFile[]
  /** HTML files, those of `node_modules` aside: never a page of the application. */
  html: SourceFile[]
  /** Files left aside, with the reason (link out of the directory, inline map...). */
  warnings: string[]
}

/** Accepts `js`, `.js` or `*.js`. */
export function normalizeExtension(extension: string): string {
  const bare = extension.replace(/^\*?\.?/, '')
  if (bare === '' || /[\\/]/.test(bare)) throw new CliError(`invalid extension '${extension}'`)
  return `.${bare.toLowerCase()}`
}

/**
 * Finds the JavaScript files of a directory and their source maps. Never follows a symbolic
 * link, and never returns a path outside the directory.
 */
export function scanDirectory(directory: string, options: ScanOptions): Scan {
  const root = resolve(directory)
  if (!existsSync(root)) throw new CliError(`directory '${directory}' does not exist`)
  if (!lstatSync(root).isDirectory() && !realpathIsDirectory(root)) {
    throw new CliError(`'${directory}' is not a directory`)
  }
  const realRoot = realpathSync(root)
  const filter = buildIgnore(options)
  const extensions = new Set(options.extensions.map(normalizeExtension))
  const scan: Scan = { pairs: [], unpaired: [], html: [], warnings: [] }

  const files = listFiles(realRoot, realRoot, filter)
  const known = new Set(files.map((file) => file.path))
  for (const file of files) {
    const extension = file.path.slice(file.path.lastIndexOf('.')).toLowerCase()
    if (!extensions.has(extension)) {
      if (isPage(file.relativePath)) scan.html.push(file)
      continue
    }
    const map = findSourceMap(file, realRoot, known, scan.warnings)
    if (map) scan.pairs.push({ code: file, map })
    else scan.unpaired.push(file)
  }
  return scan
}

function isPage(relativePath: string): boolean {
  return /\.html?$/i.test(relativePath) && !relativePath.split('/').includes('node_modules')
}

function realpathIsDirectory(path: string): boolean {
  try {
    return lstatSync(realpathSync(path)).isDirectory()
  } catch {
    return false
  }
}

function buildIgnore(options: ScanOptions): Ignore {
  const filter = ignore()
  filter.add([...options.ignore])
  for (const file of options.ignoreFiles) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      throw new CliError(`cannot read ignore file '${file}'`)
    }
    filter.add(text)
  }
  return filter
}

/** Regular files under `directory`, sorted, skipping symbolic links and ignored paths. */
function listFiles(root: string, directory: string, filter: Ignore): SourceFile[] {
  const files: SourceFile[] = []
  const entries = readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const path = join(directory, entry.name)
    const relativePath = relative(root, path).split(sep).join('/')
    if (entry.isDirectory()) {
      if (filter.ignores(`${relativePath}/`)) continue
      files.push(...listFiles(root, path, filter))
    } else if (entry.isFile() && !filter.ignores(relativePath)) {
      files.push({ path, relativePath })
    }
  }
  return files
}

/**
 * Writes a file found by the scan. One that has other hard links (pnpm links `node_modules` to its
 * store) is replaced instead of rewritten: the other names, outside the directory, keep their
 * content.
 */
export function writeScannedFile(path: string, content: string, encoding: BufferEncoding = 'utf8') {
  const { nlink, mode } = lstatSync(path)
  if (nlink <= 1) {
    writeFileSync(path, content, encoding)
    return
  }
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, content, { encoding, flag: 'wx' })
    chmodSync(temporary, mode)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

const SOURCE_MAPPING_URL = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=[ \t]*(\S+)[ \t]*\r?$/gm

/** The URL of the last `sourceMappingURL` comment of a file. */
export function readSourceMappingUrl(code: string): string | undefined {
  let found: string | undefined
  for (const match of code.matchAll(SOURCE_MAPPING_URL)) found = match[1]
  return found
}

/**
 * The source map of a file: the one its `sourceMappingURL` names when it is a relative path,
 * else `<file>.map`. Only a file found by the scan itself is returned: a map outside the
 * directory, behind a link or ignored is never read nor written.
 */
function findSourceMap(
  file: SourceFile,
  root: string,
  known: ReadonlySet<string>,
  warnings: string[],
): SourceFile | undefined {
  const url = readSourceMappingUrl(readFileSync(file.path, 'utf8'))
  let candidate = `${file.path}.map`
  if (url?.startsWith('data:')) {
    warnings.push(`${file.relativePath}: inline source maps are not supported`)
    return undefined
  }
  if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    let decoded: string
    try {
      decoded = decodeURIComponent(url.split(/[?#]/)[0] as string)
    } catch {
      decoded = url
    }
    candidate = resolve(dirname(file.path), decoded)
  }
  if (!known.has(candidate)) {
    if (url && existsSync(candidate) && !candidate.startsWith(root + sep)) {
      warnings.push(`${file.relativePath}: source map '${url}' is outside the directory`)
    }
    return undefined
  }
  const relativePath = relative(root, candidate).split(sep).join('/')
  // A source map is a `.map` file that reads as one: never another file of the build (`.env`,
  // a config file) that a JavaScript file would name to get it uploaded or rewritten.
  if (!candidate.toLowerCase().endsWith('.map')) {
    warnings.push(
      `${file.relativePath}: '${relativePath}' is not a .map file, not used as a source map`,
    )
    return undefined
  }
  if (!isSourceMap(readFileSync(candidate, 'utf8'))) {
    warnings.push(`${file.relativePath}: '${relativePath}' is not a source map, ignored`)
    return undefined
  }
  return { path: candidate, relativePath }
}

/** A JSON object with a `version` and string `mappings`, or the `sections` of an index map. */
function isSourceMap(text: string): boolean {
  try {
    const map: unknown = JSON.parse(text)
    if (typeof map !== 'object' || map === null || Array.isArray(map)) return false
    const fields = map as Record<string, unknown>
    return (
      'version' in fields && (typeof fields.mappings === 'string' || Array.isArray(fields.sections))
    )
  } catch {
    return false
  }
}
