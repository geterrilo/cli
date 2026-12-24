import { constants } from 'node:os'

/** How a command run for the user ended. */
export interface ChildResult {
  /** Its exit code; `128 + n` when signal `n` stopped it, `127` when it could not start. */
  exitCode: number
  signal: string | null
  /** Why it could not start. */
  spawnError?: string
}

export interface ChildOptions {
  cwd: string
  /** Its whole environment (default: the one of errilo-cli). */
  env?: Readonly<Record<string, string | undefined>>
  /** Reads its stderr as it comes, instead of leaving it to the terminal. */
  onStderr?: (text: string) => void
}

/**
 * Runs a command of the user, without a shell (its words are given as they are), with the stdin
 * and stdout of errilo-cli. SIGINT and SIGTERM are passed on to it. Never throws.
 */
export async function runChild(
  command: readonly string[],
  { cwd, env, onStderr }: ChildOptions,
): Promise<ChildResult> {
  try {
    const child = Bun.spawn([...command], {
      cwd,
      ...(env ? { env: { ...env } } : {}),
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: onStderr ? 'pipe' : 'inherit',
    })
    const onInt = () => child.kill('SIGINT')
    const onTerm = () => child.kill('SIGTERM')
    process.on('SIGINT', onInt)
    process.on('SIGTERM', onTerm)
    try {
      if (onStderr && child.stderr) {
        const decoder = new TextDecoder()
        for await (const chunk of child.stderr) onStderr(decoder.decode(chunk, { stream: true }))
      }
      const exitCode = await child.exited
      const signal = typeof child.signalCode === 'string' ? child.signalCode : null
      if (!signal) return { exitCode, signal }
      return { exitCode: 128 + (constants.signals[signal as NodeJS.Signals] ?? 1), signal }
    } finally {
      process.off('SIGINT', onInt)
      process.off('SIGTERM', onTerm)
    }
  } catch (error) {
    const spawnError = error instanceof Error ? error.message : String(error)
    return { exitCode: 127, signal: null, spawnError }
  }
}
