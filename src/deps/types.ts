/** Ecosystems of Errilo's package inventory (`PUT .../releases/<version>/packages`). */
export type Ecosystem = 'npm' | 'pypi' | 'packagist' | 'crates.io'

/**
 * Where a package comes from, as far as its lock file says:
 * - `public`: the public registry of its ecosystem, proved by the lock file;
 * - `private`: another registry, or a git repository;
 * - `local`: a path, a link or a workspace member (never sent, whatever the options);
 * - `unrecorded`: a registry package whose lock file does not note its registry (pnpm, Yarn 2+,
 *   Bun, npm without `resolved`): the registry settings of the directory decide.
 */
export type Origin = 'public' | 'private' | 'local' | 'unrecorded'

/**
 * Where an npm package comes from, as read from the lock file (names not yet filtered: the
 * collector keeps only the packages that are sent in the same upload).
 */
export interface Provenance {
  /** Declared by the project itself. */
  direct: boolean
  /** The direct dependencies it is reached through. */
  via: string[]
  /** Names of one shortest path, from a direct dependency to the parent of the package. */
  path?: string[]
}

/** A production dependency found in a lock file, before filtering. */
export interface Candidate {
  ecosystem: Ecosystem
  name: string
  version: string
  origin: Origin
  /** npm only, when the lock file holds the graph. */
  provenance?: Provenance
}

/** What a lock file reader returns. Development dependencies are already left out. */
export interface ParsedLock {
  candidates: Candidate[]
  /** Development dependencies left out (counted, never sent). */
  dev: number
  /** Entries that cannot be sent (no usable version: a `dev-main` of Composer...). */
  invalid: number
  warnings: string[]
}

/** The files of the scanned directory a lock file reader may need, read through `DirectoryReader`. */
export interface LockContext {
  /** `package.json`, parsed: the roots of `yarn.lock`. */
  readManifest(name: string): unknown
}

export const emptyLock = (): ParsedLock => ({ candidates: [], dev: 0, invalid: 0, warnings: [] })

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The own value of `key`, only when it is an object (a lock file is data from elsewhere). */
export function objectAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined
  const found = Object.hasOwn(value, key) ? value[key] : undefined
  return isObject(found) ? found : undefined
}

export function arrayAt(value: unknown, key: string): unknown[] | undefined {
  if (!isObject(value)) return undefined
  const found = Object.hasOwn(value, key) ? value[key] : undefined
  return Array.isArray(found) ? found : undefined
}

export function stringAt(value: unknown, key: string): string | undefined {
  if (!isObject(value)) return undefined
  const found = Object.hasOwn(value, key) ? value[key] : undefined
  return typeof found === 'string' ? found : undefined
}

/** Keys of the object `name` of `value` (`dependencies`), or none. */
export function keysAt(value: unknown, key: string): string[] {
  const found = objectAt(value, key)
  return found ? Object.keys(found) : []
}
