/**
 * Checks the npm packages of npm-dist/ (bun scripts/npm-packages.ts) before they are published:
 *
 * 1. each package holds only package.json, README.md, LICENSE and its `bin/` file (npm pack);
 * 2. installed with npm in an empty project, `errilo-cli --version` runs the binary of this
 *    machine through the launcher and prints the version of the release.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import rootPackage from '../package.json' with { type: 'json' }
import { currentTarget, TARGETS } from './build.ts'
import { binaryFileName, NPM_DIST, platformPackageName } from './npm-packages.ts'

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function run(args: string[], cwd: string): string {
  const result = Bun.spawnSync([npm, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    throw new Error(`npm ${args.join(' ')} failed in ${cwd}:\n${result.stderr.toString()}`)
  }
  return result.stdout.toString()
}

const expected: Record<string, string[]> = {
  cli: ['LICENSE', 'README.md', 'bin/errilo-cli.js', 'package.json'],
  ...Object.fromEntries(
    TARGETS.map((target) => [
      `cli-${target.name}`,
      ['LICENSE', 'README.md', `bin/${binaryFileName(target)}`, 'package.json'],
    ]),
  ),
}

let failed = false
const tarballs = new Map<string, string>()
const packDir = mkdtempSync(join(tmpdir(), 'errilo-cli-pack-'))
const project = mkdtempSync(join(tmpdir(), 'errilo-cli-install-'))
try {
  for (const name of readdirSync(NPM_DIST).toSorted()) {
    const files = (
      JSON.parse(run(['pack', '--dry-run', '--json'], join(NPM_DIST, name))) as {
        files: { path: string }[]
      }[]
    )[0]?.files
      .map((file) => file.path)
      .toSorted()
    const ok = JSON.stringify(files) === JSON.stringify(expected[name])
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${files?.join(', ')}`)
    if (!ok) failed = true
    const packed = JSON.parse(
      run(['pack', '--json', '--pack-destination', packDir], join(NPM_DIST, name)),
    ) as { filename: string }[]
    tarballs.set(name, join(packDir, packed[0]?.filename as string))
  }

  // From the registry, npm installs only the platform package that matches this machine. Without a
  // registry, a copy of the launcher points its optional dependency at the local tarball of
  // this platform: the launcher must find and run that binary.
  const target = currentTarget()
  const launcher = join(packDir, 'launcher')
  cpSync(join(NPM_DIST, 'cli'), launcher, { recursive: true })
  const manifest = JSON.parse(readFileSync(join(launcher, 'package.json'), 'utf8'))
  manifest.optionalDependencies = {
    [platformPackageName(target)]: `file:${tarballs.get(`cli-${target.name}`)}`,
  }
  writeFileSync(join(launcher, 'package.json'), JSON.stringify(manifest, null, 2))
  run(['init', '-y'], project)
  run(['install', '--no-audit', '--no-fund', '--install-links', launcher], project)
  const bin = join(
    project,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'errilo-cli.cmd' : 'errilo-cli',
  )
  const version = Bun.spawnSync([bin, '--version'], { cwd: project })
  const out = version.stdout.toString().trim()
  const ok = version.exitCode === 0 && out === `errilo-cli ${rootPackage.version}`
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} npm install, then errilo-cli --version: ${out || version.stderr}`,
  )
  if (!ok) failed = true
} finally {
  rmSync(packDir, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}
if (failed) process.exit(1)
