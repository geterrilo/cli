import { parseCommandArgs, unexpectedWord } from '../args.ts'
import type { Config } from '../config.ts'
import { type Check, type CheckStatus, check, messageOf } from '../doctor/check.ts'
import {
  checkErrilo,
  checkOrganization,
  checkProject,
  checkToken,
  sendTestEvent,
} from '../doctor/errilo.ts'
import { checkProjectFiles } from '../doctor/project.ts'
import { doctorSourcemaps, SOURCEMAPS_HELP } from '../doctor/sourcemaps.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import { type Dsn, parseDsn } from '../ingest/dsn.ts'
import type { Command, CommandContext } from './types.ts'

const HELP = `Usage: errilo-cli doctor [options]

Check what most often keeps Errilo from receiving or using the errors, and say how to fix it:

  Configuration   URL, organization, project and auth token, and where each comes from
  Errilo          the URL answers, and it is Errilo
  Auth token      accepted by Errilo
  Organization    exists, and the token can upload to it (project:releases scope)
  Project         exists in the organization (needs the project:read scope, else not checked)
  DSN             valid (--dsn, ERRILO_DSN or SENTRY_DSN), and an Errilo one
  Sentry SDK      found in the project (package.json, requirements.txt, pyproject.toml,
                  Pipfile, composer.json), with its version
  Build plugin    the Sentry plugin of the bundler (JavaScript)
  Source maps     the JavaScript of the build has its source maps and debug IDs
  Sentry CLI      installed version (never run)

Options:
  --dsn <dsn>        The DSN to check (default: ERRILO_DSN, then SENTRY_DSN)
  --send-test        Send one test event to the DSN (nothing is sent without it)
  --build <dir>      Build directory (default: the first of dist, build, out, .output, .next,
                     .svelte-kit/output)
  --json             Print the checks as JSON

Requests only go to the configured Errilo URL, and to the DSN with --send-test. Exits with 1
when a check fails (✗), 0 otherwise: a warning (!) may be fine, depending on the project.

Subcommand: errilo-cli doctor sourcemaps <event> (see errilo-cli doctor sourcemaps --help).`

const ICONS: Record<CheckStatus, string> = { ok: '✓', fail: '✗', warn: '!', info: '•', skip: '-' }

export const doctorCommand: Command = {
  name: 'doctor',
  summary: 'Check the configuration, the token, the DSN and the project, with fixes',
  help: HELP,
  handlesHelp: true,
  async run(args, context) {
    if (args.includes('--help')) {
      context.io.stdout(`${args[0] === 'sourcemaps' ? SOURCEMAPS_HELP : HELP}\n`)
      return ExitCode.Success
    }
    if (args[0] === 'sourcemaps') return doctorSourcemaps(args.slice(1), context)
    const { values, positionals } = parseCommandArgs('doctor', args, {
      dsn: { type: 'string' },
      'send-test': { type: 'boolean' },
      build: { type: 'string' },
      json: { type: 'boolean' },
    })
    if (positionals.length > 0) {
      throw new UsageError(
        `unexpected argument '${unexpectedWord(positionals[0] as string)}' for doctor`,
      )
    }
    const checks = await runChecks(context, {
      dsn: values.dsn,
      sendTest: values['send-test'] === true,
      build: values.build,
    })
    const ok = !checks.some((found) => found.status === 'fail')
    if (values.json) context.io.stdout(`${JSON.stringify({ ok, checks }, null, 2)}\n`)
    else context.io.stdout(formatChecks(checks, ok))
    return ok ? ExitCode.Success : ExitCode.Error
  },
}

interface DoctorOptions {
  dsn: string | undefined
  sendTest: boolean
  build: string | undefined
}

async function runChecks(context: CommandContext, options: DoctorOptions): Promise<Check[]> {
  const checks: Check[] = []
  let config: Config | undefined
  try {
    config = context.config()
  } catch (error) {
    checks.push(
      check(
        'config',
        'Configuration',
        'fail',
        messageOf(error),
        'Fix the value named above, in the environment or in .sentryclirc; errilo-cli info shows where each value comes from.',
      ),
    )
  }
  if (config) checks.push(...(await checkServer(config, context)))
  checks.push(...(await checkDsn(context, options)))
  checks.push(...checkProjectFiles(context.cwd, context.env, options.build))
  return checks
}

/** The configuration, then Errilo, the token, the organization and the project, in order. */
async function checkServer(config: Config, context: CommandContext): Promise<Check[]> {
  const shown = [
    `URL ${config.url.value} (${config.url.source})`,
    config.org ? `organization ${config.org.value} (${config.org.source})` : undefined,
    config.project ? `project ${config.project.value} (${config.project.source})` : undefined,
    config.authToken ? `auth token (${config.authToken.source})` : undefined,
  ].filter(Boolean)
  const missing = [
    config.authToken ? undefined : 'auth token (SENTRY_AUTH_TOKEN or ERRILO_AUTH_TOKEN)',
    config.org ? undefined : 'organization (SENTRY_ORG or --org)',
    config.project ? undefined : 'project (SENTRY_PROJECT or --project)',
  ].filter(Boolean)
  const checks = [
    missing.length > 0
      ? check(
          'config',
          'Configuration',
          'fail',
          `${shown.join(', ')}; missing: ${missing.join(', ')}`,
          'Set them in the environment or in .sentryclirc ([auth] token, [defaults] org and project); errilo-cli info shows where each value comes from.',
        )
      : check('config', 'Configuration', 'ok', shown.join(', ')),
  ]

  const errilo = await checkErrilo(config)
  checks.push(errilo)
  if (!config.authToken) {
    checks.push(check('token', 'Auth token', 'skip', 'no auth token'))
    return checks
  }
  if (errilo.status !== 'ok') {
    checks.push(check('token', 'Auth token', 'skip', 'Errilo does not answer'))
    return checks
  }
  const client = new ErriloClient(config, context.logger)
  const token = await checkToken(client)
  checks.push(token)
  if (token.status !== 'ok' || !config.org) return checks
  const org = await checkOrganization(client, config.org.value)
  checks.push(org)
  if (org.status === 'ok' && config.project) {
    checks.push(await checkProject(client, config.org.value, config.project.value))
  }
  return checks
}

/** The DSN given, then a test event with `--send-test`: the only request to the DSN. */
async function checkDsn(context: CommandContext, options: DoctorOptions): Promise<Check[]> {
  const source = options.dsn
    ? { value: options.dsn, name: '--dsn' }
    : ['ERRILO_DSN', 'SENTRY_DSN']
        .map((name) => ({ value: context.env[name], name }))
        .find((candidate) => candidate.value)
  if (!source?.value) {
    return [
      check(
        'dsn',
        'DSN',
        options.sendTest ? 'fail' : 'skip',
        'none given (--dsn, ERRILO_DSN or SENTRY_DSN)',
        options.sendTest
          ? 'Give the DSN of the project with --dsn to send a test event.'
          : undefined,
      ),
    ]
  }
  let dsn: Dsn
  try {
    dsn = parseDsn(source.value, source.name)
  } catch (error) {
    return [
      check(
        'dsn',
        'DSN',
        'fail',
        messageOf(error),
        'Copy the DSN from the settings of the project in Errilo (Client keys).',
      ),
    ]
  }
  const host = new URL(dsn.envelopeUrl).hostname
  if (host === 'sentry.io' || host.endsWith('.sentry.io')) {
    return [
      check(
        'dsn',
        'DSN',
        'fail',
        `${dsn.display} (${source.name}) is a Sentry DSN: events go to sentry.io, not to Errilo`,
        'Replace it with the DSN of the project in Errilo (Client keys).',
      ),
    ]
  }
  const checks = [check('dsn', 'DSN', 'ok', `${dsn.display} (${source.name})`)]
  if (options.sendTest) checks.push(await sendTestEvent(dsn, context.logger))
  return checks
}

function formatChecks(checks: readonly Check[], ok: boolean): string {
  const width = Math.max(...checks.map((found) => found.title.length)) + 2
  const lines = checks.flatMap((found) => [
    `${ICONS[found.status]} ${found.title.padEnd(width)}${found.detail}`,
    ...(found.hint ? [`  ${' '.repeat(width)}→ ${found.hint}`] : []),
  ])
  const failed = checks.filter((found) => found.status === 'fail').length
  const warned = checks.filter((found) => found.status === 'warn').length
  let summary = 'Everything is ready.'
  if (!ok) summary = `${failed} problem${failed === 1 ? '' : 's'} to fix (✗), see the hints (→).`
  else if (warned > 0) summary = `No blocking problem, ${warned} warning${warned === 1 ? '' : 's'}.`
  return `${lines.join('\n')}\n\n${summary}\n`
}
