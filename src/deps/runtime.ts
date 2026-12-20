import { UsageError } from '../errors.ts'
import { oneLine } from '../text.ts'
import type { DirectoryReader } from './files.ts'

/** The declared runtime of a release: only Node.js, only an exact version. */
export type DeclaredRuntime = { name: 'node'; version: string; source: string }

export type SkippedSource = { source: string; reason: string }

/** Where the runtime comes from: the files, `--runtime`, or `--no-runtime`. */
export type RuntimeOrigin = 'files' | 'option' | 'disabled'

export type RuntimeChoice = {
  runtime: DeclaredRuntime | null
  skipped: SkippedSource[]
  origin: RuntimeOrigin
}

const EXACT_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/
const MAX_VERSION_LENGTH = 64
/** Longest file content or option value shown in a message. */
export const DISPLAY_MAX = 80

/** `26.15.0` or `v26.15.0` becomes `26.15.0`; anything else (range, alias, tag) is `null`. */
export function exactNodeVersion(raw: string): string | null {
  const value = raw.trim()
  if (value.length > MAX_VERSION_LENGTH) return null
  const match = EXACT_VERSION.exec(value)
  // Each number is normalized (026.01.0 becomes 26.1.0): what is sent is canonical.
  return match ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}` : null
}

const quoted = (value: string) => `'${oneLine(value, { max: DISPLAY_MAX })}'`

/** Why a value is not an exact version, for `--dry-run`. */
function whyNotExact(value: string): string {
  if (value === '') return 'is empty'
  if (/^v?\d+\.\d+\.\d+-/.test(value))
    return `${quoted(value)} is a pre-release, not a release version`
  if (/^[<>=^~]/.test(value) || /\s/.test(value) || /^v?\d+(\.[\dxX*]+)*$/.test(value)) {
    return `${quoted(value)} is a range, not an exact version`
  }
  return `${quoted(value)} is an alias, not an exact version`
}

function versionFile(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const content = line.replace(/#.*$/, '').trim()
    if (content !== '') return content
  }
  return ''
}

/** The `FROM` instruction of the last stage, or `null`. `--platform=...` flags are removed. */
export function lastFromImage(dockerfile: string): string | null {
  let image: string | null = null
  for (const line of dockerfile.split(/\r?\n/)) {
    const match = /^\s*FROM\s+(.*)$/i.exec(line)
    if (!match) continue
    const words = (match[1] as string)
      .trim()
      .split(/\s+/)
      .filter((word) => !word.startsWith('--'))
    image = words[0] ?? null
  }
  return image
}

/** The exact Node.js version of a Docker image reference, or why there is none. */
export function nodeImageVersion(image: string): { version: string } | { reason: string } {
  const withoutDigest = image.split('@')[0] as string
  const colon = withoutDigest.lastIndexOf(':')
  const slash = withoutDigest.lastIndexOf('/')
  const hasTag = colon > slash
  const name = (hasTag ? withoutDigest.slice(0, colon) : withoutDigest).toLowerCase()
  const tag = hasTag ? withoutDigest.slice(colon + 1) : ''
  if (!['node', 'library/node', 'docker.io/library/node'].includes(name)) {
    return { reason: `the last FROM is ${quoted(image)}, not a node image` }
  }
  if (tag === '') return { reason: `the last FROM ${quoted(image)} has no version tag` }
  if (tag.includes('$')) return { reason: `${quoted(tag)} is an unresolved variable` }
  const version = exactNodeVersion(tag.split('-')[0] as string)
  return version === null
    ? { reason: `the tag ${quoted(tag)} does not start with an exact version` }
    : { version }
}

/**
 * Reads the Node.js version a directory declares: `.nvmrc`, `.node-version`, `package.json`
 * `engines.node`, then the last `FROM` of `Dockerfile`; the first exact version wins. The
 * `folders` (relative to the directory, `''` for its root) are searched in order, every source of
 * one before the next: a workspace, then the root of its monorepo. A range, an alias or a tag is
 * never a version: it is listed with its reason. File content is untrusted, so every value shown
 * goes through `oneLine`.
 */
export function detectNodeRuntime(
  reader: DirectoryReader,
  folders: readonly string[] = [''],
): RuntimeChoice {
  const skipped: SkippedSource[] = []
  const found = (source: string, version: string): RuntimeChoice => ({
    runtime: { name: 'node', version, source },
    skipped,
    origin: 'files',
  })
  const read = (source: string): string | null => {
    let result: ReturnType<DirectoryReader['read']>
    try {
      result = reader.read(source)
    } catch {
      skipped.push({ source, reason: 'not read' })
      return null
    }
    if (result.kind === 'unsafe') {
      skipped.push({ source, reason: 'not read (link or not a regular file)' })
    }
    return result.kind === 'ok' ? result.text : null
  }

  for (const folder of folders) {
    const at = (file: string) => (folder === '' ? file : `${folder}/${file}`)
    for (const source of [at('.nvmrc'), at('.node-version')]) {
      const text = read(source)
      if (text === null) continue
      const value = versionFile(text)
      const version = exactNodeVersion(value)
      if (version !== null) return found(source, version)
      skipped.push({ source, reason: whyNotExact(value) })
    }

    const manifestSource = at('package.json')
    const manifest = read(manifestSource)
    if (manifest !== null) {
      const engine = enginesNode(manifest)
      if (engine === 'invalid') {
        skipped.push({ source: manifestSource, reason: 'not valid JSON' })
      } else if (engine !== undefined) {
        const version = exactNodeVersion(engine)
        if (version !== null) return found(manifestSource, version)
        skipped.push({
          source: manifestSource,
          reason: `engines.node ${whyNotExact(engine.trim())}`,
        })
      }
    }

    const dockerfileSource = at('Dockerfile')
    const dockerfile = read(dockerfileSource)
    if (dockerfile !== null) {
      const image = lastFromImage(dockerfile)
      if (image === null) {
        skipped.push({ source: dockerfileSource, reason: 'no FROM instruction' })
      } else {
        const result = nodeImageVersion(image)
        if ('version' in result) return found(dockerfileSource, result.version)
        skipped.push({ source: dockerfileSource, reason: result.reason })
      }
    }
  }
  return { runtime: null, skipped, origin: 'files' }
}

/** `engines.node` of a package.json text: the string, `undefined` when absent, `'invalid'` on bad JSON. */
function enginesNode(manifest: string): string | undefined {
  try {
    const engines = (JSON.parse(manifest) as { engines?: unknown } | null)?.engines
    const value =
      typeof engines === 'object' && engines !== null
        ? (engines as { node?: unknown }).node
        : undefined
    return typeof value === 'string' ? value : undefined
  } catch {
    return 'invalid'
  }
}

/**
 * The runtime fixed by the options, or `undefined` when the files decide. Validated before
 * anything is read or requested.
 */
export function runtimeFromOptions(values: {
  runtime?: string | undefined
  'no-runtime'?: boolean | undefined
}): RuntimeChoice | undefined {
  if (values.runtime !== undefined && values['no-runtime']) {
    throw new UsageError('--runtime and --no-runtime cannot be used together')
  }
  if (values['no-runtime']) return { runtime: null, skipped: [], origin: 'disabled' }
  if (values.runtime === undefined) return undefined
  const version = exactNodeVersion(values.runtime)
  if (version === null) {
    throw new UsageError(
      `invalid --runtime ${quoted(values.runtime)}: expected an exact Node.js version such as 26.15.0 (a range or an alias is not accepted)`,
    )
  }
  return {
    runtime: { name: 'node', version, source: '--runtime' },
    skipped: [],
    origin: 'option',
  }
}

const runtimeText = (runtime: DeclaredRuntime) =>
  `node ${runtime.version} (from ${oneLine(runtime.source, { max: DISPLAY_MAX })})`

/** The end of the summary line of a real upload (before the final dot). */
export function runtimeSummary(choice: RuntimeChoice): string {
  return choice.runtime
    ? `, runtime ${runtimeText(choice.runtime)}`
    : ", no runtime declared (Errilo's previous one is removed)"
}

/** Lines printed after the summary: why a source was not taken. */
export const skippedLines = (choice: RuntimeChoice): string[] =>
  choice.skipped.map((entry) => `Runtime not taken from ${entry.source}: ${entry.reason}`)

/** Lines of `--dry-run`: the runtime, then why each source was not taken. */
export function runtimeDryRunLines(choice: RuntimeChoice): string[] {
  return [
    choice.runtime ? `Runtime: ${runtimeText(choice.runtime)}` : 'Runtime: none',
    ...choice.skipped.map((entry) => `  ${entry.source}: ${entry.reason}`),
  ]
}
