import { type RunOptions, run } from '../src/cli.ts'
import type { Io } from '../src/io.ts'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Runs the CLI in process and captures what it writes. The environment is empty unless
 * given, so that the developer's own SENTRY_* variables never leak into a test.
 */
export async function runCli(
  argv: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  let stdout = ''
  let stderr = ''
  const io: Io = {
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  }
  const code = await run(argv, io, { env: {}, ...options })
  return { code, stdout, stderr }
}
