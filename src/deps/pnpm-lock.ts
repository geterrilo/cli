import { posix } from 'node:path'
import { CliError } from '../errors.ts'
import { oneLine } from '../text.ts'
import { provenance, reachable } from './graph.ts'
import { isPublicNpmUrl } from './registries.ts'
import type { Candidate, Origin, Provenance } from './types.ts'
import { emptyLock, isObject, objectAt, type ParsedLock, stringAt } from './types.ts'

const LOCAL_VERSION = /^(link|file|workspace|portal):/

/** `name@1.0.0(peer@2)` → name and version without the peer suffix. */
function splitKey(key: string): { name: string; version: string } | undefined {
  const bare = key.replace(/^\//, '').replace(/\(.*$/s, '')
  const at = bare.lastIndexOf('@')
  if (at > 0) return { name: bare.slice(0, at), version: bare.slice(at + 1) }
  return undefined
}

/** A snapshot key without its peer suffix: the key of `packages`. */
const bareOf = (key: string) => key.replace(/\(.*$/s, '')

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

/** Fields of an importer that list the project's own dependencies (not pnpm's). */
const PROJECT_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies']

/** Fields of an importer or a snapshot that production follows. */
const PRODUCTION_FIELDS = ['dependencies', 'optionalDependencies']

/** Importers listed in an error message, at most. */
const MAX_LISTED = 20

/** What `--workspace` read from `pnpm-lock.yaml`. */
export interface PnpmWorkspace {
  lock: ParsedLock
  /** Workspace members reached through `link:`, whose production dependencies were read too. */
  members: string[]
  /** Production packages of other importers only (neither sent nor development). */
  otherWorkspaces: number
}

/**
 * `pnpm-lock.yaml`. pnpm 11 and later can write two YAML documents: a first one that pins
 * pnpm itself (`packageManagerDependencies`, `configDependencies`), then the project's. Only
 * the project's documents are read: the packages of pnpm are never the project's.
 */
export function readPnpmLock(data: unknown): ParsedLock {
  const lock = emptyLock()
  for (const document of projectDocuments(data)) merge(lock, readPnpmDocument(document).lock)
  return lock
}

/**
 * `pnpm-lock.yaml` of a pnpm workspace, from one importer only (`apps/api`): its production
 * dependencies and those of the workspace members it reaches through `link:`. An importer the
 * lock file does not list is an error that names the known ones: never the whole lock file,
 * never an empty list.
 */
export function readPnpmWorkspace(data: unknown, workspace: string): PnpmWorkspace {
  const result: PnpmWorkspace = { lock: emptyLock(), members: [], otherWorkspaces: 0 }
  const known = new Set<string>()
  let found = false
  for (const document of projectDocuments(data)) {
    const importers = importersOf(document)
    for (const id of Object.keys(importers)) known.add(id)
    if (!Object.hasOwn(importers, workspace)) continue
    if (!objectAt(document, 'snapshots')) {
      throw new CliError(
        '--workspace needs a lock file of pnpm 9 or later (lockfileVersion 9.0); nothing sent',
      )
    }
    found = true
    const read = readPnpmDocument(document, workspace)
    merge(result.lock, read.lock)
    for (const member of read.members) {
      if (!result.members.includes(member)) result.members.push(member)
    }
    result.otherWorkspaces += read.otherWorkspaces
  }
  if (!found) throw new CliError(unknownWorkspace(workspace, [...known]))
  return result
}

function unknownWorkspace(workspace: string, known: string[]): string {
  const shown = `'${oneLine(workspace, { max: 200 })}'`
  if (known.length === 0) {
    return `no workspace ${shown}: pnpm-lock.yaml lists no importer; nothing sent`
  }
  const sorted = known.toSorted()
  const listed = sorted.slice(0, MAX_LISTED).map((id) => oneLine(id, { max: 100 }))
  const more = sorted.length > MAX_LISTED ? `, and ${sorted.length - MAX_LISTED} more` : ''
  return `no workspace ${shown} in pnpm-lock.yaml (its importers: ${listed.join(', ')}${more}); nothing sent`
}

/** The documents of `pnpm-lock.yaml` that are the project's. */
function projectDocuments(data: unknown): unknown[] {
  return Array.isArray(data) ? data.filter(isProjectDocument) : [data]
}

/** Whether a document of a multi-document `pnpm-lock.yaml` is the project's. */
function isProjectDocument(document: unknown): boolean {
  const importers = objectAt(document, 'importers')
  if (!importers) return isObject(document)
  return Object.values(importers).some((importer) =>
    PROJECT_FIELDS.some((field) => objectAt(importer, field) !== undefined),
  )
}

/** The importers of a document; a lock file without them is a single project (`.`). */
const importersOf = (document: unknown): Record<string, unknown> =>
  objectAt(document, 'importers') ?? { '.': document }

function merge(into: ParsedLock, from: ParsedLock): void {
  for (const candidate of from.candidates) into.candidates.push(candidate)
  into.dev += from.dev
  into.invalid += from.invalid
  into.warnings.push(...from.warnings)
}

/** `[name, version]` of the production dependencies of an importer or a snapshot. */
function productionEntries(owner: unknown): [string, string][] {
  const entries: [string, string][] = []
  for (const field of PRODUCTION_FIELDS) {
    for (const [name, value] of Object.entries(objectAt(owner, field) ?? {})) {
      const version = isObject(value) ? stringAt(value, 'version') : value
      if (typeof version === 'string') entries.push([name, version])
    }
  }
  return entries
}

/**
 * The importer a `link:` of importer `from` points to (`link:../../packages/shared` of `apps/api`
 * is `packages/shared`), or undefined when it leaves the lock file's directory or is absolute.
 * It only names a key of `importers`: no file is read.
 */
function linkTarget(from: string, path: string): string | undefined {
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return undefined
  const target = posix.join(from === '.' ? '' : from, path).replace(/(.)\/+$/, '$1')
  return target === '..' || target.startsWith('../') ? undefined : target
}

/** The importers that importer `id` depends on in production through `link:`. */
function linkedImporters(importers: Record<string, unknown>, id: string): string[] {
  const found: string[] = []
  for (const [, version] of productionEntries(objectAt(importers, id))) {
    if (!version.startsWith('link:')) continue
    const target = linkTarget(id, version.slice('link:'.length))
    if (target !== undefined && Object.hasOwn(importers, target)) found.push(target)
  }
  return found
}

/**
 * One document of `pnpm-lock.yaml`. Version 6 marks development packages (`dev: true`);
 * version 9 does not, so the production packages are the ones reachable from the
 * `dependencies` and `optionalDependencies` of the importers (every importer, or the workspace
 * and its members), through `snapshots`.
 */
function readPnpmDocument(data: unknown, workspace?: string): PnpmWorkspace {
  const lock = emptyLock()
  const packages = objectAt(data, 'packages') ?? {}
  const snapshots = objectAt(data, 'snapshots')
  if (!snapshots) {
    const graph = v6Provenance(data, packages)
    for (const [key, entry] of Object.entries(packages)) {
      if (isObject(entry) && entry.dev === true) {
        lock.dev++
        continue
      }
      const parsed = splitKey(key)
      const version = stringAt(entry, 'version') ?? parsed?.version
      const name = stringAt(entry, 'name') ?? parsed?.name
      add(lock, name, version, originOf(entry), graph.get(key))
    }
    return { lock, members: [], otherWorkspaces: 0 }
  }

  const importers = importersOf(data)
  const everyImporter = Object.keys(importers)
  // The importers whose production dependencies are roots: all, or the workspace and its members.
  const rootImporters =
    workspace === undefined
      ? everyImporter
      : [...reachable([workspace], (id) => linkedImporters(importers, id))]
  const next = (key: string): string[] => {
    // An optional peer is provided by the parent, which may have it as a development package:
    // it is production only if a production path reaches it on its own. A required peer is
    // followed: the package needs it at run time, and pnpm installs it when no parent does.
    const optionalPeers = objectAt(objectAt(packages, bareOf(key)), 'peerDependenciesMeta')
    const found: string[] = []
    for (const [name, version] of productionEntries(objectAt(snapshots, key))) {
      if (objectAt(optionalPeers, name)?.optional === true) continue
      const following = snapshotKey(name, version)
      if (following) found.push(following)
    }
    return found
  }
  const rootsOf = (ids: readonly string[]) => {
    const roots: string[] = []
    for (const id of ids) {
      for (const [name, version] of productionEntries(objectAt(importers, id))) {
        const key = snapshotKey(name, version)
        if (key) roots.push(key)
      }
    }
    return roots
  }
  const walk = (ids: readonly string[]) => reachable(rootsOf(ids), next)
  const nameOfKey = (key: string) =>
    stringAt(objectAt(packages, bareOf(key)), 'name') ?? splitKey(bareOf(key))?.name
  const graph = provenance(rootsOf(rootImporters), next, nameOfKey)

  const production = new Set<string>()
  for (const key of graph.keys()) {
    const bare = bareOf(key)
    // A path or a link (`name@file:..`, `name@link:..`) is the project's own code.
    const local = LOCAL_VERSION.test(bare.slice(bare.lastIndexOf('@') + 1))
    const entry = objectAt(packages, bare)
    const parsed = splitKey(bare)
    if (!entry && !parsed) continue
    production.add(bare)
    add(
      lock,
      stringAt(entry, 'name') ?? parsed?.name,
      stringAt(entry, 'version') ?? parsed?.version,
      local ? 'local' : originOf(entry),
      graph.get(key),
    )
  }
  const known = Object.keys(packages)
  if (workspace === undefined) {
    // Every package that is not reachable from a root is a development one.
    lock.dev = known.filter((key) => !production.has(key)).length
    return { lock, members: [], otherWorkspaces: 0 }
  }
  // Packages reached from other importers only are theirs, not development packages.
  const everywhere = new Set([...walk(everyImporter)].map(bareOf))
  lock.dev = known.filter((key) => !everywhere.has(key)).length
  const otherWorkspaces = known.filter((key) => everywhere.has(key) && !production.has(key)).length
  return { lock, members: rootImporters.filter((id) => id !== workspace), otherWorkspaces }
}

/** Key of `packages` (lockfile v6) for a dependency `name` at `version` (an alias is a key). */
function v6Key(name: string, version: string): string | undefined {
  if (LOCAL_VERSION.test(version)) return undefined
  return version.startsWith('/') ? version : `/${name}@${version}`
}

/**
 * Lockfile v6 (no `snapshots`): packages are keyed `/name@version` and list the versions of
 * their dependencies. The graph from the production entries of the importers; a key that does
 * not resolve leads nowhere (no provenance for the packages it would reach).
 */
function v6Provenance(data: unknown, packages: Record<string, unknown>): Map<string, Provenance> {
  const next = (key: string): string[] => {
    const found: string[] = []
    for (const [name, version] of productionEntries(objectAt(packages, key))) {
      const following = v6Key(name, version)
      if (following !== undefined && Object.hasOwn(packages, following)) found.push(following)
    }
    return found
  }
  const nameOf = (key: string) =>
    stringAt(objectAt(packages, key), 'name') ?? splitKey(bareOf(key))?.name
  const roots: string[] = []
  for (const importer of Object.values(importersOf(data))) {
    for (const [name, version] of productionEntries(importer)) {
      const key = v6Key(name, version)
      if (key !== undefined && Object.hasOwn(packages, key)) roots.push(key)
    }
  }
  return provenance(roots, next, nameOf)
}

function add(
  lock: ParsedLock,
  name: string | undefined,
  version: string | undefined,
  origin: Origin,
  found?: Provenance,
): void {
  if (name === undefined || version === undefined) {
    lock.invalid++
    return
  }
  const candidate: Candidate = { ecosystem: 'npm', name, version, origin }
  if (found) candidate.provenance = found
  lock.candidates.push(candidate)
}
