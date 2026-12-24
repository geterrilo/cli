import { basename } from 'node:path'
import { CliError } from './errors.ts'

/** A commit as Errilo receives it: metadata only, never the content of a file. */
export interface Commit {
  id: string
  message: string
  author_name: string
  /** ISO 8601, UTC, without milliseconds (`2026-12-04T10:00:00Z`), as Sentry CLI v4 sends it. */
  timestamp: string
  /** Files the commit adds (`A`), modifies (`M`) or deletes (`D`). */
  patch_set: { path: string; type: 'A' | 'M' | 'D' }[]
  repository: string
}

/** The commit of a checkout. */
export interface GitHead {
  sha: string
  committedAt: Date
}

export interface LogOptions {
  /** Commits after this one, up to HEAD (`<from>..HEAD`). Without it, the last `depth` commits. */
  from?: string | undefined
  depth: number
  /** Only commits that touch these paths. */
  paths?: readonly string[]
}

/**
 * Whether a file is one of the paths, or under one of them (as Sentry CLI v4 limits the files
 * of each commit with `--path`). No paths: every file.
 */
function inPaths(file: string, paths: readonly string[] | undefined): boolean {
  if (!paths || paths.length === 0) return true
  return paths.some((path) => {
    const base = path.replace(/^\.\//, '').replace(/\/+$/, '')
    return base === '' || base === '.' || file === base || file.startsWith(`${base}/`)
  })
}

/**
 * Reads the local git history. `git` runs without a shell, with its arguments as an array: no
 * value of the command line or of the repository is ever interpreted by a shell.
 */
export class GitRepository {
  readonly cwd: string

  constructor(cwd: string) {
    this.cwd = cwd
    if (this.#run(['rev-parse', '--is-inside-work-tree'], true) !== 'true') {
      throw new CliError(`'${cwd}' is not inside a git repository: run it from your checkout`)
    }
  }

  /** `owner/repo` from the `origin` remote (or the first one), else the name of the checkout. */
  repositoryName(): string {
    const remotes = this.#run(['remote'], true).split('\n').filter(Boolean)
    const remote = remotes.includes('origin') ? 'origin' : remotes[0]
    const url = remote ? this.#run(['remote', 'get-url', remote], true) : ''
    // Credentials of the remote (`https://token@host/...`) never go into the name.
    const withoutUserinfo = url
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
      .replace(/^[^/:@]+@/, '')
    const fromUrl = /[/:]([^/:@]+\/[^/@]+?)(?:\.git)?\/?$/.exec(withoutUserinfo)?.[1]
    return fromUrl ?? basename(this.#run(['rev-parse', '--show-toplevel']))
  }

  /** The commit HEAD points to, or undefined (a repository without any commit). */
  headCommit(): string | undefined {
    const sha = this.#run(['rev-parse', 'HEAD'], true)
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined
  }

  /** HEAD and its committer date, or undefined (no commit). Reads one commit, never the history. */
  head(): GitHead | undefined {
    const output = this.#run(['rev-list', '--max-count=1', '--timestamp', 'HEAD'], true)
    const [, seconds, sha] = /^(\d+) ([0-9a-f]{40,64})$/i.exec(output) ?? []
    if (seconds === undefined || sha === undefined) return undefined
    const committedAt = new Date(Number(seconds) * 1000)
    return Number.isNaN(committedAt.getTime()) ? undefined : { sha, committedAt }
  }

  /** Whether `sha` is a commit of this history (a shallow clone may not have it). */
  hasCommit(sha: string): boolean {
    return this.#exec(['cat-file', '-e', `${sha}^{commit}`]).ok
  }

  /** Commits from the newest, with the files each one touches. */
  log(options: LogOptions): Omit<Commit, 'repository'>[] {
    const args = ['log', '-z', '--format=%H%x1f%an%x1f%aI%x1f%B']
    if (options.from) args.push(`${options.from}..HEAD`)
    else args.push(`--max-count=${options.depth}`, 'HEAD')
    if (options.paths && options.paths.length > 0) args.push('--', ...options.paths)
    const output = this.#run(args)
    if (output === '') return []
    return output
      .split('\0')
      .filter((record) => record !== '')
      .map((record) => {
        const [id = '', author = '', date = '', message = ''] = record.split('\x1f')
        return {
          id,
          message: message.trim(),
          author_name: author,
          timestamp: new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          patch_set: this.#files(id).filter((file) => inPaths(file.path, options.paths)),
        }
      })
  }

  /** Files added, modified or deleted by a commit, against its first parent. */
  #files(sha: string): Commit['patch_set'] {
    const output = this.#run([
      'diff-tree',
      '--no-commit-id',
      '--name-status',
      '-r',
      '-z',
      '--no-renames',
      '--root',
      sha,
    ])
    const fields = output.split('\0').filter((field) => field !== '')
    const files: Commit['patch_set'] = []
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const status = (fields[index] as string).charAt(0)
      const type = status === 'A' ? 'A' : status === 'D' ? 'D' : 'M'
      files.push({ path: fields[index + 1] as string, type })
    }
    return files
  }

  /** Output of a git command; a failure throws, unless `allowFailure` (then empty output). */
  #run(args: string[], allowFailure = false): string {
    const result = this.#exec(args)
    if (result.ok || allowFailure) return result.ok ? result.stdout : ''
    throw new CliError(`git ${args[0]} failed: ${result.stderr.split('\n')[0] ?? ''}`)
  }

  #exec(args: string[]): { ok: boolean; stdout: string; stderr: string } {
    let result: ReturnType<typeof Bun.spawnSync>
    try {
      result = Bun.spawnSync(['git', ...args], { cwd: this.cwd, stdout: 'pipe', stderr: 'pipe' })
    } catch {
      throw new CliError('git is not installed or not in PATH: set-commits reads the local history')
    }
    return {
      ok: result.exitCode === 0,
      stdout: (result.stdout ?? '').toString().trim(),
      stderr: (result.stderr ?? '').toString().trim(),
    }
  }
}
