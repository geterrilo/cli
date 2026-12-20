import type { Env } from '../config.ts'
import { CliError } from '../errors.ts'
import { readBunLock } from './bun-lock.ts'
import { readCargoLock } from './cargo-lock.ts'
import { readComposerLock } from './composer-lock.ts'
import type { DirectoryReader } from './files.ts'
import { readNpmLock } from './npm-lock.ts'
import { readPnpmLock, readPnpmWorkspace } from './pnpm-lock.ts'
import { readPoetryLock } from './poetry-lock.ts'
import { loadNpmRegistrySettings, parseOrFail } from './registries.ts'
import type { Candidate, Ecosystem, ParsedLock, Provenance } from './types.ts'
import { readUvLock } from './uv-lock.ts'
import { readYarnLock } from './yarn-lock.ts'

/** What Errilo accepts: the limits of `releasePackageSchema` and `MAX_CLI_RELEASE_PACKAGES`. */
export const MAX_PACKAGES = 20_000
const MAX_NAME_LENGTH = 255
const MAX_VERSION_LENGTH = 128
/** Limits of `releasePackageSchema` for `via` and `path` (geterrilo/errilo#746). */
const MAX_VIA = 20
const MAX_PATH_LINKS = 32
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_~!-]*$/
// oxlint-disable-next-line no-control-regex -- refusing them is the point.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/

export interface ReleasePackage {
  ecosystem: Ecosystem
  name: string
  version: string
  /** npm only: the project declares the package. */
  direct?: boolean
  /** npm only: the direct dependencies that bring it, sorted. */
  via?: string[]
  /** npm only: one shortest path from a direct dependency to its parent; absent when unknown or too long. */
  path?: string[]
}

/** The provenance of the candidates of one package, merged. */
function mergeProvenance(known: Provenance | undefined, found: Provenance | undefined) {
  if (!found) return known
  if (!known)
    return {
      direct: found.direct,
      via: [...found.via],
      ...(found.path ? { path: found.path } : {}),
    }
  const path =
    found.path && (!known.path || found.path.length < known.path.length) ? found.path : known.path
  return {
    direct: known.direct || found.direct,
    via: [...new Set([...known.via, ...found.via])],
    ...(path ? { path } : {}),
  }
}

/**
 * Keeps in the provenance only names of packages sent in the same upload: `via` is sorted and
 * capped, `path` is kept whole or not at all.
 */
function finishProvenance(
  entry: ReleasePackage,
  provenance: Provenance,
  sent: ReadonlySet<string>,
): ReleasePackage {
  const via = [...new Set(provenance.via)]
    .filter((name) => sent.has(name) && name !== entry.name)
    .toSorted(compare)
    .slice(0, MAX_VIA)
  const { path } = provenance
  const keepPath =
    path !== undefined &&
    path.length >= 1 &&
    path.length <= MAX_PATH_LINKS &&
    path.every((name) => sent.has(name))
  return { ...entry, direct: provenance.direct, via, ...(keepPath ? { path } : {}) }
}

/** What was read but not sent, by reason. */
export interface LeftOut {
  development: number
  /** With `--workspace`: production packages of the other importers only. */
  otherWorkspaces: number
  private: number
  local: number
  invalid: number
}

export interface Inventory {
  /** Lock files read, in reading order. */
  lockFiles: string[]
  /** Every file read (lock files, manifests, registry settings). */
  filesRead: string[]
  /** Deduplicated and sorted. */
  packages: ReleasePackage[]
  left: LeftOut
  warnings: string[]
  /** With `--workspace`: the importer, and the members (`link:`) whose dependencies were read too. */
  workspace?: { name: string; members: string[] }
}

export interface CollectOptions {
  includePrivate: boolean
  env: Env
  /** An importer of `pnpm-lock.yaml` (`apps/api`): only its production packages are listed. */
  workspace?: string | undefined
}

type Format = 'json' | 'jsonc' | 'toml' | 'yaml' | 'text'

interface LockFile {
  file: string
  format: Format
  read(data: unknown, reader: DirectoryReader): ParsedLock
}

/** The only lock file `--workspace` reads: the one of a pnpm workspace, at its root. */
const PNPM_LOCK = 'pnpm-lock.yaml'

/** The lock files looked for at the root of the directory, in the order they are read. */
const LOCK_FILES: readonly LockFile[] = [
  { file: 'package-lock.json', format: 'json', read: readNpmLock },
  { file: PNPM_LOCK, format: 'yaml', read: readPnpmLock },
  {
    file: 'yarn.lock',
    format: 'text',
    read: (text, reader) => readYarnLock(text as string, manifest(reader)),
  },
  { file: 'bun.lock', format: 'jsonc', read: readBunLock },
  { file: 'composer.lock', format: 'json', read: readComposerLock },
  { file: 'poetry.lock', format: 'toml', read: readPoetryLock },
  { file: 'uv.lock', format: 'toml', read: readUvLock },
  { file: 'Cargo.lock', format: 'toml', read: readCargoLock },
]

/** The root `package.json`, parsed; undefined when there is none (or it is a link). */
function manifest(reader: DirectoryReader): unknown {
  const result = reader.read('package.json')
  if (result.kind !== 'ok') return undefined
  return parseOrFail('package.json', () => JSON.parse(result.text))
}

function parse(file: string, format: Format, text: string): unknown {
  switch (format) {
    case 'json':
      return parseOrFail(file, () => JSON.parse(text))
    case 'jsonc':
      return parseOrFail(file, () => Bun.JSONC.parse(text))
    case 'toml':
      return parseOrFail(file, () => Bun.TOML.parse(text))
    case 'yaml':
      return parseOrFail(file, () => Bun.YAML.parse(text))
    case 'text':
      return text
  }
}

function isValid(candidate: Candidate): boolean {
  const { version } = candidate
  const name = candidate.name.trim()
  return (
    name !== '' &&
    name.length <= MAX_NAME_LENGTH &&
    !CONTROL_CHARACTERS.test(name) &&
    name.isWellFormed() &&
    version.length <= MAX_VERSION_LENGTH &&
    VERSION_PATTERN.test(version)
  )
}

/**
 * Reads the lock files at the root of the directory and lists the production packages of the
 * release: development packages and local code are left out, private ones unless asked for.
 * Reads files only through `reader`; makes no request.
 */
export function collectDependencies(reader: DirectoryReader, options: CollectOptions): Inventory {
  const lockFiles: string[] = []
  const candidates: Candidate[] = []
  const left: LeftOut = { development: 0, otherWorkspaces: 0, private: 0, local: 0, invalid: 0 }
  const warnings: string[] = []
  const { workspace } = options
  let members: string[] = []
  /** Lock files that `--workspace` leaves unread. */
  const notRead: string[] = []

  for (const lockFile of LOCK_FILES) {
    if (workspace !== undefined && lockFile.file !== PNPM_LOCK) {
      if (reader.kind(lockFile.file) !== 'missing') notRead.push(lockFile.file)
      continue
    }
    const result = reader.read(lockFile.file)
    if (result.kind !== 'ok') continue
    lockFiles.push(lockFile.file)
    const data = parse(lockFile.file, lockFile.format, result.text)
    let parsed: ParsedLock
    if (workspace === undefined) {
      parsed = lockFile.read(data, reader)
    } else {
      const read = readPnpmWorkspace(data, workspace)
      parsed = read.lock
      members = read.members
      left.otherWorkspaces += read.otherWorkspaces
    }
    candidates.push(...parsed.candidates)
    left.development += parsed.dev
    left.invalid += parsed.invalid
    warnings.push(...parsed.warnings)
  }
  if (lockFiles.length === 0) {
    throw new CliError(
      workspace === undefined
        ? `no lock file found in the directory (looked for ${LOCK_FILES.map((lock) => lock.file).join(', ')}); nothing sent`
        : `--workspace reads the ${PNPM_LOCK} at the root of the directory, and there is none (a link is never followed); nothing sent`,
    )
  }
  if (notRead.length > 0) {
    warnings.push(`--workspace reads ${PNPM_LOCK} only: ${notRead.join(', ')} not read`)
  }

  // Packages whose registry the lock file does not note: the registry settings decide.
  let settings: ReturnType<typeof loadNpmRegistrySettings> | undefined
  const privateBySource = new Map<string, number>()
  const unique = new Map<string, ReleasePackage>()
  const provenances = new Map<string, Provenance>()
  for (const candidate of candidates) {
    let { origin } = candidate
    if (origin === 'unrecorded') {
      settings ??= loadNpmRegistrySettings(reader, options.env)
      const decision = settings.decide(candidate.name)
      origin = decision.origin
      if (origin === 'private' && decision.source !== undefined) {
        privateBySource.set(decision.source, (privateBySource.get(decision.source) ?? 0) + 1)
      }
    }
    if (origin === 'local') {
      left.local++
      continue
    }
    if (origin === 'private' && !options.includePrivate) {
      left.private++
      continue
    }
    if (!isValid(candidate)) {
      left.invalid++
      continue
    }
    const { ecosystem, version } = candidate
    const name = candidate.name.trim()
    const key = `${ecosystem}\0${name}\0${version}`
    unique.set(key, { ecosystem, name, version })
    const merged = mergeProvenance(provenances.get(key), candidate.provenance)
    if (merged) provenances.set(key, merged)
  }
  const sent = new Set<string>()
  for (const entry of unique.values()) if (entry.ecosystem === 'npm') sent.add(entry.name)
  for (const [key, found] of provenances) {
    unique.set(key, finishProvenance(unique.get(key) as ReleasePackage, found, sent))
  }
  for (const [source, count] of privateBySource) {
    warnings.push(
      `${count} package${count === 1 ? '' : 's'} of the lock files do not note their registry, and a private registry is configured in ${source}: they count as private`,
    )
  }
  if (left.invalid > 0) {
    warnings.push(
      `${left.invalid} entr${left.invalid === 1 ? 'y' : 'ies'} without a usable name or version left out`,
    )
  }
  if (unique.size > MAX_PACKAGES) {
    throw new CliError(
      `${unique.size} packages is more than the ${MAX_PACKAGES} Errilo accepts for a release; nothing sent`,
    )
  }
  const packages = [...unique.values()].toSorted(
    (a, b) =>
      compare(a.ecosystem, b.ecosystem) || compare(a.name, b.name) || compare(a.version, b.version),
  )
  warnings.push(...reader.warnings)
  return {
    lockFiles,
    filesRead: [...reader.filesRead],
    packages,
    left,
    warnings,
    ...(workspace === undefined ? {} : { workspace: { name: workspace, members } }),
  }
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
