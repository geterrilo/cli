import { npmSourceOrigin } from './registries.ts'
import { emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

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
      add(lock, stringAt(entry, 'name') ?? fromKey ?? key, stringAt(entry, 'version'), origin)
    }
    return lock
  }
  walkV1(lock, objectAt(data, 'dependencies'))
  return lock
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
): void {
  if (version === undefined) {
    lock.invalid++
    return
  }
  lock.candidates.push({ ecosystem: 'npm', name, version, origin })
}
