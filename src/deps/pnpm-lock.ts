import { reachable } from './graph.ts'
import { isPublicNpmUrl } from './registries.ts'
import type { Candidate, Origin } from './types.ts'
import { emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

const LOCAL_VERSION = /^(link|file|workspace|portal):/

/** `name@1.0.0(peer@2)` → name and version without the peer suffix. */
function splitKey(key: string): { name: string; version: string } | undefined {
  const bare = key.replace(/^\//, '').replace(/\(.*$/s, '')
  const at = bare.lastIndexOf('@')
  if (at > 0) return { name: bare.slice(0, at), version: bare.slice(at + 1) }
  return undefined
}

/** Key of `snapshots` for a dependency `name` at `version` (an alias holds its own name). */
function snapshotKey(name: string, version: string): string | undefined {
  if (LOCAL_VERSION.test(version)) return undefined
  return version.split('(')[0]?.includes('@') ? version : `${name}@${version}`
}

function originOf(entry: unknown): Origin {
  const resolution = objectAt(entry, 'resolution')
  if (!resolution) return 'unrecorded'
  if (stringAt(resolution, 'directory') !== undefined) return 'local'
  const tarball = stringAt(resolution, 'tarball')
  if (tarball !== undefined) return isPublicNpmUrl(tarball) ? 'public' : 'private'
  // A git repository (`type: git`, `repo`) is not a registry.
  if (stringAt(resolution, 'type') === 'git' || stringAt(resolution, 'repo') !== undefined) {
    return 'private'
  }
  return 'unrecorded'
}

/**
 * `pnpm-lock.yaml`. Version 6 marks development packages (`dev: true`); version 9 does
 * not, so the production packages are the ones reachable from the `dependencies` and
 * `optionalDependencies` of the importers, through `snapshots`.
 */
export function readPnpmLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const packages = objectAt(data, 'packages') ?? {}
  const snapshots = objectAt(data, 'snapshots')
  if (!snapshots) {
    for (const [key, entry] of Object.entries(packages)) {
      if (isObject(entry) && entry.dev === true) {
        lock.dev++
        continue
      }
      const parsed = splitKey(key)
      const version = stringAt(entry, 'version') ?? parsed?.version
      const name = stringAt(entry, 'name') ?? parsed?.name
      add(lock, name, version, originOf(entry))
    }
    return lock
  }

  const importers = objectAt(data, 'importers') ?? { '.': data }
  const roots: string[] = []
  for (const importer of Object.values(importers)) {
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, value] of Object.entries(objectAt(importer, field) ?? {})) {
        const version = isObject(value) ? stringAt(value, 'version') : value
        if (typeof version !== 'string') continue
        const key = snapshotKey(name, version)
        if (key) roots.push(key)
      }
    }
  }
  const next = (key: string): string[] => {
    const found: string[] = []
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(objectAt(snapshots[key], field) ?? {})) {
        if (typeof version !== 'string') continue
        const following = snapshotKey(name, version)
        if (following) found.push(following)
      }
    }
    return found
  }
  const reached = reachable(roots, next)
  const production = new Set<string>()
  for (const key of reached) {
    const bare = key.replace(/\(.*$/s, '')
    // A path or a link (`name@file:..`, `name@link:..`) is the project's own code.
    const local = LOCAL_VERSION.test(bare.slice(bare.lastIndexOf('@') + 1))
    const entry = packages[bare]
    const parsed = splitKey(bare)
    if (!isObject(entry) && !parsed) continue
    production.add(bare)
    add(
      lock,
      stringAt(entry, 'name') ?? parsed?.name,
      stringAt(entry, 'version') ?? parsed?.version,
      local ? 'local' : originOf(entry),
    )
  }
  // Every package that is not reachable from a root is a development one.
  const known = new Set(Object.keys(packages))
  lock.dev = [...known].filter((key) => !production.has(key)).length
  return lock
}

function add(
  lock: ParsedLock,
  name: string | undefined,
  version: string | undefined,
  origin: Origin,
): void {
  if (name === undefined || version === undefined) {
    lock.invalid++
    return
  }
  const candidate: Candidate = { ecosystem: 'npm', name, version, origin }
  lock.candidates.push(candidate)
}
