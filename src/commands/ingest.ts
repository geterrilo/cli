import { createReadStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseCommandArgs } from '../args.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { type Dsn, parseDsn } from '../ingest/dsn.ts'
import { detectFormat, FORMATS, type Format, toEvent } from '../ingest/formats.ts'
import { sendEvent } from '../ingest/send.ts'
import type { Command, CommandContext } from './types.ts'

/** A longer line is not a log line errilo-cli sends (Errilo refuses events over 1 MiB). */
const MAX_LINE_BYTES = 512 * 1024

const HELP = `Usage: errilo-cli ingest <file>... [options]

Read existing JSON logs (pino, winston, bunyan: one JSON object per line) and send their errors to
Errilo, without installing an SDK. Only error and fatal lines are sent, with their stack trace,
original timestamp and the other fields in 'extra'; info, debug and warn lines never are.

Options:
  --dsn <dsn>                The DSN of the project (default: ERRILO_DSN, then SENTRY_DSN)
  --format <format>          pino, winston, bunyan or auto (default: auto, line by line)
  --release <release>        Release of the events
  --environment <env>        Environment of the events
  -n, --dry-run              Print the events as JSON, one per line, without sending them

Nothing is sent without a DSN. Errilo's rate limits are respected: errilo-cli waits when asked,
and stops when the quota of the organization is exceeded.`

interface Counts {
  lines: number
  errors: number
  belowError: number
  notLog: number
  sent: number
  refused: number
}

export const ingestCommand: Command = {
  name: 'ingest',
  summary: 'Send the errors of JSON logs (pino, winston, bunyan) to Errilo, without an SDK',
  help: HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('ingest', args, {
      dsn: { type: 'string' },
      format: { type: 'string' },
      release: { type: 'string' },
      environment: { type: 'string' },
      'dry-run': { type: 'boolean', short: 'n' },
    })
    if (positionals.length === 0) throw new UsageError('ingest needs at least one log file')
    const format = values.format ?? 'auto'
    if (format !== 'auto' && !(FORMATS as readonly string[]).includes(format)) {
      throw new UsageError(`invalid --format '${format}': expected ${FORMATS.join(', ')} or auto`)
    }
    for (const file of positionals) {
      if (!existsSync(file)) throw new CliError(`file '${file}' does not exist`)
    }
    const dryRun = values['dry-run'] === true
    const dsn = dryRun ? undefined : resolveDsn(values.dsn, context)

    const counts: Counts = { lines: 0, errors: 0, belowError: 0, notLog: 0, sent: 0, refused: 0 }
    let quota: string | undefined
    const reasons = new Map<string, number>()

    for (const file of positionals) {
      const lines = createInterface({
        input: createReadStream(file),
        crlfDelay: Number.POSITIVE_INFINITY,
      })
      for await (const line of lines) {
        if (line.trim() === '') continue
        counts.lines++
        const record = parseLine(line)
        const lineFormat = record && (format === 'auto' ? detectFormat(record) : (format as Format))
        if (!record || !lineFormat) {
          counts.notLog++
          continue
        }
        const conversion = toEvent(record, lineFormat, {
          release: values.release,
          environment: values.environment,
        })
        if (conversion.kind === 'ignored') {
          counts.belowError++
          continue
        }
        counts.errors++
        if (dryRun) {
          context.io.stdout(`${JSON.stringify(conversion.event)}\n`)
          continue
        }
        if (quota) {
          counts.refused++
          continue
        }
        const result = await sendEvent(dsn as Dsn, conversion.event, context.logger, context.sleep)
        if (result.status === 'sent') counts.sent++
        else {
          counts.refused++
          reasons.set(result.reason, (reasons.get(result.reason) ?? 0) + 1)
          if (result.status === 'quota') {
            quota = result.reason
            context.logger.warn(
              'the quota of the organization is exceeded: the remaining errors are not sent',
            )
          }
        }
      }
    }

    const summary = [
      `Read ${counts.lines} line${counts.lines === 1 ? '' : 's'}`,
      `${counts.errors} error${counts.errors === 1 ? '' : 's'}`,
      `${counts.belowError + counts.notLog} ignored (${counts.belowError} below error level, ${counts.notLog} not a JSON log line)`,
    ]
    if (dryRun) summary.push('nothing sent (dry run)')
    else summary.push(`${counts.sent} sent to ${(dsn as Dsn).display}`, `${counts.refused} refused`)
    context.io[dryRun ? 'stderr' : 'stdout'](`${summary.join(', ')}\n`)
    for (const [reason, count] of reasons) {
      context.logger.warn(`${count} refused by Errilo: ${reason}`)
    }
    return counts.refused > 0 ? ExitCode.Error : ExitCode.Success
  },
}

function parseLine(line: string): Record<string, unknown> | undefined {
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return undefined
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** `--dsn`, then `ERRILO_DSN`, then `SENTRY_DSN`: never a guess, nothing is sent without one. */
function resolveDsn(flag: string | undefined, context: CommandContext): Dsn {
  if (flag) return parseDsn(flag, '--dsn')
  for (const name of ['ERRILO_DSN', 'SENTRY_DSN']) {
    const value = context.env[name]
    if (value) return parseDsn(value, name)
  }
  throw new CliError(
    'no DSN: pass --dsn, or set ERRILO_DSN or SENTRY_DSN (Errilo, project settings, Client keys)',
  )
}
