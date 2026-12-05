import type { Command } from './commands/types.ts'
import { DEFAULT_LOG_LEVEL, LOG_LEVELS } from './logger.ts'
import { VERSION } from './version.ts'

export function formatHelp(commands: readonly Command[]): string {
  const width = Math.max(...commands.map((command) => command.name.length))
  const list = commands
    .map((command) => `  ${command.name.padEnd(width)}  ${command.summary}`)
    .join('\n')
  return `errilo-cli ${VERSION}
Errilo CLI: a drop-in replacement for Sentry CLI, plus commands Sentry does not have.

Usage: errilo-cli [options] <command> [args]

Commands:
${list}

Options:
  -h, --help               Show help
  -V, --version            Show the version
  --log-level <level>      ${LOG_LEVELS.join(', ')} (default: ${DEFAULT_LOG_LEVEL})
  -v, --verbose            Same as --log-level debug
  --org <slug>             Organization (overrides SENTRY_ORG)
  --project <slug>         Project, or <org>/<project> (overrides SENTRY_PROJECT)

Exit codes:
  0  success
  1  error
  2  invalid command line

Run 'errilo-cli help <command>' for help on a command.
`
}

export function formatCommandHelp(command: Command): string {
  return `${command.help}\n`
}
