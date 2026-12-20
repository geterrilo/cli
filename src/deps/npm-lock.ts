import { provenance } from './graph.ts'
import { npmSourceOrigin } from './registries.ts'
import {
  emptyLock,
  isObject,
  keysAt,
  objectAt,
  type ParsedLock,
  type Provenance,
  stringAt,
} from './types.ts'

const NODE_MODULES = 'node_modules/'

/** `node_modules/a/node_modules/@s/b` → `@s/b`; a path without `node_modules` is a workspace member. */
function nameOfKey(key: string): string | undefined {
  const index = key.lastIndexOf(NODE_MODULES)
  return index < 0 ? undefined : key.slice(index + NODE_MODULES.length)
}

/** `package-lock.json`: lockfileVersion 2 and 3 (`packages`), or 1 (`dependencies`). */
export function readNpmLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const packages = objectAt(data, 'packages')
  if (packages) {
    const graph = npmProvenance(packages)
    for (const [key, entry] of Object.entries(packages)) {
      if (key === '' || !isObject(entry)) continue
      if (entry.link === true || entry.extraneous === true) continue
      // `devOptional` is also an optional dependency of a production package: it can run there.
      if (entry.dev === true) {
        lock.dev++
        continue
      }
      const fromKey = nameOfKey(key)
      // A member of a workspace (no `node_modules` in its key) is the project's own code.
      const origin = fromKey === undefined ? 'local' : npmSourceOrigin(stringAt(entry, 'resolved'))
      add(
        lock,
        stringAt(entry, 'name') ?? fromKey ?? key,
        stringAt(entry, 'version'),
        origin,
        graph.get(key),
      )
    }
    return lock
  }
  walkV1(lock, objectAt(data, 'dependencies'))
  return lock
}

/** The `packages` entry of a key, when it is a package that production can install. */
function installable(packages: Record<string, unknown>, key: string): boolean {
  if (!Object.hasOwn(packages, key)) return false
  const entry = packages[key]
  return isObject(entry) && entry.dev !== true && entry.link !== true && entry.extraneous !== true
}

/**
 * The key a dependency `name` of the package at `from` resolves to, as Node does: the closest
 * `node_modules` up the tree (the root directory is `''`).
 */
function resolveKey(
  packages: Record<string, unknown>,
  from: string,
  name: string,
): string | undefined {
  let dir = from
  for (;;) {
    const key = dir === '' ? `node_modules/${name}` : `${dir}/node_modules/${name}`
    if (Object.hasOwn(packages, key)) return key
    if (dir === '') return undefined
    const slash = dir.lastIndexOf('/')
    dir = slash < 0 ? '' : dir.slice(0, slash)
    // The directory `node_modules` itself holds packages, it has none of its own.
    while (dir === 'node_modules' || dir.endsWith('/node_modules')) {
      const up = dir.lastIndexOf('/')
      dir = up < 0 ? '' : dir.slice(0, up)
    }
  }
}

/** Production edges of a package: dependencies, optional dependencies, required peers. */
function edgesOf(entry: unknown): string[] {
  const optionalPeers = objectAt(entry, 'peerDependenciesMeta')
  const peers = keysAt(entry, 'peerDependencies').filter(
    (name) => objectAt(optionalPeers, name)?.optional !== true,
  )
  return [...keysAt(entry, 'dependencies'), ...keysAt(entry, 'optionalDependencies'), ...peers]
}

/**
 * The graph of lockfile v2 and v3, from the production dependencies of the project and of its
 * workspace members (the entries without `node_modules` in their key). A dependency that
 * resolves to nothing, or to a development, linked or extraneous entry, is a dead end.
 */
function npmProvenance(packages: Record<string, unknown>): Map<string, Provenance> {
  const nameOf = (key: string) => stringAt(packages[key], 'name') ?? nameOfKey(key)
  const next = (key: string): string[] => {
    const found: string[] = []
    for (const name of edgesOf(packages[key])) {
      const target = resolveKey(packages, key, name)
      if (target !== undefined && installable(packages, target)) found.push(target)
    }
    return found
  }
  const roots = new Set<string>()
  for (const key of Object.keys(packages)) {
    if (key !== '' && key.includes(NODE_MODULES)) continue
    const importer = packages[key]
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const name of keysAt(importer, field)) {
        const target = resolveKey(packages, key, name)
        if (target !== undefined && installable(packages, target)) roots.add(target)
      }
    }
  }
  return provenance([...roots], next, nameOf)
}

function walkV1(lock: ParsedLock, dependencies: Record<string, unknown> | undefined): void {
  for (const [name, entry] of Object.entries(dependencies ?? {})) {
    if (!isObject(entry)) continue
    if (entry.dev === true) {
      lock.dev++
    } else {
      const version = stringAt(entry, 'version')
      // A version that is a path or a link (`file:`, `link:`) is the project's own code.
      const origin =
        version !== undefined && /^(file|link):/.test(version)
          ? 'local'
          : npmSourceOrigin(stringAt(entry, 'resolved'))
      add(lock, name, version, origin)
      // The dependencies of a development package are development ones too: not walked.
      walkV1(lock, objectAt(entry, 'dependencies'))
    }
  }
}

function add(
  lock: ParsedLock,
  name: string,
  version: string | undefined,
  origin: ParsedLock['candidates'][number]['origin'],
  found?: Provenance,
): void {
  if (version === undefined) {
    lock.invalid++
    return
  }
  lock.candidates.push({
    ecosystem: 'npm',
    name,
    version,
    origin,
    ...(found ? { provenance: found } : {}),
  })
}
