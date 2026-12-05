/**
 * Builds the standalone errilo-cli binaries with `bun build --compile`, one per platform, from a
 * single machine: they run without Node.js or Bun.
 *
 *   bun run build              every target, in dist/
 *   bun run build -- --current the target of this machine only
 */
import { appendFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

export const TARGETS = [
  { name: 'linux-x64', bun: 'bun-linux-x64-baseline' },
  { name: 'linux-arm64', bun: 'bun-linux-arm64' },
  { name: 'darwin-x64', bun: 'bun-darwin-x64-baseline' },
  { name: 'darwin-arm64', bun: 'bun-darwin-arm64' },
  { name: 'windows-x64', bun: 'bun-windows-x64-baseline' },
] as const

export type Target = (typeof TARGETS)[number]

const ROOT = join(import.meta.dir, '..')
export const DIST = join(ROOT, 'dist')

/** The binary file name of a target: `errilo-cli-linux-x64`, `errilo-cli-windows-x64.exe`. */
export function binaryName(target: Target): string {
  return `errilo-cli-${target.name}${target.name.startsWith('windows') ? '.exe' : ''}`
}

/** The target of the machine running this script. */
export function currentTarget(): Target {
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const name = `${os}-${process.arch}`
  const target = TARGETS.find((candidate) => candidate.name === name)
  if (!target) throw new Error(`no errilo-cli target for this machine (${name})`)
  return target
}

function build(target: Target): { file: string; bytes: number } {
  const file = join(DIST, binaryName(target))
  const result = Bun.spawnSync(
    [
      process.execPath,
      'build',
      'src/main.ts',
      '--compile',
      `--target=${target.bun}`,
      `--outfile=${file}`,
      '--minify',
      // The binary runs in the user's project: it must not load its .env (Sentry CLI v4 does
      // not either) nor its bunfig.toml (which can preload code).
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
    ],
    { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' },
  )
  if (result.exitCode !== 0) throw new Error(`build failed for ${target.name}`)
  return { file, bytes: statSync(file).size }
}

if (import.meta.main) {
  const targets = process.argv.includes('--current') ? [currentTarget()] : [...TARGETS]
  rmSync(DIST, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
  const rows = targets.map((target) => ({ target: target.name, ...build(target) }))
  const table = [
    '| Target | Binary | Size |',
    '| --- | --- | --- |',
    ...rows.map(
      ({ target, file, bytes }) =>
        `| ${target} | \`${basename(file)}\` | ${(bytes / 1024 / 1024).toFixed(1)} MiB |`,
    ),
  ].join('\n')
  console.log(table)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## errilo-cli binaries\n\n${table}\n`)
  }
}
