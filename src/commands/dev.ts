import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseCommandArgs, unexpectedWord } from '../args.ts'
import { startDevServer } from '../dev/server.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { BUILD_DIRECTORIES } from '../sourcemap/files.ts'
import type { Command } from './types.ts'

const DEFAULT_PORT = 8031
const LOCAL_HOST = '127.0.0.1'
const LOOPBACK = new Set([LOCAL_HOST, '::1'])

const HELP = `Usage: errilo-cli dev [options]

See the errors of your app in the terminal while you develop: no account, no quota, nothing sent
anywhere. errilo-cli dev runs a local server that takes the events of the Sentry SDKs, and prints
the DSN to give to the app (SENTRY_DSN). Each error is shown with its message, its stack trace
(mapped back to the source when the source maps of the build are found) and its breadcrumbs.

Options:
  --port <port>     Port to listen on (default: ${DEFAULT_PORT}; 0: any free port)
  --host <host>     Address to listen on (default: ${LOCAL_HOST}, this machine only)
  --build <dir>     Build directory whose source maps map the frames back (repeatable; default:
                    the ones found among ${BUILD_DIRECTORIES.join(', ')})

Stop with Ctrl+C. Events are only printed: they are never kept nor sent to Errilo.`

export const devCommand: Command = {
  name: 'dev',
  noToken: true,
  summary: 'See the errors of your app in the terminal while you develop, without sending them',
  help: HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('dev', args, {
      port: { type: 'string' },
      host: { type: 'string' },
      build: { type: 'string', multiple: true },
    })
    if (positionals.length > 0) {
      throw new UsageError(
        `unexpected argument '${unexpectedWord(positionals[0] as string)}' for dev`,
      )
    }
    if (
      values.port !== undefined &&
      (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65_535)
    ) {
      throw new UsageError(`invalid --port '${values.port}': expected 0 to 65535`)
    }
    const port = values.port === undefined ? DEFAULT_PORT : Number(values.port)
    const host = values.host ?? LOCAL_HOST
    const builds = (values.build ?? BUILD_DIRECTORIES).filter(
      (directory) => values.build !== undefined || existsSync(resolve(context.cwd, directory)),
    )

    const server = startDevServer(
      { port, host, buildDirectories: builds.map((directory) => resolve(context.cwd, directory)) },
      context.io,
    )
    context.io.stderr(
      `errilo-cli dev listens on ${server.url}\n` +
        `Give this DSN to your app: SENTRY_DSN=${server.dsn}\n` +
        (builds.length > 0
          ? `Source maps read from: ${builds.join(', ')}\n`
          : 'No build directory found: frames are shown as the SDK sends them (--build <dir>).\n') +
        'Nothing is sent to Errilo. Stop with Ctrl+C.\n\n',
    )
    if (!LOOPBACK.has(host)) {
      context.logger.warn(`listening on ${host}: other machines may be able to send events here`)
    }
    await new Promise<void>((done) => {
      const stop = () => {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        done()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
    server.stop()
    return ExitCode.Success
  },
}
