import { isPublicPypi } from './registries.ts'
import type { Origin } from './types.ts'
import { arrayAt, emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

/** `poetry.lock`: `groups` (Poetry 2) or `category` (before) tell main from development. */
export function readPoetryLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const packages = arrayAt(data, 'package') ?? []
  let unmarked = 0
  for (const entry of packages) {
    const name = stringAt(entry, 'name')
    const version = stringAt(entry, 'version')
    if (name === undefined || version === undefined) {
      lock.invalid++
      continue
    }
    const groups = isObject(entry) && Array.isArray(entry.groups) ? entry.groups : undefined
    const category = stringAt(entry, 'category')
    if (groups) {
      if (!groups.includes('main')) {
        lock.dev++
        continue
      }
    } else if (category !== undefined) {
      if (category !== 'main') {
        lock.dev++
        continue
      }
    } else {
      unmarked++
    }
    lock.candidates.push({ ecosystem: 'pypi', name, version, origin: originOf(entry) })
  }
  if (unmarked > 0) {
    lock.warnings.push(
      'poetry.lock does not mark development packages (no groups, no category): all of them are listed',
    )
  }
  return lock
}

function originOf(entry: unknown): Origin {
  const source = objectAt(entry, 'source')
  if (!source) return 'public'
  const type = stringAt(source, 'type')
  if (type === 'directory' || type === 'file' || type === 'url') return 'local'
  if (type === 'legacy') {
    const url = stringAt(source, 'url')
    return url !== undefined && isPublicPypi(url) ? 'public' : 'private'
  }
  return 'private'
}
