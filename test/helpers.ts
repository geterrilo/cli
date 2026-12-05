import { run } from '../src/cli.ts'
import type { Command } from '../src/commands/types.ts'
import type { Io } from '../src/io.ts'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs the CLI in process and captures what it writes. */
export async function runCli(
  argv: readonly string[],
  commands?: readonly Command[],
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
  const code = await run(argv, io, commands)
  return { code, stdout, stderr }
}
