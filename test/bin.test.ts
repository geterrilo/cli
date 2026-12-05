import { expect, test } from 'bun:test'
import packageJson from '../package.json' with { type: 'json' }

// The real entry point, as `bun run errilo-cli` starts it: exit code and streams of the process.
test('bun run errilo-cli --version', () => {
  const result = Bun.spawnSync([process.execPath, 'run', 'errilo-cli', '--version'], {
    cwd: `${import.meta.dir}/..`,
  })
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toBe(`errilo-cli ${packageJson.version}\n`)
})

test('an unknown command exits with 2', () => {
  const result = Bun.spawnSync([process.execPath, 'src/main.ts', 'nope'], {
    cwd: `${import.meta.dir}/..`,
  })
  expect(result.exitCode).toBe(2)
  expect(result.stderr.toString()).toContain("unknown command 'nope'")
})
