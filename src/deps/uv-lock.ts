import { reachable } from './graph.ts'
import { isPublicPypi } from './registries.ts'
import type { Origin } from './types.ts'
import { arrayAt, emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

interface UvPackage {
  index: number
  name: string
  version: string | undefined
  source: Record<string, unknown> | undefined
  raw: unknown
}

/**
 * `uv.lock`: the packages of the project (an editable or virtual source) are the roots; what is
 * reachable through `dependencies` and `optional-dependencies` is sent, `dev-dependencies` never.
 */
export function readUvLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const packages: UvPackage[] = []
  for (const raw of arrayAt(data, 'package') ?? []) {
    const name = stringAt(raw, 'name')
    if (name === undefined) {
      lock.invalid++
      continue
    }
    packages.push({
      index: packages.length,
      name,
      version: stringAt(raw, 'version'),
      source: objectAt(raw, 'source'),
      raw,
    })
  }
  const byName = new Map<string, UvPackage[]>()
  for (const entry of packages) byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry])

  const isRoot = (entry: UvPackage) =>
    entry.source !== undefined && ('editable' in entry.source || 'virtual' in entry.source)

  const next = (node: string): string[] => {
    const entry = packages[Number(node)]
    if (!entry) return []
    const references: unknown[] = [...(arrayAt(entry.raw, 'dependencies') ?? [])]
    for (const group of Object.values(objectAt(entry.raw, 'optional-dependencies') ?? {})) {
      if (Array.isArray(group)) references.push(...group)
    }
    const found: string[] = []
    for (const reference of references) {
      const name = stringAt(reference, 'name')
      if (name === undefined) continue
      const version = stringAt(reference, 'version')
      for (const candidate of byName.get(name) ?? []) {
        if (version === undefined || candidate.version === version)
          found.push(String(candidate.index))
      }
    }
    return found
  }

  const roots = packages.filter(isRoot).map((entry) => String(entry.index))
  const seen = reachable(roots, next)
  for (const node of seen) {
    const entry = packages[Number(node)] as UvPackage
    if (isRoot(entry)) continue
    if (entry.version === undefined) {
      lock.invalid++
      continue
    }
    lock.candidates.push({
      ecosystem: 'pypi',
      name: entry.name,
      version: entry.version,
      origin: originOf(entry.source),
    })
  }
  lock.dev = packages.length - seen.size
  if (roots.length === 0 && packages.length > 0) {
    lock.warnings.push(
      'uv.lock has no project package (editable or virtual source): nothing is listed',
    )
  }
  return lock
}

function originOf(source: Record<string, unknown> | undefined): Origin {
  if (!source) return 'private'
  const registry = source.registry
  if (typeof registry === 'string') return isPublicPypi(registry) ? 'public' : 'private'
  if (isObject(source) && ('path' in source || 'directory' in source)) return 'local'
  return 'private'
}
