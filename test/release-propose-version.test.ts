import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './helpers.ts'
import { startMockErrilo } from './mock-errilo.ts'

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts')
const LOCK_FILES = join(import.meta.dir, 'fixtures', 'deps', 'npm-composer')
const CI_SHA = '0123456789abcdef0123456789abcdef01234567'

let root: string
let dir: string

function git(cwd: string, args: string[], date = '2026-12-23T20:20:59Z'): string {
  const result = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev One',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev One',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
      // Another date for the author: only the committer date counts.
      GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: date,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.toString().trim()
}

/** Commits at a date and returns the short SHA. */
function commit(message: string, date?: string): string {
  git(dir, ['commit', '-q', '--allow-empty', '-m', message], date)
  return git(dir, ['rev-parse', 'HEAD']).slice(0, 7)
}

const propose = (args: string[] = [], env: Record<string, string> = {}, cwd = dir) =>
  runCli(['release', 'propose-version', ...args], { cwd, env })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'errilo-cli-propose-'))
  dir = join(root, 'repo')
  mkdirSync(dir)
  git(dir, ['init', '-q', '-b', 'main'])
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('release propose-version, as Sentry CLI v4', () => {
  test('the full SHA of HEAD, alone on stdout', async () => {
    commit('one')
    expect(await propose()).toEqual({
      code: 0,
      stdout: `${git(dir, ['rev-parse', 'HEAD'])}\n`,
      stderr: 'Detected from git HEAD\n',
    })
  })

  test('SENTRY_RELEASE, then the variables of the host in the order of v4, before git', async () => {
    commit('one')
    const names = [
      ['SENTRY_RELEASE', 'SENTRY_RELEASE'],
      ['SOURCE_VERSION', 'SOURCE_VERSION (Heroku)'],
      ['HEROKU_BUILD_COMMIT', 'HEROKU_BUILD_COMMIT'],
      ['HEROKU_SLUG_COMMIT', 'HEROKU_SLUG_COMMIT'],
      ['CODEBUILD_RESOLVED_SOURCE_VERSION', 'CODEBUILD_RESOLVED_SOURCE_VERSION (AWS)'],
      ['CIRCLE_SHA1', 'CIRCLE_SHA1 (CircleCI)'],
      ['CF_PAGES_COMMIT_SHA', 'CF_PAGES_COMMIT_SHA (Cloudflare)'],
      ['GAE_DEPLOYMENT_ID', 'GAE_DEPLOYMENT_ID (Google App Engine)'],
      ['GITHUB_SHA', 'GITHUB_SHA (GitHub Actions)'],
      ['VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA (Vercel)'],
      ['RENDER_GIT_COMMIT', 'RENDER_GIT_COMMIT (Render)'],
      ['NETLIFY_COMMIT_SHA', 'NETLIFY_COMMIT_SHA (Netlify)'],
      ['CI_COMMIT_SHA', 'CI_COMMIT_SHA (GitLab CI)'],
      ['BITBUCKET_COMMIT', 'BITBUCKET_COMMIT (Bitbucket Pipelines)'],
      ['TRAVIS_COMMIT', 'TRAVIS_COMMIT (Travis CI)'],
    ] as const
    for (const [index, [name, source]] of names.entries()) {
      // This variable and the ones after it, the earlier ones blank.
      const env = Object.fromEntries(
        names.map(([other], at) => [other, at < index ? ' ' : ` value of ${other} `]),
      )
      const result = await propose(['--json'], env)
      expect(JSON.parse(result.stdout)).toEqual({ version: `value of ${name}`, source })
      expect(result.stderr).toBe('')
    }
  })

  test('an argument is a usage error; a value on several lines is refused', async () => {
    commit('one')
    expect((await propose(['1.0'])).code).toBe(2)
    const result = await propose([], { SENTRY_RELEASE: '1.0\nEVIL=1' })
    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr: 'error: invalid version in SENTRY_RELEASE: it holds a control character\n',
    })
  })
})

describe('release propose-version --calver', () => {
  test('year, week, day and time of the commit in UTC, and its short SHA', async () => {
    const sha = commit('one')
    expect(await propose(['--calver'])).toEqual({
      code: 0,
      stdout: `2026.52.32020+${sha}\n`,
      stderr: 'Detected from git HEAD\n',
    })
    expect(JSON.parse((await propose(['--calver', '--json'])).stdout)).toEqual({
      version: `2026.52.32020+${sha}`,
      source: 'git',
    })
  })

  test('SENTRY_RELEASE and the variables of the CI do not replace the commit', async () => {
    const sha = commit('one')
    const result = await propose(['--calver'], { SENTRY_RELEASE: '1.0', GITHUB_SHA: CI_SHA })
    expect(result.stdout).toBe(`2026.52.32020+${sha}\n`)
  })

  test.each([
    // The year is the one of the ISO week, and no number starts with a zero.
    ['2027-01-01T09:05:00Z', '2026.53.50905'],
    ['2027-01-03T23:59:59Z', '2026.53.72359'],
    ['2027-01-04T00:00:00Z', '2027.1.10000'],
    ['2024-12-30T12:00:00Z', '2025.1.11200'],
    ['2028-02-29T00:07:00Z', '2028.9.20007'],
    // Monday in Paris, still Sunday in UTC.
    ['2026-12-21T00:30:00+01:00', '2026.51.72330'],
  ])('%s gives %s', async (date, expected) => {
    const sha = commit('one', date)
    expect((await propose(['--calver'])).stdout).toBe(`${expected}+${sha}\n`)
  })

  test('two commits of the same minute differ', async () => {
    commit('one')
    const first = await propose(['--calver'])
    commit('two')
    const second = await propose(['--calver'])
    expect(second.stdout.split('+')[0]).toBe(first.stdout.split('+')[0] as string)
    expect(second.stdout).not.toBe(first.stdout)
  })

  test('a clone with one commit gives the same version as the full history', async () => {
    commit('one', '2026-12-21T08:00:00Z')
    commit('two', '2026-12-22T08:00:00Z')
    commit('three')
    const shallow = join(root, 'shallow')
    git(root, ['clone', '-q', '--depth', '1', `file://${dir}`, shallow])
    expect(git(shallow, ['rev-list', '--count', 'HEAD'])).toBe('1')
    expect((await propose(['--calver'], {}, shallow)).stdout).toBe(
      (await propose(['--calver'])).stdout,
    )
  })

  test('the time zone of the machine changes nothing', async () => {
    const sha = commit('one')
    for (const TZ of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const result = Bun.spawnSync(
        [process.execPath, MAIN, 'release', 'propose-version', '--calver'],
        { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: root, TZ } },
      )
      expect(result.stdout.toString()).toBe(`2026.52.32020+${sha}\n`)
    }
  })

  test('without a checkout: the full SHA of the CI, with a warning', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const result = await propose(
      ['--calver'],
      // Not commits, or not full ones: never used.
      {
        SENTRY_RELEASE: '1.0',
        SOURCE_VERSION: 'v12',
        GAE_DEPLOYMENT_ID: CI_SHA.replace('0', 'f'),
        GITHUB_SHA: CI_SHA,
      },
      outside,
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`${CI_SHA}\n`)
    expect(result.stderr).toStartWith('WARN no commit that git can read here')
    expect(result.stderr).toContain('GITHUB_SHA (GitHub Actions)')
  })

  test('no commit anywhere: an error, never an empty version', async () => {
    // A repository without any commit.
    for (const args of [[], ['--calver']]) {
      const result = await propose(args, { GITHUB_SHA: ' ' })
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toStartWith('error: no commit found')
    }
  })
})

test('the version, `+` included, reaches the same release from every command', async () => {
  const errilo = startMockErrilo()
  try {
    commit('one')
    writeFileSync(
      join(dir, 'package-lock.json'),
      await Bun.file(join(LOCK_FILES, 'package-lock.json')).text(),
    )
    const version = (await propose(['--calver'])).stdout.trim()
    const env = {
      SENTRY_URL: errilo.url,
      SENTRY_AUTH_TOKEN: 'errilo_token_for_tests_0123456789',
      SENTRY_ORG: 'acme',
      SENTRY_PROJECT: 'web',
    }
    for (const args of [
      ['release', 'create', version],
      ['release', 'set-commits', version, '--local'],
      ['release', 'deploy', version, 'production'],
      ['deps', 'upload', '--release', version],
    ]) {
      expect((await runCli(args, { cwd: dir, env })).code).toBe(0)
    }
    const created = errilo.requests.find(
      (r) => r.method === 'POST' && r.path.endsWith('/releases/'),
    )
    expect((created as { json: { version: string } }).json.version).toBe(version)
    const onRelease = errilo.requests
      .map((request) => /\/releases\/([^/]+)\//.exec(request.path)?.[1])
      .filter((segment) => segment !== undefined)
    expect(new Set(onRelease)).toEqual(new Set([encodeURIComponent(version)]))
    expect(onRelease.length).toBeGreaterThanOrEqual(3)
  } finally {
    errilo.stop()
  }
})
