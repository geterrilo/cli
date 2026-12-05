import { parseCommandArgs, splitList } from '../args.ts'
import { explainUnknownSubcommand } from '../compat.ts'
import type { Config } from '../config.ts'
import { forgetLogin, readStoredLogins, saveLogin, tokenOf } from '../credentials.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient, HttpError } from '../http.ts'
import { replaceControls } from '../text.ts'
import { VERSION } from '../version.ts'
import type { Command, CommandContext } from './types.ts'

/** The device client of errilo-cli, known to Errilo (first-party clients only). */
const CLIENT_ID = 'errilo-cli'
/** The scopes of an Errilo access token. */
const SCOPES = ['org:read', 'project:read', 'project:releases', 'issues:read', 'issues:write']
/** What the commands of errilo-cli need: uploads and releases, reading projects and issues. */
const DEFAULT_SCOPES = ['project:releases', 'project:read', 'issues:read']
const READ_ONLY_SCOPES = ['org:read', 'project:read', 'issues:read']
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const TIMEOUT_MS = 30_000

const LOGIN_HELP = `Usage: errilo-cli auth login [options]

Log in to Errilo without copying a token, even over SSH: errilo-cli shows a code and a link, you
approve in the browser (Errilo, /device), and errilo-cli keeps the token it receives.

The token goes to the keychain of the system (macOS Keychain, libsecret on Linux, Windows
Credential Manager), or else to a file only you can read (~/.config/errilo-cli/credentials.json,
%APPDATA%\\errilo-cli on Windows; ERRILO_CREDENTIALS_STORE=file to use it always). It is a personal
access token, listed in Errilo (Settings, Access tokens). One login per Errilo: logging in again
replaces it.

As with Sentry CLI v4, the token of the login comes before the one of SENTRY_AUTH_TOKEN or of a
.sentryclirc, unless SENTRY_FORCE_ENV_TOKEN is set; it is only ever sent to its own Errilo.

Options:
  --token <token>    Log in with an existing access token instead ('-': read it from the input,
                     so that it stays out of the shell history)
  --url <url>        The Errilo to log in to (default: the configured one, else
                     https://app.errilo.com); it becomes the one used when none is configured
  -s, --scope <s>    Scopes to ask for (repeatable, comma-separated; default:
                     ${DEFAULT_SCOPES.join(', ')}). Errilo knows ${SCOPES.join(', ')}
  --read-only        Only read scopes (${READ_ONLY_SCOPES.join(', ')})
  --timeout <s>      Seconds to wait for the approval (default 900; Errilo's codes last 10 minutes)
  --force            Accepted for Sentry CLI v4: a login always replaces the one of its Errilo
  --no-browser       Do not open the browser, only show the link
  --json             Print {"url","user","storage"}`

const LOGOUT_HELP = `Usage: errilo-cli auth logout [options] [<account>...]

Revoke the token of errilo-cli auth login on Errilo, then forget it (keychain or file). Tokens
given by environment variables or a .sentryclirc are not touched.

Without <account>, logs out of the configured Errilo (else the active login). <account> is the
e-mail of a login, or 'all' for every login (space- or comma-separated).

Options:
  --url <url>   Only the login of this Errilo
  --local       Only forget it here, without revoking it (Errilo cannot be reached); revoke it
                then in Errilo (Settings, Access tokens)
  --json        Print {"loggedOut": [...]}`

const HELP = `Usage: errilo-cli auth <subcommand> [options]

Subcommands:
  login     Log in with a code to approve in the browser (or --token), and keep the token
  logout    Revoke the token of the login and forget it

Run 'errilo-cli auth <subcommand> --help' for the options of a subcommand.`

interface FormAnswer {
  status: number
  body: Record<string, unknown>
  retryAfter: number | undefined
}

/** The origin of an Errilo URL given on the command line. */
function originOf(value: string, option: string): string {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    url = undefined
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new UsageError(`invalid ${option} '${value}': expected https://host`)
  }
  return url.origin
}

/**
 * POST of an OAuth form to an Errilo, without a token in the headers: the endpoints of the
 * device flow and of the revocation. Never follows a redirect. Nothing of the answer is logged.
 */
async function postForm(
  origin: string,
  path: string,
  form: Record<string, string>,
): Promise<FormAnswer> {
  const url = new URL(path, `${origin}/`)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': `errilo-cli/${VERSION}`,
      },
      body: new URLSearchParams(form),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new CliError(
      `cannot reach Errilo at ${origin}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    body = {}
  }
  const retry = Number(response.headers.get('retry-after'))
  return {
    status: response.status,
    body: typeof body === 'object' && body !== null ? body : {},
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
  }
}

/** Text of the server shown on one line: no control characters, no line of its own to fake. */
function oneLine(text: string): string {
  return replaceControls(text).replace(/[\t\r\n]+/g, ' ')
}

/**
 * The device code and the token cross the network: never in clear text, except to this machine
 * (a local Errilo).
 */
function refuseCleartext(origin: string): void {
  const { protocol, hostname } = new URL(origin)
  const local =
    hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname)
  if (protocol === 'http:' && !local) {
    throw new CliError(`${origin} is not https: logging in would send the token in clear text`)
  }
}

/** An OAuth error (`error`, `error_description`), shown without anything of the request. */
function oauthError(answer: FormAnswer, what: string): CliError {
  const code = typeof answer.body.error === 'string' ? answer.body.error : `HTTP ${answer.status}`
  const description =
    typeof answer.body.error_description === 'string' ? `: ${answer.body.error_description}` : ''
  return new CliError(`${what} (${oneLine(`${code}${description}`)})`)
}

/** The e-mail of the user of a token, through `/api/v1/auth/me` of its own Errilo. */
async function userOf(origin: string, token: string, context: CommandContext) {
  const config: Config = {
    url: { value: origin, source: '--url', rank: 0 },
    authToken: { value: token, source: 'login', rank: 0 },
    org: undefined,
    project: undefined,
  }
  const response = await new ErriloClient(config, context.logger).request('api/v1/auth/me', {
    method: 'GET',
  })
  const { email } = (await response.json()) as { email?: unknown }
  return typeof email === 'string' ? email : undefined
}

/**
 * Opens the link in the browser of this machine, only from a local terminal (not over SSH, not in
 * CI), without a shell: the link is an argument, never a command line.
 */
function openBrowser(link: string, context: CommandContext): void {
  const { env } = context
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY || !process.stdout.isTTY) return
  const command =
    process.platform === 'darwin'
      ? ['open', link]
      : process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', link]
        : env.DISPLAY || env.WAYLAND_DISPLAY
          ? ['xdg-open', link]
          : undefined
  if (!command) return
  try {
    Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
  } catch {
    // No browser: the link is shown anyway.
  }
}

interface DeviceOptions {
  scopes: readonly string[]
  timeoutSeconds: number
  browser: boolean
}

/** The device flow (RFC 8628): a code to approve in Errilo, then the token. */
async function deviceFlow(origin: string, options: DeviceOptions, context: CommandContext) {
  const start = await postForm(origin, 'oauth/device_authorization', {
    client_id: CLIENT_ID,
    scope: options.scopes.join(' '),
  })
  if (start.status !== 200) throw oauthError(start, 'Errilo refused to start the login')
  const { device_code, user_code, verification_uri, verification_uri_complete } = start.body
  if (typeof device_code !== 'string' || typeof user_code !== 'string') {
    throw new CliError('Errilo answered the login without a code')
  }
  // The link comes from the server: shown and opened only on the Errilo we log in to, so that an
  // answer can never send the user to another site to type the code.
  const onErrilo = (value: unknown): value is string => {
    try {
      return typeof value === 'string' && new URL(value).origin === origin
    } catch {
      return false
    }
  }
  if (!onErrilo(verification_uri)) {
    throw new CliError(`Errilo answered a login link outside ${origin}: refused`)
  }
  const link = onErrilo(verification_uri_complete) ? verification_uri_complete : verification_uri
  context.io.stderr(
    `To log in, open ${oneLine(verification_uri)} and enter the code ${oneLine(user_code)}\n` +
      (link !== verification_uri ? `  or open ${oneLine(link)}\n` : '') +
      'Waiting for the approval in the browser (Ctrl+C to cancel)...\n',
  )
  if (options.browser) openBrowser(link, context)

  let interval =
    typeof start.body.interval === 'number' && start.body.interval > 0 ? start.body.interval : 5
  const expiresIn = typeof start.body.expires_in === 'number' ? start.body.expires_in : 600
  const deadline = Math.min(expiresIn, options.timeoutSeconds)
  let waited = 0
  let failures = 0
  while (waited < deadline) {
    const pause = Math.min(interval, deadline - waited)
    await context.sleep(pause * 1000)
    const asked = Date.now()
    let answer: FormAnswer | undefined
    try {
      answer = await postForm(origin, 'oauth/token', {
        grant_type: DEVICE_GRANT,
        device_code,
        client_id: CLIENT_ID,
      })
      failures = 0
    } catch (error) {
      // A network failure while waiting: tried again, three times in a row at most.
      failures++
      if (failures >= 3) throw error
    }
    // The time of the request counts too.
    waited += pause + (Date.now() - asked) / 1000
    if (!answer) continue
    if (answer.status === 200 && typeof answer.body.access_token === 'string') {
      return answer.body.access_token
    }
    if (answer.status === 429) {
      interval = Math.max(interval, answer.retryAfter ?? interval)
      continue
    }
    switch (answer.body.error) {
      case 'authorization_pending':
        continue
      case 'slow_down':
        interval += 5
        continue
      case 'access_denied':
        throw new CliError('the login was denied in the browser')
      case 'expired_token':
        throw new CliError(
          'the code expired before it was approved: run errilo-cli auth login again',
        )
      default:
        throw oauthError(answer, 'Errilo refused the login')
    }
  }
  throw new CliError(
    waited >= expiresIn
      ? 'the code expired before it was approved: run errilo-cli auth login again'
      : `no approval within ${options.timeoutSeconds} seconds (--timeout): run errilo-cli auth login again`,
  )
}

function scopesOf(values: { scope?: string[] | undefined; 'read-only'?: boolean | undefined }) {
  const asked = splitList(values.scope)
  if (asked.length > 0 && values['read-only']) {
    throw new UsageError('--scope and --read-only cannot be used together')
  }
  if (values['read-only']) return READ_ONLY_SCOPES
  if (asked.length === 0) return DEFAULT_SCOPES
  const unknown = asked.filter((scope) => !SCOPES.includes(scope))
  if (unknown.length > 0) {
    throw new UsageError(`unknown scope '${unknown[0]}': Errilo knows ${SCOPES.join(', ')}`)
  }
  return [...new Set(asked)]
}

const login: Command = {
  name: 'login',
  summary: 'Log in with a code to approve in the browser',
  help: LOGIN_HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('auth login', args, {
      token: { type: 'string' },
      url: { type: 'string' },
      scope: { type: 'string', short: 's', multiple: true },
      'read-only': { type: 'boolean' },
      timeout: { type: 'string' },
      force: { type: 'boolean' },
      'no-browser': { type: 'boolean' },
      json: { type: 'boolean' },
      fields: { type: 'string' },
    })
    if (positionals.length > 0) {
      throw new UsageError(
        `auth login <email> is not supported: Errilo logs in the user who approves the code (see ${'docs/differences-from-sentry-cli.md'})`,
      )
    }
    if (values.fields !== undefined) throw new UsageError('auth login --fields is not supported')
    const timeoutSeconds = values.timeout === undefined ? 900 : Number(values.timeout)
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new UsageError(`invalid --timeout '${values.timeout}': expected a number of seconds`)
    }
    const scopes = scopesOf(values)
    const configured = values.url ? undefined : context.config().url
    const origin = values.url
      ? originOf(values.url, '--url')
      : new URL((configured as { value: string }).value).origin
    refuseCleartext(origin)
    // Where the Errilo comes from, when not typed: a .sentryclirc of the repository could name it.
    if (configured && configured.source !== 'default') {
      context.io.stderr(`Logging in to ${origin} (from ${configured.source})\n`)
    }

    let token: string
    if (values.token !== undefined) {
      token = values.token
      if (token === '-') {
        context.io.stderr(`Paste an access token of ${origin} (Settings, Access tokens): `)
        token = (await context.readLine()).trim()
      }
      if (!token || /\s/.test(token)) throw new UsageError('auth login --token needs a token')
    } else {
      token = await deviceFlow(
        origin,
        { scopes, timeoutSeconds, browser: values['no-browser'] !== true },
        context,
      )
    }

    let user: string | undefined
    try {
      user = await userOf(origin, token, context)
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new CliError('Errilo refused this token: it is expired, revoked or mistyped')
      }
      if (values.token !== undefined) throw error
      user = undefined
    }
    const saved = await saveLogin(origin, token, user, context.env, context.homeDir)
    if (values.json) {
      context.io.stdout(
        `${JSON.stringify({ url: origin, user: user ?? null, storage: saved.storage }, null, 2)}\n`,
      )
    } else {
      const where = saved.storage === 'keychain' ? 'the keychain of the system' : saved.path
      context.io.stdout(
        `Logged in to ${origin}${user ? ` as ${oneLine(user)}` : ''}. Token saved in ${where}.\n`,
      )
    }
    return ExitCode.Success
  },
}

const logout: Command = {
  name: 'logout',
  summary: 'Revoke the token of the login and forget it',
  help: LOGOUT_HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('auth logout', args, {
      url: { type: 'string' },
      local: { type: 'boolean' },
      json: { type: 'boolean' },
      fields: { type: 'string' },
    })
    if (values.fields !== undefined) throw new UsageError('auth logout --fields is not supported')
    const accounts = splitList(positionals)
    const stored = readStoredLogins(context.env, context.homeDir, true)
    const urlFilter = values.url ? originOf(values.url, '--url') : undefined
    let origins: string[]
    if (accounts.length === 0) {
      origins = [urlFilter ?? new URL(context.config().url.value).origin]
    } else {
      origins = Object.keys(stored.logins).filter((origin) => {
        if (urlFilter && origin !== urlFilter) return false
        const user = stored.logins[origin]?.user
        return accounts.includes('all') || (user !== undefined && accounts.includes(user))
      })
      if (origins.length === 0) {
        throw new CliError(`no login of errilo-cli matches ${accounts.join(', ')}`)
      }
    }

    const loggedOut: { url: string; revoked: boolean }[] = []
    for (const origin of origins) {
      const entry = stored.logins[origin]
      if (!entry) continue
      // --local never reads the keychain: a keychain that does not answer cannot keep a login.
      const found = values.local
        ? undefined
        : await tokenOf(origin, entry, context.env, context.homeDir)
      if (found) {
        const answer = await postForm(origin, 'oauth/revoke', {
          token: found.token,
          client_id: CLIENT_ID,
        })
        if (answer.status !== 200) {
          throw new CliError(
            `Errilo (${origin}) did not revoke the token (HTTP ${answer.status}): it is kept. Try again, or revoke it in Errilo (Settings, Access tokens) then run errilo-cli auth logout --local`,
          )
        }
      }
      await forgetLogin(origin, context.env, context.homeDir)
      loggedOut.push({ url: origin, revoked: found !== undefined })
    }

    if (values.json) {
      context.io.stdout(`${JSON.stringify({ loggedOut }, null, 2)}\n`)
      return ExitCode.Success
    }
    if (loggedOut.length === 0) {
      const others = Object.keys(stored.logins)
      context.io.stdout(
        `Not logged in to ${origins.join(', ')} with errilo-cli: nothing to do.${others.length > 0 ? ` Logins: ${others.join(', ')} (--url, or an e-mail).` : ''}\n`,
      )
    }
    for (const { url, revoked } of loggedOut) {
      context.io.stdout(
        revoked
          ? `Logged out of ${url}: the token is revoked and forgotten.\n`
          : `Logged out of ${url} here. The token was not revoked: if it is still valid, revoke it in Errilo (Settings, Access tokens).\n`,
      )
    }
    return ExitCode.Success
  },
}

const SUBCOMMANDS: Record<string, Command> = { login, logout }

export const authCommand: Command = {
  name: 'auth',
  ownsCredentials: true,
  summary: 'Log in to Errilo (auth login) and out (auth logout)',
  help: HELP,
  handlesHelp: true,
  run(args, context) {
    const [name, ...rest] = args
    if (name === '--help') {
      context.io.stdout(`${HELP}\n`)
      return ExitCode.Success
    }
    if (name === undefined) throw new UsageError('auth needs a subcommand: login or logout')
    const subcommand = SUBCOMMANDS[name]
    if (!subcommand) {
      throw new UsageError(explainUnknownSubcommand('auth', name, rest, Object.keys(SUBCOMMANDS)))
    }
    if (rest.includes('--help')) {
      context.io.stdout(`${subcommand.help}\n`)
      return ExitCode.Success
    }
    return subcommand.run(rest, context)
  },
}
