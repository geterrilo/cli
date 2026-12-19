import type { Origin } from './types.ts'
import { emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

const PACKAGIST_DOWNLOADS = 'https://packagist.org/downloads/'

/** `composer.lock`: `packages` are production, `packages-dev` are left out. */
export function readComposerLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  const dev =
    isObject(data) && Array.isArray(data['packages-dev']) ? data['packages-dev'].length : 0
  lock.dev = dev
  const packages = isObject(data) && Array.isArray(data.packages) ? data.packages : []
  for (const entry of packages) {
    const name = stringAt(entry, 'name')
    const raw = stringAt(entry, 'version')
    if (name === undefined || raw === undefined) {
      lock.invalid++
      continue
    }
    // A branch (`dev-main`, `1.x-dev`) is not a release: nothing to match an advisory against.
    if (raw.startsWith('dev-') || raw.endsWith('-dev')) {
      lock.invalid++
      continue
    }
    lock.candidates.push({
      ecosystem: 'packagist',
      name,
      version: raw.replace(/^v(?=[0-9])/, ''),
      origin: originOf(entry),
    })
  }
  return lock
}

function originOf(entry: unknown): Origin {
  // A path repository is a directory of the project (or of the machine).
  if (stringAt(objectAt(entry, 'dist'), 'type') === 'path') return 'local'
  return stringAt(entry, 'notification-url') === PACKAGIST_DOWNLOADS ? 'public' : 'private'
}
