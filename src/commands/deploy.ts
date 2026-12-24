import { unexpectedWord } from '../args.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { CHECK_HELP, check } from './deploy-check.ts'
import type { Command } from './types.ts'

export const deployCommand: Command = {
  name: 'deploy',
  summary: 'Check that a deployed release does not break',
  help: `Usage: errilo-cli deploy <subcommand> [options]

Subcommands:
  check [<org>/]<version>  Check the health of a release since a point in time

Run 'errilo-cli deploy check --help' for the options. To record a deploy, use
'errilo-cli release deploy'.`,
  handlesHelp: true,
  run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${deployCommand.help}\n`)
      return ExitCode.Success
    }
    if (name === undefined) throw new UsageError('deploy needs a subcommand: check')
    if (name !== 'check') {
      throw new UsageError(
        `unknown subcommand 'deploy ${unexpectedWord(name)}' (available: check; to record a deploy, use 'errilo-cli release deploy')`,
      )
    }
    if (rest.includes('--help')) {
      context.io.stdout(`${CHECK_HELP}\n`)
      return ExitCode.Success
    }
    return check(rest, context)
  },
}
