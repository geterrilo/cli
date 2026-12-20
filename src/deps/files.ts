import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { CliError } from '../errors.ts'
import { oneLine } from '../text.ts'

/** A lock file or a setting file bigger than this is not read. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024

/** Every part of a path inside the directory is a plain name (no `..`, no `.`, no backslash). */
function assertPlain(parts: readonly string[], relative: string): void {
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))) {
    throw new CliError(
      `refusing to read '${oneLine(relative, { max: 200 })}': not a plain path inside the directory`,
    )
  }
}

export type ReadResult = { kind: 'missing' } | { kind: 'unsafe' } | { kind: 'ok'; text: string }

/**
 * Reads files of one directory, and nothing else: a path is relative to the directory, made of
 * plain names (no `..`, no absolute path), and every component must be a real directory or a
 * regular file. A symbolic link is never followed, so a lock file cannot be made to read a file
 * outside the directory. The directory itself is the user's choice: it may be a link.
 */
export class DirectoryReader {
  readonly root: string
  readonly warnings: string[] = []
  /** Files read, relative to the directory, in reading order. */
  readonly filesRead: string[] = []
  readonly #warned = new Set<string>()

  constructor(directory: string, cwd: string) {
    const path = resolve(cwd, directory)
    let isDirectory = false
    try {
      isDirectory = statSync(path).isDirectory()
    } catch {
      throw new CliError(`directory '${directory}' does not exist`)
    }
    if (!isDirectory) throw new CliError(`'${directory}' is not a directory`)
    this.root = realpathSync(path)
  }

  /** Reads a file as text. A link or anything but a regular file is never read: a warning. */
  read(relative: string): ReadResult {
    const found = this.#locate(relative)
    if (found.kind === 'missing') return { kind: 'missing' }
    if (found.kind !== 'file') return this.#unsafe(relative)
    return this.#readFile(found.path, relative)
  }

  /**
   * What a path is, without reading it: `other` when any part of it is a link, or when it is
   * neither a regular file nor a directory.
   */
  kind(relative: string): 'missing' | 'file' | 'directory' | 'other' {
    return this.#locate(relative).kind
  }

  #locate(
    relative: string,
  ): { kind: 'missing' | 'other' } | { kind: 'file' | 'directory'; path: string } {
    const parts = relative.split('/')
    assertPlain(parts, relative)
    let current = this.root
    for (const [index, part] of parts.entries()) {
      current = join(current, part)
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
        if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return { kind: 'missing' }
        throw new CliError(
          `cannot read ${oneLine(relative, { max: 200 })}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
        )
      }
      if (stat.isSymbolicLink()) return { kind: 'other' }
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) return { kind: 'other' }
        continue
      }
      if (stat.isFile()) return { kind: 'file', path: current }
      if (stat.isDirectory()) return { kind: 'directory', path: current }
    }
    return { kind: 'other' }
  }

  /** Names of the real directories inside a real directory (links are left out). */
  subdirectories(relative: string): string[] {
    const parts = relative === '' ? [] : relative.split('/')
    assertPlain(parts, relative)
    let current = this.root
    for (const part of parts) {
      current = join(current, part)
      try {
        const stat = lstatSync(current)
        if (stat.isSymbolicLink() || !stat.isDirectory()) return []
      } catch {
        return []
      }
    }
    try {
      return readdirSync(current, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => entry.name)
        .toSorted()
    } catch {
      return []
    }
  }

  #unsafe(relative: string): ReadResult {
    if (!this.#warned.has(relative)) {
      this.#warned.add(relative)
      this.warnings.push(
        `${oneLine(relative, { max: 200 })} is a symbolic link or not a regular file: not read (links are never followed)`,
      )
    }
    return { kind: 'unsafe' }
  }

  #readFile(path: string, relative: string): ReadResult {
    let fd: number
    try {
      // O_NOFOLLOW closes the gap between the check and the opening (0 where it does not exist).
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') return this.#unsafe(relative)
      throw new CliError(
        `cannot read ${oneLine(relative, { max: 200 })}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      )
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) return this.#unsafe(relative)
      if (stat.size > MAX_FILE_BYTES) {
        throw new CliError(
          `${oneLine(relative, { max: 200 })} is bigger than ${MAX_FILE_BYTES / 1024 / 1024} MiB: not read`,
        )
      }
      const text = readFileSync(fd, 'utf8')
      this.filesRead.push(relative)
      return { kind: 'ok', text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text }
    } finally {
      closeSync(fd)
    }
  }
}
