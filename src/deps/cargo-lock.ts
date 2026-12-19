import { oneLine } from '../text.ts'
import type { DirectoryReader } from './files.ts'
import { reachable } from './graph.ts'
import { isPublicCratesSource, parseOrFail } from './registries.ts'
import type { Origin } from './types.ts'
import { arrayAt, emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

// oxlint-disable-next-line no-control-regex -- finding them is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

interface Crate {
  name: string
  version: string | undefined
  source: string | undefined
  dependencies: string[]
}

/** The crates a `Cargo.toml` asks for: its normal, build and target-specific dependencies. */
function manifestDependencies(manifest: unknown, workspace: unknown): string[] {
  const tables: unknown[] = []
  for (const table of ['dependencies', 'build-dependencies']) tables.push(objectAt(manifest, table))
  for (const target of Object.values(objectAt(manifest, 'target') ?? {})) {
    for (const table of ['dependencies', 'build-dependencies']) tables.push(objectAt(target, table))
  }
  const names: string[] = []
  const shared = objectAt(workspace, 'dependencies')
  for (const table of tables) {
    for (const [key, value] of Object.entries(isObject(table) ? table : {})) {
      let renamed = isObject(value) ? stringAt(value, 'package') : undefined
      if (isObject(value) && value.workspace === true && shared) {
        renamed ??= stringAt(shared[key], 'package')
      }
      names.push(renamed ?? key)
    }
  }
  return names
}

/**
 * Members of `[workspace] members`: a plain directory, or `dir/*` (one level, real
 * directories). Any other pattern is skipped with a warning, never silently.
 */
function memberDirectories(
  reader: DirectoryReader,
  workspace: unknown,
  warnings: string[],
): string[] {
  const directories: string[] = []
  const excluded = new Set(
    (arrayAt(workspace, 'exclude') ?? []).filter((entry) => typeof entry === 'string'),
  )
  const skip = (member: string, reason: string) =>
    warnings.push(`Cargo workspace member '${oneLine(member, { max: 100 })}' skipped: ${reason}`)
  for (const member of arrayAt(workspace, 'members') ?? []) {
    if (typeof member !== 'string') continue
    // `a/./b`, `./a` and `a/` are `a/b`, `a` and `a`.
    const segments = member.split('/').filter((segment) => segment !== '' && segment !== '.')
    const clean = segments.join('/')
    if (clean === '') continue // The root itself: already read.
    if (member.startsWith('/') || member.includes('\\') || segments.includes('..')) {
      skip(member, 'only paths inside the directory are read')
      continue
    }
    if (CONTROL.test(clean)) {
      skip(member, 'control characters in the path')
      continue
    }
    const glob = /[*?[\]{}]/
    if (segments.at(-1) === '*' && !glob.test(segments.slice(0, -1).join('/'))) {
      const parent = segments.slice(0, -1).join('/')
      for (const name of reader.subdirectories(parent)) {
        directories.push(parent === '' ? name : `${parent}/${name}`)
      }
    } else if (glob.test(clean)) {
      skip(member, "only 'dir/*' patterns are supported")
    } else {
      directories.push(clean)
    }
  }
  // A name with a control character would reach the terminal in a message: left out.
  return directories.filter((directory) => !excluded.has(directory) && !CONTROL.test(directory))
}

/**
 * `Cargo.lock` marks no development dependency, so the production crates are those reachable
 * from the `[dependencies]`, `[build-dependencies]` and `[target.*.dependencies]` of the root
 * `Cargo.toml` and of the members of its workspace. Crates of the workspace itself (no source)
 * are not sent. Without a `Cargo.toml`, everything is listed, with a warning.
 */
export function readCargoLock(data: unknown, reader: DirectoryReader): ParsedLock {
  const lock = emptyLock()
  const crates: Crate[] = []
  for (const entry of arrayAt(data, 'package') ?? []) {
    const name = stringAt(entry, 'name')
    if (name === undefined) {
      lock.invalid++
      continue
    }
    crates.push({
      name,
      version: stringAt(entry, 'version'),
      source: stringAt(entry, 'source'),
      dependencies: (arrayAt(entry, 'dependencies') ?? []).filter(
        (dependency): dependency is string => typeof dependency === 'string',
      ),
    })
  }

  const read = (path: string): unknown => {
    const result = reader.read(path)
    return result.kind === 'ok' ? parseOrFail(path, () => Bun.TOML.parse(result.text)) : undefined
  }
  const root = read('Cargo.toml')
  let selected: Set<number>
  if (root === undefined) {
    selected = new Set(crates.keys())
    lock.warnings.push(
      'Cargo.lock needs a Cargo.toml to tell production from development crates, and there is none: all crates are listed',
    )
  } else {
    const workspace = objectAt(root, 'workspace')
    const manifests = [root]
    for (const directory of memberDirectories(reader, workspace, lock.warnings)) {
      const member = read(`${directory}/Cargo.toml`)
      if (member !== undefined) manifests.push(member)
    }
    // A member's own dependencies come from its Cargo.toml: the lock file also lists its
    // development ones.
    const memberNames = new Set(
      manifests.flatMap((manifest) => stringAt(objectAt(manifest, 'package'), 'name') ?? []),
    )
    const rootNames = manifests.flatMap((manifest) => manifestDependencies(manifest, workspace))
    const roots: number[] = []
    for (const name of rootNames) {
      crates.forEach((crate, index) => {
        if (crate.name === name) roots.push(index)
      })
    }
    const find = (reference: string): number[] => {
      // `name`, `name version` or `name version (source)`.
      const [name, version, source] = reference.split(' ')
      const found: number[] = []
      crates.forEach((crate, index) => {
        if (crate.name !== name) return
        if (version !== undefined && crate.version !== version) return
        if (source !== undefined && source !== `(${crate.source})`) return
        found.push(index)
      })
      return found
    }
    selected = new Set(
      [
        ...reachable(roots.map(String), (node) => {
          const crate = crates[Number(node)] as Crate
          if (crate.source === undefined && memberNames.has(crate.name)) return []
          return crate.dependencies.flatMap(find).map(String)
        }),
      ].map(Number),
    )
    lock.dev = crates.filter(
      (crate, index) => crate.source !== undefined && !selected.has(index),
    ).length
  }

  for (const index of selected) {
    const crate = crates[index] as Crate
    if (crate.version === undefined) {
      lock.invalid++
      continue
    }
    lock.candidates.push({
      ecosystem: 'crates.io',
      name: crate.name,
      version: crate.version,
      // No source: a crate of the workspace or a path dependency, the project's own code.
      origin: crate.source === undefined ? 'local' : originOf(crate.source),
    })
  }
  return lock
}

function originOf(source: string): Origin {
  return isPublicCratesSource(source) ? 'public' : 'private'
}
