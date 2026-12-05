import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDebugIdComment } from '../src/sourcemap/debug-id.ts'
import { runCli } from './helpers.ts'

// The injected bundles run, then the Sentry SDK's own code (@sentry/core, MIT) maps each
// file to its debug ID: what the SDK sends with an error.
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'errilo-cli-runtime-'))
  cpSync(join(import.meta.dir, 'fixtures'), dir, { recursive: true })
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test.each([
  ['vite', 'assets/index-BKk9B9tW.js'],
  ['webpack', 'main.js'],
])('the SDK finds the debug ID of the injected %s bundle', async (bundler, file) => {
  expect((await runCli(['sourcemap', 'inject', join(dir, bundler)])).code).toBe(0)
  const bundle = join(dir, bundler, file)
  const debugId = readDebugIdComment(readFileSync(bundle, 'utf8'))

  const check = join(dir, `check-${bundler}.mjs`)
  writeFileSync(
    check,
    `import { createStackParser, getFilenameToDebugIdMap } from '@sentry/core'
import { nodeStackLineParser } from '@sentry/core/server'
// The fixture throws on purpose: the snippet must register the ID before the error.
try { await import(${JSON.stringify(Bun.pathToFileURL(bundle).href)}) } catch {}
const parser = createStackParser(nodeStackLineParser())
process.stdout.write(JSON.stringify(getFilenameToDebugIdMap(parser)))`,
  )
  const result = Bun.spawnSync([process.execPath, check], {
    cwd: join(import.meta.dir, '..'),
    env: { ...process.env, NODE_PATH: join(import.meta.dir, '..', 'node_modules') },
  })
  expect(result.stderr.toString()).toBe('')
  const map = JSON.parse(result.stdout.toString()) as Record<string, string>
  const entries = Object.entries(map)
  expect(entries).toHaveLength(1)
  const [filename, id] = entries[0] as [string, string]
  expect(id).toBe(debugId as string)
  expect(filename.replaceAll('\\', '/')).toEndWith(file)
})
