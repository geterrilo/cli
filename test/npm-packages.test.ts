import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TARGETS, type Target } from '../scripts/build.ts'
import {
  binaryFileName,
  launcherManifest,
  platformManifest,
  platformPackageName,
} from '../scripts/npm-packages.ts'

const byName = (name: string) => TARGETS.find((target) => target.name === name) as Target

describe('npm packages', () => {
  test('the launcher depends on every platform package, at its own version', () => {
    const manifest = launcherManifest('1.2.3')
    expect(manifest.name).toBe('@errilo/cli')
    expect(manifest.bin).toEqual({ 'errilo-cli': 'bin/errilo-cli.js' })
    expect(manifest.files).toEqual(['bin/errilo-cli.js'])
    expect(manifest.optionalDependencies).toEqual({
      '@errilo/cli-linux-x64': '1.2.3',
      '@errilo/cli-linux-arm64': '1.2.3',
      '@errilo/cli-linux-x64-musl': '1.2.3',
      '@errilo/cli-linux-arm64-musl': '1.2.3',
      '@errilo/cli-darwin-x64': '1.2.3',
      '@errilo/cli-darwin-arm64': '1.2.3',
      '@errilo/cli-windows-x64': '1.2.3',
    })
  })

  test('a platform package is only installed where it runs, and holds only its binary', () => {
    const linux = byName('linux-x64')
    const windows = byName('windows-x64')
    expect(platformManifest(linux, '1.2.3')).toMatchObject({
      name: '@errilo/cli-linux-x64',
      version: '1.2.3',
      os: ['linux'],
      cpu: ['x64'],
      libc: ['glibc'],
      files: ['bin/errilo-cli'],
    })
    expect(platformManifest(windows, '1.2.3')).toMatchObject({
      os: ['win32'],
      cpu: ['x64'],
      files: ['bin/errilo-cli.exe'],
    })
    expect(platformManifest(windows, '1.2.3')).not.toHaveProperty('libc')
    // Alpine gets the musl packages, and only Alpine: npm skips them on glibc, and the reverse.
    for (const arch of ['x64', 'arm64']) {
      expect(platformManifest(byName(`linux-${arch}-musl`), '1.2.3')).toMatchObject({
        name: `@errilo/cli-linux-${arch}-musl`,
        os: ['linux'],
        cpu: [arch],
        libc: ['musl'],
        files: ['bin/errilo-cli'],
      })
      expect(platformManifest(byName(`linux-${arch}`), '1.2.3')).toMatchObject({ libc: ['glibc'] })
    }
  })

  test('the launcher finds each binary where the platform package puts it', async () => {
    const launcher = await Bun.file(`${import.meta.dir}/../npm/cli/bin/errilo-cli.js`).text()
    for (const target of TARGETS) {
      // The musl targets are the glibc ones plus `-musl`, added by the launcher.
      expect(launcher).toContain(`'${target.name.replace(/-musl$/, '')}'`)
      expect(platformPackageName(target)).toBe(`@errilo/cli-${target.name}`)
      expect(binaryFileName(target)).toBe(
        target.name === 'windows-x64' ? 'errilo-cli.exe' : 'errilo-cli',
      )
    }
  })

  // The launcher chooses by libc: on musl it asks for the musl package, on glibc never (and the
  // reverse). Neither package is installed here, so the package it names in its error is the choice.
  const launcherChoice = (glibcVersionRuntime: string | undefined) => {
    const dir = mkdtempSync(join(tmpdir(), 'errilo-cli-launcher-'))
    try {
      writeFileSync(
        join(dir, 'preload.js'),
        `Object.defineProperty(process, 'platform', { value: 'linux' })
Object.defineProperty(process, 'arch', { value: 'x64' })
process.report = { getReport: () => ({ header: { glibcVersionRuntime: ${JSON.stringify(glibcVersionRuntime)} } }) }
`,
      )
      const result = Bun.spawnSync(
        [process.execPath, '--preload', join(dir, 'preload.js'), launcherPath],
        { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
      )
      return { code: result.exitCode, err: result.stderr.toString() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const launcherPath = join(import.meta.dir, '..', 'npm', 'cli', 'bin', 'errilo-cli.js')

  test('the launcher picks the musl package on musl Linux, and only there', () => {
    const musl = launcherChoice(undefined)
    expect(musl.code).toBe(1)
    expect(musl.err).toContain('@errilo/cli-linux-x64-musl is not installed')

    const glibc = launcherChoice('2.39')
    expect(glibc.code).toBe(1)
    expect(glibc.err).toContain('@errilo/cli-linux-x64 is not installed')
    expect(glibc.err).not.toContain('musl')
  })
})
