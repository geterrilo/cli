import { describe, expect, test } from 'bun:test'
import packageJson from '../package.json' with { type: 'json' }
import { parseLine } from '../src/cli.ts'
import { commands } from '../src/commands/index.ts'
import type { Command } from '../src/commands/types.ts'
import { CliError } from '../src/errors.ts'
import { runCli } from './helpers.ts'

const echo: Command = {
  name: 'echo',
  summary: 'Print its arguments',
  help: 'Usage: errilo-cli echo [args]',
  run(args, { io, logger }) {
    logger.info('echoing')
    io.stdout(`${args.join(' ')}\n`)
    return 0
  },
}

const failing: Command = {
  name: 'fail',
  summary: 'Always fails',
  help: 'Usage: errilo-cli fail',
  run() {
    throw new CliError('something went wrong')
  },
}

const crashing: Command = {
  name: 'crash',
  summary: 'Throws an unexpected error',
  help: 'Usage: errilo-cli crash',
  run() {
    throw new TypeError('boom')
  },
}

const testCommands = [...commands, echo, failing, crashing]

describe('--version', () => {
  test('prints the package version', async () => {
    const result = await runCli(['--version'])
    expect(result).toEqual({ code: 0, stdout: `errilo-cli ${packageJson.version}\n`, stderr: '' })
  })

  test('accepts -V', async () => {
    expect((await runCli(['-V'])).code).toBe(0)
  })
})

describe('--help', () => {
  test('lists the commands and the exit codes on stdout', async () => {
    const result = await runCli(['--help'], testCommands)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    for (const command of testCommands) {
      expect(result.stdout).toContain(`  ${command.name}`)
      expect(result.stdout).toContain(command.summary)
    }
    expect(result.stdout).toContain('Exit codes:')
  })

  test('shows the help of a command', async () => {
    const result = await runCli(['echo', '--help'], testCommands)
    expect(result).toEqual({ code: 0, stdout: `${echo.help}\n`, stderr: '' })
  })

  test('help <command> shows the help of a command', async () => {
    const result = await runCli(['help', 'echo'], testCommands)
    expect(result).toEqual({ code: 0, stdout: `${echo.help}\n`, stderr: '' })
  })

  test('help alone lists the commands', async () => {
    const result = await runCli(['help'], testCommands)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Commands:')
  })

  test('without a command, prints the help on stderr and exits with 2', async () => {
    const result = await runCli([])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Usage: errilo-cli')
  })
})

describe('usage errors exit with 2', () => {
  test.each([
    [['nope'], "unknown command 'nope'"],
    [['--nope'], "unknown option '--nope'"],
    [['help', 'nope'], "unknown command 'nope'"],
    [['--log-level'], '--log-level needs a value'],
    [['--log-level', 'loud', 'echo'], "invalid log level 'loud'"],
  ])('%p', async (argv, message) => {
    const result = await runCli(argv, testCommands)
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`error: ${message}`)
    expect(result.stderr).toContain("Run 'errilo-cli --help' for usage.")
  })
})

describe('commands', () => {
  test('receive their arguments, global options removed', async () => {
    const result = await runCli(
      ['--log-level', 'error', 'echo', 'a', '--log-level=error', 'b'],
      testCommands,
    )
    expect(result).toEqual({ code: 0, stdout: 'a b\n', stderr: '' })
  })

  test('receive everything after -- untouched', async () => {
    const result = await runCli(['echo', '--', '--help'], testCommands)
    expect(result).toEqual({ code: 0, stdout: '-- --help\n', stderr: '' })
  })

  test('a CliError exits with 1 and a single message', async () => {
    const result = await runCli(['fail'], testCommands)
    expect(result).toEqual({ code: 1, stdout: '', stderr: 'error: something went wrong\n' })
  })

  test('an unexpected error exits with 1 without a stack trace by default', async () => {
    const result = await runCli(['crash'], testCommands)
    expect(result).toEqual({ code: 1, stdout: '', stderr: 'error: boom\n' })
  })

  test('--log-level debug shows the stack trace of an unexpected error', async () => {
    const result = await runCli(['--log-level', 'debug', 'crash'], testCommands)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('DEBUG TypeError: boom')
  })
})

describe('--log-level', () => {
  test('defaults to warn: info messages are hidden', async () => {
    const result = await runCli(['echo', 'x'], testCommands)
    expect(result.stderr).toBe('')
  })

  test('info shows info messages on stderr, stdout untouched', async () => {
    const result = await runCli(['--log-level=info', 'echo', 'x'], testCommands)
    expect(result).toEqual({ code: 0, stdout: 'x\n', stderr: 'INFO echoing\n' })
  })
})

describe('parseLine', () => {
  test('takes the first positional argument as the command', () => {
    expect(parseLine(['-V', 'release', 'create', '1.0.0'])).toEqual({
      help: false,
      version: true,
      logLevel: 'warn',
      command: 'release',
      args: ['create', '1.0.0'],
    })
  })
})
