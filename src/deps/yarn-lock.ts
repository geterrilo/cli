import { CliError } from '../errors.ts'
import { provenance } from './graph.ts'
import { npmSourceOrigin } from './registries.ts'
import type { Origin, Provenance } from './types.ts'
import { emptyLock, isObject, keysAt, objectAt, type ParsedLock, stringAt } from './types.ts'

interface Entry {
  name: string
  version: string | undefined
  origin: Origin
  /** Descriptors (`name@range`) of the dependencies and optional dependencies. */
  dependencies: [name: string, range: string][]
}

/** The packages a manifest asks for: its `dependencies` and `optionalDependencies`. */
function manifestRoots(manifest: unknown): [string, string][] {
  const roots: [string, string][] = []
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(objectAt(manifest, field) ?? {})) {
      if (typeof range === 'string') roots.push([name, range])
    }
  }
  return roots
}

/** `foo@npm:bar@^1` is the package `bar` under the name `foo`. */
function nameOfDescriptor(descriptor: string): string {
  const at = descriptor.indexOf('@', 1)
  if (at < 0) return descriptor
  const range = descriptor.slice(at + 1)
  if (range.startsWith('npm:')) {
    const rest = range.slice(4)
    const inner = rest.lastIndexOf('@')
    if (inner > 0) return rest.slice(0, inner)
  }
  return descriptor.slice(0, at)
}

/**
 * `yarn.lock`, Yarn 1 or Yarn 2+. Neither marks development packages, so the production ones
 * are those reachable from the `dependencies` and `optionalDependencies` of the root
 * `package.json`. Workspace members are not followed. Without a `package.json`, everything is
 * listed, with a warning.
 */
export function readYarnLock(text: string, manifest: unknown): ParsedLock {
  const lock = emptyLock()
  const berry = /^__metadata:/m.test(text)
  const { entries, descriptors } = berry ? parseBerry(text) : parseV1(text)
  const found = (name: string, range: string): number | undefined =>
    descriptors.get(`${name}@${range}`) ??
    (berry && !range.includes(':') ? descriptors.get(`${name}@npm:${range}`) : undefined)

  let selected: Set<number>
  let graph = new Map<string, Provenance>()
  if (manifest === undefined) {
    selected = new Set(entries.keys())
    lock.warnings.push(
      'yarn.lock needs a package.json to tell production from development packages, and there is none: all packages are listed',
    )
  } else {
    const roots: number[] = []
    for (const [name, range] of manifestRoots(manifest)) {
      const index = found(name, range)
      if (index !== undefined) roots.push(index)
    }
    const nameOf = (node: string) => entries[Number(node)]?.name
    graph = provenance(
      roots.map(String),
      (node) => {
        const entry = entries[Number(node)]
        const following: string[] = []
        for (const [name, range] of entry?.dependencies ?? []) {
          const index = found(name, range)
          if (index !== undefined) following.push(String(index))
        }
        return following
      },
      nameOf,
    )
    selected = new Set([...graph.keys()].map(Number))
    lock.dev = [...entries.entries()].filter(
      ([index, entry]) => !selected.has(index) && entry.origin !== 'local',
    ).length
  }
  for (const index of selected) {
    const entry = entries[index] as Entry
    if (entry.version === undefined) {
      lock.invalid++
      continue
    }
    const known = graph.get(String(index))
    lock.candidates.push({
      ecosystem: 'npm',
      name: entry.name,
      version: entry.version,
      origin: entry.origin,
      ...(known ? { provenance: known } : {}),
    })
  }
  return lock
}

interface Parsed {
  entries: Entry[]
  /** `name@range` → index in `entries`. */
  descriptors: Map<string, number>
}

const V1_PAIR = /^("(?:[^"\\]|\\.)*"|\S+)\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))$/

const unquote = (value: string) =>
  value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value

/** Splits `"a@^1", b@^2` on the commas outside quotes. */
function splitHeader(header: string): string[] {
  const parts: string[] = []
  let current = ''
  let quoted = false
  for (const char of header) {
    if (char === '"') quoted = !quoted
    if (char === ',' && !quoted) {
      parts.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current.trim())
  return parts.filter((part) => part !== '').map(unquote)
}

function parseV1(text: string): Parsed {
  const entries: Entry[] = []
  const descriptors = new Map<string, number>()
  let current:
    | { patterns: string[]; version?: string; resolved?: string; deps: [string, string][] }
    | undefined
  let section: string | undefined
  const finish = () => {
    if (!current || current.patterns.length === 0) return
    const index = entries.length
    entries.push({
      name: nameOfDescriptor(current.patterns[0] as string),
      version: current.version,
      origin: npmSourceOrigin(current.resolved),
      dependencies: current.deps,
    })
    for (const pattern of current.patterns) descriptors.set(pattern, index)
  }
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    if (indent === 0) {
      finish()
      current = line.endsWith(':')
        ? { patterns: splitHeader(line.slice(0, -1)), deps: [] }
        : undefined
      section = undefined
    } else if (!current) {
      continue
    } else if (indent === 2) {
      section = undefined
      if (line === 'dependencies:' || line === 'optionalDependencies:') {
        section = line.slice(0, -1)
        continue
      }
      const pair = V1_PAIR.exec(line)
      const value = pair?.[2] ?? pair?.[3]
      if (pair?.[1] === 'version' && value !== undefined) current.version = value
      if (pair?.[1] === 'resolved' && value !== undefined) current.resolved = value
    } else if (section !== undefined) {
      const pair = V1_PAIR.exec(line)
      const range = pair?.[2] ?? pair?.[3]
      if (pair && range !== undefined) current.deps.push([unquote(pair[1] as string), range])
    }
  }
  finish()
  return { entries, descriptors }
}

function parseBerry(text: string): Parsed {
  let data: unknown
  try {
    data = Bun.YAML.parse(text)
  } catch {
    throw new CliError('cannot read yarn.lock: it is not valid')
  }
  const entries: Entry[] = []
  const descriptors = new Map<string, number>()
  if (!isObject(data)) return { entries, descriptors }
  for (const [key, value] of Object.entries(data)) {
    if (key === '__metadata' || !isObject(value)) continue
    const resolution = stringAt(value, 'resolution')
    const index = entries.length
    entries.push({
      name:
        resolution === undefined
          ? nameOfDescriptor(key.split(',')[0] ?? key)
          : nameOfDescriptor(resolution),
      version: stringAt(value, 'version'),
      origin: berryOrigin(resolution),
      dependencies: keysAt(value, 'dependencies').flatMap((name) => {
        const range = (value.dependencies as Record<string, unknown>)[name]
        return typeof range === 'string' ? [[name, range] as [string, string]] : []
      }),
    })
    for (const descriptor of splitHeader(key)) descriptors.set(descriptor, index)
  }
  return { entries, descriptors }
}

function berryOrigin(resolution: string | undefined): Origin {
  if (resolution === undefined) return 'unrecorded'
  const at = resolution.indexOf('@', 1)
  const reference = at < 0 ? '' : resolution.slice(at + 1)
  if (/^(workspace|portal|link|file|exec):/.test(reference)) return 'local'
  if (reference.startsWith('npm:')) {
    // A registry other than the default is written in the reference (`::__archiveUrl=`).
    const archive = /::__archiveUrl=([^:&]+)/.exec(reference)?.[1]
    if (archive === undefined) return 'unrecorded'
    try {
      return npmSourceOrigin(decodeURIComponent(archive))
    } catch {
      return 'private'
    }
  }
  // A patch applies to a registry package (`patch:name@npm%3A...`), or to something else.
  if (reference.startsWith('patch:')) {
    return /@npm(:|%3A)/i.test(reference) ? 'unrecorded' : 'private'
  }
  return 'private'
}
