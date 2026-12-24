import { parseArgs } from 'node:util'
import { UsageError } from './errors.ts'

type OptionSpec = { type: 'string' | 'boolean'; multiple?: boolean; short?: string }

/**
 * Parses the arguments of a command with `node:util`'s `parseArgs`, strict, and turns its
 * errors into usage errors.
 */
export function parseCommandArgs<const T extends Record<string, OptionSpec>>(
  command: string,
  args: readonly string[],
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new UsageError(`${command}: ${message.replace(/\. To specify .*$/s, '')}`)
  }
}

/**
 * A word that the command line should not hold, for an error: an option is only named, since its
 * value may be a secret (`--token=x` gives `--token`, `-px` gives `-p…`).
 */
export function unexpectedWord(word: string): string {
  if (word.startsWith('--')) return word.split('=', 1)[0] as string
  return /^-[^-]./.test(word) ? `${word.slice(0, 2)}…` : word
}

/** Values of a repeatable option that also accepts comma-separated lists: `--ext .js,.mjs --ext .cjs`. */
export function splitList(values: readonly string[] | undefined): string[] {
  return (values ?? [])
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '')
}
