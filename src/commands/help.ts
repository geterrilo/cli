import { unexpectedWord } from '../args.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { formatCommandHelp, formatHelp } from '../help.ts'
import type { Command } from './types.ts'

export const helpCommand: Command = {
  name: 'help',
  summary: 'Show help for errilo-cli or one of its commands',
  help: 'Usage: errilo-cli help [command]\n\nShow help for errilo-cli or one of its commands.',
  run(args, { io, commands }) {
    const [name, ...rest] = args
    if (rest.length > 0) throw new UsageError('help takes at most one command')
    if (name === undefined) {
      io.stdout(formatHelp(commands))
      return ExitCode.Success
    }
    const command = commands.find((candidate) => candidate.name === name)
    if (!command) throw new UsageError(`unknown command '${unexpectedWord(name)}'`)
    io.stdout(formatCommandHelp(command))
    return ExitCode.Success
  },
}
