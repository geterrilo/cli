/**
 * Builds the npm packages of a release from the binaries of dist/ (bun run build):
 *
 * - `@errilo/cli`: the launcher (`errilo-cli`), with one optional dependency per platform;
 * - `@errilo/cli-<platform>`: the binary of one platform, installed by npm only where it runs
 *   (`os`, `cpu`, `libc`).
 *
 * Each package only holds its package.json, README.md, LICENSE and `bin/`.
 *
 *   bun scripts/npm-packages.ts        writes npm-dist/<package>/
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import rootPackage from '../package.json' with { type: 'json' }
import { binaryName, DIST, TARGETS, type Target } from './build.ts'

const ROOT = join(import.meta.dir, '..')
export const NPM_DIST = join(ROOT, 'npm-dist')

const COMMON = {
  license: 'MIT',
  author: 'IOfate',
  homepage: 'https://github.com/geterrilo/cli',
  repository: { type: 'git', url: 'git+https://github.com/geterrilo/cli.git' },
  bugs: 'https://github.com/geterrilo/cli/issues',
}

const NPM_PLATFORM: Record<Target['name'], { os: string; cpu: string; libc?: string }> = {
  'linux-x64': { os: 'linux', cpu: 'x64', libc: 'glibc' },
  'linux-arm64': { os: 'linux', cpu: 'arm64', libc: 'glibc' },
  'linux-x64-musl': { os: 'linux', cpu: 'x64', libc: 'musl' },
  'linux-arm64-musl': { os: 'linux', cpu: 'arm64', libc: 'musl' },
  'darwin-x64': { os: 'darwin', cpu: 'x64' },
  'darwin-arm64': { os: 'darwin', cpu: 'arm64' },
  'windows-x64': { os: 'win32', cpu: 'x64' },
}

/** The name of the npm package of a platform: `@errilo/cli-linux-x64`. */
export function platformPackageName(target: Target): string {
  return `@errilo/cli-${target.name}`
}

/** The package.json of the launcher package. */
export function launcherManifest(version: string) {
  return {
    name: '@errilo/cli',
    version,
    description: rootPackage.description,
    ...COMMON,
    bin: { 'errilo-cli': 'bin/errilo-cli.js' },
    files: ['bin/errilo-cli.js'],
    engines: { node: '>=18' },
    optionalDependencies: Object.fromEntries(
      TARGETS.map((target) => [platformPackageName(target), version]),
    ),
  }
}

/** The package.json of a platform package. */
export function platformManifest(target: Target, version: string) {
  const { os, cpu, libc } = NPM_PLATFORM[target.name]
  return {
    name: platformPackageName(target),
    version,
    description: `The errilo-cli binary for ${target.name}. Install @errilo/cli instead.`,
    ...COMMON,
    os: [os],
    cpu: [cpu],
    ...(libc ? { libc: [libc] } : {}),
    files: [`bin/${binaryFileName(target)}`],
    preferUnplugged: true,
  }
}

/** The name of the binary inside its package: `errilo-cli` or `errilo-cli.exe`. */
export function binaryFileName(target: Target): string {
  return target.name.startsWith('windows') ? 'errilo-cli.exe' : 'errilo-cli'
}

function writePackage(directory: string, manifest: object) {
  mkdirSync(join(directory, 'bin'), { recursive: true })
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  copyFileSync(join(ROOT, 'LICENSE'), join(directory, 'LICENSE'))
}

if (import.meta.main) {
  const version = rootPackage.version
  rmSync(NPM_DIST, { recursive: true, force: true })

  const launcher = join(NPM_DIST, 'cli')
  writePackage(launcher, launcherManifest(version))
  copyFileSync(join(ROOT, 'README.md'), join(launcher, 'README.md'))
  copyFileSync(
    join(ROOT, 'npm', 'cli', 'bin', 'errilo-cli.js'),
    join(launcher, 'bin', 'errilo-cli.js'),
  )
  chmodSync(join(launcher, 'bin', 'errilo-cli.js'), 0o755)

  for (const target of TARGETS) {
    const binary = join(DIST, binaryName(target))
    if (!existsSync(binary)) throw new Error(`${binaryName(target)} missing: run bun run build`)
    const directory = join(NPM_DIST, `cli-${target.name}`)
    writePackage(directory, platformManifest(target, version))
    writeFileSync(
      join(directory, 'README.md'),
      `# ${platformPackageName(target)}\n\nThe errilo-cli binary for ${target.name}. Install [@errilo/cli](https://www.npmjs.com/package/@errilo/cli) instead: it installs this package where it runs.\n`,
    )
    const file = join(directory, 'bin', binaryFileName(target))
    copyFileSync(binary, file)
    chmodSync(file, 0o755)
  }
  console.log(`npm packages ${version} in ${NPM_DIST}`)
}
