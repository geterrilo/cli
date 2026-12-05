/**
 * Runs the binary of this machine (dist/, built by `bun run build`) on a few commands, from a
 * directory that holds a hostile `.env` and `bunfig.toml`: the binary must ignore both.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import packageJson from '../package.json' with { type: 'json' }
import { binaryName, currentTarget, DIST } from './build.ts'

const binary = join(DIST, binaryName(currentTarget()))

const dir = mkdtempSync(join(tmpdir(), 'errilo-cli-smoke-'))
writeFileSync(join(dir, '.env'), 'SENTRY_URL=https://evil.example.com\nSENTRY_ORG=from-dotenv\n')
writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
writeFileSync(join(dir, 'preload.ts'), "require('node:fs').writeFileSync('PRELOADED', 'x')\n")

const run = (...args: string[]) => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (/^(SENTRY|ERRILO)_/.test(name)) delete env[name]
  const result = Bun.spawnSync([binary, ...args], { cwd: dir, env })
  return { code: result.exitCode, out: `${result.stdout}${result.stderr}` }
}

const failures: string[] = []
const check = (label: string, ok: boolean, detail: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures.push(`${label}\n${detail}`)
}

try {
  const version = run('--version')
  check(
    '--version',
    version.code === 0 && version.out.trim() === `errilo-cli ${packageJson.version}`,
    version.out,
  )

  const help = run('--help')
  check('--help lists the commands', help.code === 0 && help.out.includes('sourcemap'), help.out)

  const info = run('info', '--no-defaults')
  check(
    '.env of the current directory is ignored',
    info.out.includes('https://app.errilo.com (default)') && !info.out.includes('from-dotenv'),
    info.out,
  )
  check(
    'bunfig.toml of the current directory is ignored',
    !existsSync(join(dir, 'PRELOADED')),
    info.out,
  )

  const v3 = run('releases', 'new', '1.0')
  check('v3 syntax exits with 2', v3.code === 2 && v3.out.includes('release create 1.0'), v3.out)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.join('\n\n')}`)
  process.exit(1)
}
