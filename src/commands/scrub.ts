import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { FILTERED, scrubEventPayload, scrubFeedbackPayload } from '@errilo/scrub'
import packageJson from '../../package.json' with { type: 'json' }
import { parseCommandArgs } from '../args.ts'
import { clean } from '../dev/render.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { type Change, diffScrubbed } from '../scrub/diff.ts'
import { readScrubInput, type ScrubItem } from '../scrub/read.ts'
import type { Command, CommandContext } from './types.ts'

/** The pinned version: the rules this errilo-cli applies. */
const RULES = `@errilo/scrub ${packageJson.dependencies['@errilo/scrub']}`

const HELP = `Usage: errilo-cli scrub <file> [options]

Show what Errilo filters out of an event before it stores anything: passwords, tokens, cookies,
emails, IP addresses, card numbers... Each changed value is listed with its result:
  errilo-cli scrub event.json

<file> is the JSON of an event or of a user feedback, or a Sentry envelope (gzip accepted); '-'
reads the standard input. Nothing is sent and the file is not changed: no account, no token, no
network.

Options:
  --json           Print what Errilo would store, as JSON, one line per event, instead of the list
  --truncate-ip    As for a project that truncates IP addresses: user.ip_address keeps its network
  --show-values    Also show each value before filtering (secrets included: not in a CI log)
  -n, --dry-run    Accepted, changes nothing: the command only ever shows

The rules are the ones of Errilo's ingestion, published: ${RULES}
(https://github.com/geterrilo/scrub). An event exported from Sentry or Errilo was already scrubbed
once: what is listed is what Errilo would filter on top.`

/** Changes listed per event; the others are counted. */
const MAX_CHANGES = 200
const MAX_VALUE = 160
/** Text kept before the first thing to see in a long value. */
const LEAD = 40
const MAX_PATH_WIDTH = 44

export const scrubCommand: Command = {
  name: 'scrub',
  summary: 'Show what Errilo filters out of an event (secrets, personal data), without sending it',
  help: HELP,
  noToken: true,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('scrub', args, {
      'dry-run': { type: 'boolean', short: 'n' },
      json: { type: 'boolean' },
      'truncate-ip': { type: 'boolean' },
      'show-values': { type: 'boolean' },
    })
    const [file, ...others] = positionals
    if (file === undefined) {
      throw new UsageError('scrub needs a file: errilo-cli scrub <event.json> (- for stdin)')
    }
    if (others.length > 0) throw new UsageError('scrub takes one file')
    if (values.json && values['show-values']) {
      throw new UsageError('--show-values does not go with --json, which prints the result only')
    }

    const name = file === '-' ? 'standard input' : clean(file, 200)
    const input = readScrubInput(await readInput(file, name, context), name)
    const options = { truncateIp: values['truncate-ip'] === true }
    for (const item of input.items) {
      const { payload, json } = scrub(item, options)
      if (values.json) {
        context.io.stdout(`${json}\n`)
        continue
      }
      const changes = diffScrubbed(item.payload, payload)
      context.io.stdout(render(item, changes, values['show-values'] === true))
    }
    if (input.others.length > 0) {
      context.logger.warn(
        `not shown: ${input.others.map((type) => clean(type, 40)).join(', ')} (this command covers events and feedback)`,
      )
    }
    if (!values.json) {
      context.io.stdout(`Rules: ${RULES}, the ones of Errilo's ingestion. Nothing was sent.\n`)
    }
    return ExitCode.Success
  },
}

const scrub = ({ type, payload }: ScrubItem, options: { truncateIp: boolean }) =>
  type === 'feedback' ? scrubFeedbackPayload(payload, options) : scrubEventPayload(payload, options)

async function readInput(file: string, name: string, { cwd }: CommandContext): Promise<Uint8Array> {
  if (file === '-') return Bun.stdin.bytes()
  try {
    return readFileSync(resolve(cwd, file))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new CliError(`cannot read ${name}${code ? ` (${code})` : ''}`)
  }
}

/** A value on one line; a long one is cut around `focus`, the index of what matters in it. */
function excerpt(value: unknown, focus: number): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  if (text.length <= MAX_VALUE || focus <= LEAD) return clean(text, MAX_VALUE)
  return `…${clean(text.slice(focus - LEAD), MAX_VALUE)}`
}

/** Index of the first character that differs. */
function firstDifference(a: string, b: string): number {
  let index = 0
  while (index < a.length && a[index] === b[index]) index++
  return index
}

function render({ type }: ScrubItem, changes: readonly Change[], showValues: boolean): string {
  if (changes.length === 0) return `${type}: nothing to filter\n\n`
  const shown = changes.slice(0, MAX_CHANGES)
  const paths = shown.map(({ path }) => clean(path, 200))
  const width = Math.min(MAX_PATH_WIDTH, Math.max(...paths.map((path) => path.length)))
  const lines = [`${type}: ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`, '']
  for (const [index, { before, after }] of shown.entries()) {
    const path = (paths[index] as string).padEnd(width)
    const marker = typeof after === 'string' ? Math.max(0, after.indexOf(FILTERED)) : 0
    lines.push(`  ${path}  ${excerpt(after, marker)}`)
    if (!showValues) continue
    const focus =
      typeof before === 'string' && typeof after === 'string' ? firstDifference(before, after) : 0
    lines.push(`  ${' '.repeat(width)}  was: ${excerpt(before, focus)}`)
  }
  if (changes.length > shown.length) {
    lines.push(`  and ${changes.length - shown.length} more (--json prints the whole result)`)
  }
  return `${lines.join('\n')}\n\n`
}
