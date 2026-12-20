import { provenance } from './graph.ts'
import { npmSourceOrigin } from './registries.ts'
import type { Origin } from './types.ts'
import { emptyLock, isObject, keysAt, objectAt, type ParsedLock, stringAt } from './types.ts'

interface BunPackage {
  name: string
  version: string
  origin: Origin
  dependencies: string[]
}

/** `@s/a/@s/b` → `['@s/a', '@s/b']`: the packages a nested path goes through. */
function segments(key: string): string[] {
  const parts = key.split('/')
  const out: string[] = []
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index] as string
    if (part.startsWith('@') && index + 1 < parts.length) {
      out.push(`${part}/${parts[index + 1]}`)
      index++
    } else {
      out.push(part)
    }
  }
  return out
}

function parseEntry(entry: unknown): BunPackage | undefined {
  if (!Array.isArray(entry) || typeof entry[0] !== 'string') return undefined
  const ident = entry[0]
  const at = ident.indexOf('@', 1)
  if (at < 0) return undefined
  let name = ident.slice(0, at)
  let reference = ident.slice(at + 1)
  if (reference.startsWith('npm:')) {
    // An alias: `foo@npm:bar@1.0.0` is `bar` 1.0.0.
    const inner = reference.slice(4)
    const innerAt = inner.lastIndexOf('@')
    if (innerAt > 0) {
      name = inner.slice(0, innerAt)
      reference = inner.slice(innerAt + 1)
    }
  }
  let origin: Origin
  if (/^(workspace|file|link|folder|symlink|portal):/.test(reference)) origin = 'local'
  else if (!/^[0-9]/.test(reference)) origin = 'private'
  else {
    // The registry is empty for the default one (not noted), a URL for any other.
    const registry = typeof entry[1] === 'string' ? entry[1] : ''
    origin = registry === '' ? 'unrecorded' : npmSourceOrigin(registry)
    // A registry URL that is not a package URL: only its host tells public from private.
    if (origin === 'local') origin = 'private'
  }
  const info = entry.find((part, index) => index > 0 && isObject(part))
  const dependencies = [...keysAt(info, 'dependencies'), ...keysAt(info, 'optionalDependencies')]
  return { name, version: reference, origin, dependencies }
}

/**
 * `bun.lock` (JSONC). Production packages are those reachable from the `dependencies` and
 * `optionalDependencies` of each workspace, through `packages`; a nested key (`parent/child`)
 * is a copy that only `parent` sees.
 */
export function readBunLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const rawPackages = objectAt(data, 'packages') ?? {}
  const packages = new Map<string, BunPackage>()
  for (const [key, entry] of Object.entries(rawPackages)) {
    const parsed = parseEntry(entry)
    if (parsed) packages.set(key, parsed)
    else lock.invalid++
  }

  /** The key a dependency of the package at `from` resolves to: nearest first. */
  const resolve = (from: string, dependency: string): string | undefined => {
    const path = from === '' ? [] : segments(from)
    for (let depth = path.length; depth >= 0; depth--) {
      const key = [...path.slice(0, depth), dependency].join('/')
      if (packages.has(key)) return key
    }
    return undefined
  }

  const roots: string[] = []
  for (const workspace of Object.values(objectAt(data, 'workspaces') ?? {})) {
    const workspaceName = stringAt(workspace, 'name')
    const names = [
      ...keysAt(workspace, 'dependencies'),
      ...keysAt(workspace, 'optionalDependencies'),
    ]
    for (const name of names) {
      const key =
        (workspaceName !== undefined ? resolve(workspaceName, name) : undefined) ??
        resolve('', name)
      if (key !== undefined) roots.push(key)
    }
  }
  const graph = provenance(
    roots,
    (key) =>
      (packages.get(key)?.dependencies ?? []).flatMap(
        (dependency) => resolve(key, dependency) ?? [],
      ),
    (key) => packages.get(key)?.name,
  )
  const seen = new Set(graph.keys())
  for (const key of seen) {
    const known = graph.get(key)
    const found = packages.get(key) as BunPackage
    lock.candidates.push({
      ecosystem: 'npm',
      name: found.name,
      version: found.version,
      origin: found.origin,
      ...(known ? { provenance: known } : {}),
    })
  }
  lock.dev = [...packages.entries()].filter(
    ([key, found]) => !seen.has(key) && found.origin !== 'local',
  ).length
  return lock
}
