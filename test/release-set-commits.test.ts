import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './helpers.ts'
import { type MockErriloOptions, startMockErrilo } from './mock-errilo.ts'

const TOKEN = 'errilo_0123456789abcdef0123456789abcdef_secret'
const SECRET_CONTENT = 'file-content-that-must-never-be-sent'

let dir: string
let errilo: ReturnType<typeof startMockErrilo>
/** Shas of the 4 commits of the repository, oldest first. */
let shas: string[]
const sha = (index: number) => shas[index] as string

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev One',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev One',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.toString().trim()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-commits-'))
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git')
  mkdirSync(join(dir, 'src'))
  shas = []
  for (const index of [1, 2, 3, 4]) {
    writeFileSync(join(dir, 'src', `f${index}.ts`), `${SECRET_CONTENT} ${index}`)
    writeFileSync(join(dir, 'README.md'), `version ${index}`)
    git('add', '-A')
    const date = `2026-12-0${index}T10:00:00+02:00`
    Bun.spawnSync(
      [
        'git',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        `feat: change ${index}\n\nbody ${index}`,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Dev One',
          GIT_AUTHOR_EMAIL: 'dev@example.com',
          GIT_COMMITTER_NAME: 'Dev One',
          GIT_COMMITTER_EMAIL: 'dev@example.com',
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
      },
    )
    shas.push(git('rev-parse', 'HEAD'))
  }
  git('tag', 'v0.1.0', sha(1))
})

afterEach(() => {
  errilo?.stop()
  rmSync(dir, { recursive: true, force: true })
})

async function start(options: MockErriloOptions = {}) {
  errilo = startMockErrilo(options)
  await runCli(['release', 'create', '1.0.0'], { env: env(), cwd: dir })
  errilo.requests.length = 0
}

const env = () => ({
  SENTRY_URL: errilo.url,
  SENTRY_AUTH_TOKEN: TOKEN,
  SENTRY_ORG: 'acme',
  SENTRY_PROJECT: 'web',
})

const setCommits = (args: string[], cwd = dir) =>
  runCli(['release', 'set-commits', ...args], { env: env(), cwd })

const sent = () =>
  errilo.requests.filter((request) => request.method === 'PUT').map((request) => request.json)

const commitIds = () =>
  (sent().at(-1) as { commits: { id: string }[] }).commits.map((commit) => commit.id)

describe('release set-commits', () => {
  test('without option and without previous release: the last commits, metadata only', async () => {
    await start()
    const result = await setCommits(['1.0.0'])
    expect(result).toEqual({
      code: 0,
      stdout: 'Set 4 commits (last 20) on release 1.0.0\n',
      stderr: '',
    })
    expect(errilo.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'GET /api/0/organizations/acme/releases/1.0.0/previous-with-commits/',
      'PUT /api/0/organizations/acme/releases/1.0.0/',
    ])
    const [body] = sent() as { commits: Record<string, unknown>[] }[]
    expect(body?.commits[0]).toEqual({
      id: sha(3),
      message: 'feat: change 4\n\nbody 4',
      author_name: 'Dev One',
      timestamp: '2026-12-04T08:00:00Z',
      patch_set: [
        { path: 'README.md', type: 'M' },
        { path: 'src/f4.ts', type: 'A' },
      ],
      repository: 'acme/app',
    })
    expect(commitIds()).toEqual(shas.toReversed())
  })

  test('without option: the commits since the last commit of the previous release', async () => {
    await start({ previousRelease: { version: '0.9.0', lastCommit: { id: sha(1) } } })
    const result = await setCommits(['1.0.0'])
    expect(result.stdout).toBe('Set 2 commits (since release 0.9.0) on release 1.0.0\n')
    expect(commitIds()).toEqual([sha(3), sha(2)])
  })

  test('a previous commit missing from the history (shallow clone): the last commits', async () => {
    await start({ previousRelease: { version: '0.9.0', lastCommit: { id: 'ab'.repeat(20) } } })
    const result = await setCommits(['1.0.0'])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('is not in the local history (shallow clone?)')
    expect(commitIds()).toHaveLength(4)
  })

  test('a previous commit from the server is never read as a git option', async () => {
    const output = join(dir, 'pwned')
    await start({ previousRelease: { lastCommit: { id: `--output=${output}` } } })
    const result = await setCommits(['1.0.0'])
    expect(result.code).toBe(0)
    expect(existsSync(output)).toBe(false)
    expect(commitIds()).toHaveLength(4)
  })

  test('--local ignores the previous release; --initial-depth limits it', async () => {
    await start({ previousRelease: { lastCommit: { id: sha(1) } } })
    await setCommits(['1.0.0', '--local', '--initial-depth', '3'])
    expect(errilo.requests.map((request) => request.method)).toEqual(['PUT'])
    expect(commitIds()).toEqual([sha(3), sha(2), sha(1)])
  })

  test('--from <ref>: the commits after it', async () => {
    await start()
    const result = await setCommits(['1.0.0', '--from', 'v0.1.0'])
    expect(result.stdout).toBe('Set 2 commits (after v0.1.0) on release 1.0.0\n')
    expect(commitIds()).toEqual([sha(3), sha(2)])
  })

  test('--path: only the commits and the files under these paths', async () => {
    await start()
    await setCommits(['1.0.0', '--path', 'src/f4.ts,src/f2.ts'])
    const body = sent().at(-1) as { commits: { id: string; patch_set: unknown[] }[] }
    expect(body.commits.map((commit) => commit.id)).toEqual([sha(3), sha(1)])
    expect(body.commits[0]?.patch_set).toEqual([{ path: 'src/f4.ts', type: 'A' }])
  })

  test('--commit sets refs; --clear removes the commits', async () => {
    await start()
    await setCommits(['1.0.0', '--commit', `acme/app@${sha(0)}..${sha(3)},acme/lib@abc1234`])
    expect(sent().at(-1)).toEqual({
      refs: [
        { repository: 'acme/app', commit: sha(3), previousCommit: sha(0) },
        { repository: 'acme/lib', commit: 'abc1234' },
      ],
    })
    const cleared = await setCommits(['1.0.0', '--clear'])
    expect(cleared.stdout).toBe('Cleared the commits of release 1.0.0\n')
    expect(sent().at(-1)).toEqual({ refs: [], commits: [] })
  })

  test('the repository name comes from the origin remote', async () => {
    await start()
    git('remote', 'set-url', 'origin', 'https://gitlab.example.com/group/sub/project.git')
    await setCommits(['1.0.0', '--local'])
    expect((sent().at(-1) as { commits: { repository: string }[] }).commits[0]?.repository).toBe(
      'sub/project',
    )
  })

  test('the credentials of a remote never go into the repository name', async () => {
    await start()
    for (const [url, expected] of [
      ['https://ghp_SECRET@github.com/acme/app.git', 'acme/app'],
      ['https://user:SECRET@host.example.com/repo.git', 'host.example.com/repo'],
      ['ssh://git@host.example.com:22/acme/app.git', 'acme/app'],
    ]) {
      git('remote', 'set-url', 'origin', url as string)
      await setCommits(['1.0.0', '--local', '--initial-depth', '1'])
      const repository = (sent().at(-1) as { commits: { repository: string }[] }).commits[0]
        ?.repository
      expect(repository).toBe(expected as string)
      expect(JSON.stringify(sent())).not.toContain('SECRET')
    }
  })

  test('a release unknown to Errilo fails with its message, without the token', async () => {
    await start()
    const result = await setCommits(['2.0.0', '--local', '--log-level', 'debug'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Errilo answered 404')
    expect(result.stderr).not.toContain(TOKEN)
  })
})

describe('forbidden cases', () => {
  test('never sends the content of a file, nor the author e-mail', async () => {
    await start()
    await setCommits(['1.0.0'])
    const body = JSON.stringify(sent())
    expect(body).not.toContain(SECRET_CONTENT)
    expect(body).not.toContain('dev@example.com')
  })

  test('the token never appears, even in trace logs', async () => {
    await start()
    const result = await runCli(['--log-level', 'trace', 'release', 'set-commits', '1.0.0'], {
      env: env(),
      cwd: dir,
    })
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(TOKEN)
  })
})

describe('usage', () => {
  test('--auto explains what works instead, without any request', async () => {
    await start()
    const result = await setCommits(['1.0.0', '--auto'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("run 'errilo-cli release set-commits 1.0.0'")
    expect(errilo.requests).toHaveLength(0)
  })

  test('outside a git repository: an error, without any request', async () => {
    await start()
    const outside = mkdtempSync(join(tmpdir(), 'errilo-cli-nogit-'))
    const result = await setCommits(['1.0.0'], outside)
    rmSync(outside, { recursive: true, force: true })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('is not inside a git repository')
    expect(errilo.requests).toHaveLength(0)
  })

  test.each([
    [['1.0.0', '--local', '--clear'], 'use only one of'],
    [['1.0.0', '--from=--output=x'], "invalid --from '--output=x'"],
    [['1.0.0', '--commit', 'acme/app'], "invalid --commit 'acme/app'"],
    [['1.0.0', '--initial-depth', '0'], "invalid --initial-depth '0'"],
  ])('%p', async (args, message) => {
    await start()
    const result = await setCommits(args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(errilo.requests).toHaveLength(0)
  })
})
