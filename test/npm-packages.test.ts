import { describe, expect, test } from 'bun:test'
import { TARGETS } from '../scripts/build.ts'
import {
  binaryFileName,
  launcherManifest,
  platformManifest,
  platformPackageName,
} from '../scripts/npm-packages.ts'

describe('npm packages', () => {
  test('the launcher depends on every platform package, at its own version', () => {
    const manifest = launcherManifest('1.2.3')
    expect(manifest.name).toBe('@errilo/cli')
    expect(manifest.bin).toEqual({ 'errilo-cli': 'bin/errilo-cli.js' })
    expect(manifest.files).toEqual(['bin/errilo-cli.js'])
    expect(manifest.optionalDependencies).toEqual({
      '@errilo/cli-linux-x64': '1.2.3',
      '@errilo/cli-linux-arm64': '1.2.3',
      '@errilo/cli-darwin-x64': '1.2.3',
      '@errilo/cli-darwin-arm64': '1.2.3',
      '@errilo/cli-windows-x64': '1.2.3',
    })
  })

  test('a platform package is only installed where it runs, and holds only its binary', () => {
    const [linux, , , , windows] = TARGETS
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
  })

  test('the launcher finds each binary where the platform package puts it', async () => {
    const launcher = await Bun.file(`${import.meta.dir}/../npm/cli/bin/errilo-cli.js`).text()
    for (const target of TARGETS) {
      expect(launcher).toContain(`'${target.name}'`)
      expect(platformPackageName(target)).toBe(`@errilo/cli-${target.name}`)
      expect(binaryFileName(target)).toBe(
        target.name === 'windows-x64' ? 'errilo-cli.exe' : 'errilo-cli',
      )
    }
  })
})
