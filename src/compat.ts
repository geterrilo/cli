import { unexpectedWord } from './args.ts'
/**
 * What to say about a command errilo-cli does not run: the Sentry CLI v3 syntax (with its v4
 * equivalent), a Sentry CLI v4 command not covered yet, or a typo. Sources: the public v4
 * documentation (cli.sentry.dev, "Migrating from v3" and the command reference) and the
 * behavior of `sentry` 4.2.0 on the command line. Nothing here ever runs a command.
 */

export const DIFFERENCES_URL =
  'https://github.com/geterrilo/cli/blob/main/docs/differences-from-sentry-cli.md'

/** A v3 command: its first words, and what to run instead. */
interface V3Command {
  words: readonly string[]
  /** The errilo-cli command, the rest of the command line appended; or the v4 command, not covered. */
  errilo?: string
  v4?: string
  /** Shown instead of the rest of the command line, when the arguments changed. */
  usage?: string
}

/** `releases deploys` and `deploys` (v3) became `release deploy` / `release deploys` (v4). */
const DEPLOY = {
  v4: 'sentry release deploy / release deploys',
  usage:
    'errilo-cli release deploy <version> <environment> [name] (list: errilo-cli release deploys <version>)',
} as const

/** Longest prefixes first: `releases deploys` before `releases`. */
const V3_COMMANDS: readonly V3Command[] = [
  {
    words: ['releases', 'deploys'],
    ...DEPLOY,
  },
  { words: ['releases', 'new'], errilo: 'release create' },
  { words: ['releases', 'finalize'], errilo: 'release finalize' },
  { words: ['releases', 'set-commits'], errilo: 'release set-commits' },
  { words: ['releases', 'info'], errilo: 'release view' },
  { words: ['releases', 'list'], v4: 'sentry release list' },
  { words: ['releases', 'delete'], v4: 'sentry release delete' },
  { words: ['releases', 'archive'], v4: 'sentry release archive' },
  { words: ['releases', 'restore'], v4: 'sentry release restore' },
  { words: ['releases', 'propose-version'], errilo: 'release propose-version' },
  {
    words: ['releases', 'files'],
    v4: 'sentry sourcemap upload',
    usage: 'errilo-cli sourcemap upload <directory> --release <version>',
  },
  {
    words: ['deploys'],
    ...DEPLOY,
  },
  { words: ['sourcemaps', 'explain'], v4: 'sentry sourcemap resolve' },
  { words: ['upload-dif'], v4: 'sentry debug-files upload' },
  { words: ['upload-dsym'], v4: 'sentry debug-files upload' },
  { words: ['difutil'], v4: 'sentry debug-files check' },
  { words: ['upload-proguard'], v4: 'sentry proguard upload' },
  { words: ['send-envelope'], v4: 'sentry event send --raw' },
  { words: ['login'], errilo: 'auth login' },
  { words: ['logout'], errilo: 'auth logout' },
  { words: ['update'], v4: 'sentry cli upgrade' },
  { words: ['uninstall'], v4: 'sentry cli uninstall' },
  { words: ['organizations'], v4: 'sentry org' },
  { words: ['projects'], v4: 'sentry project' },
  { words: ['issues'], v4: 'sentry issue' },
  { words: ['monitors'], v4: 'sentry monitor' },
  { words: ['repos'], v4: 'sentry repo' },
  { words: ['events', 'list'], v4: 'sentry event list' },
]

/** Top-level commands of Sentry CLI v4 that errilo-cli does not cover (yet). */
const V4_NOT_COVERED = new Set([
  'agent-conversation',
  'alert',
  'api',
  'attribute',
  'bash-hook',
  'build',
  'cli',
  'code-mappings',
  'dart-symbol-map',
  'dashboard',
  'debug-files',
  'docs',
  'dsn',
  'explore',
  'feedback',
  'init',
  'integration',
  'issue',
  'local',
  'log',
  'mcp',
  'monitor',
  'org',
  'platform',
  'proguard',
  'project',
  'react-native',
  'replay',
  'repo',
  'schema',
  'send-event',
  'snapshots',
  'span',
  'status',
  'team',
  'token',
  'trace',
  'trial',
  'wasm-split',
  'whoami',
  'wizard',
])

/** Subcommands of Sentry CLI v4 that errilo-cli does not cover (yet), by command. */
const V4_SUBCOMMANDS_NOT_COVERED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  release: {
    list: '',
    delete: '',
    archive: '',
    restore: '',
  },
  event: { list: '', send: '', analytics: '' },
  sourcemap: { resolve: '' },
  auth: {
    list: '',
    bootstrap: '',
    refresh: '',
    status: '',
    switch: '',
    token: '',
    whoami: '',
  },
}

/** An option whose name says it holds a secret: `--auth-token`, `--api-key`... */
const SECRET_OPTION =
  /^--?(?:auth|[\w-]*(?:token|secret|password|(?:api|access|private)[-_]?key)[\w-]*|[\w-]*[a-z0-9][-_]key)(?:=|$)/i

const isSecret = (word: string | undefined) => word !== undefined && SECRET_OPTION.test(word)

/**
 * The rest of a command line to show back: an option that looks like a secret is dropped, with
 * its value, so that a token passed the v3 way (`--auth-token`) never ends up in an error.
 */
function safeRest(rest: readonly string[]): { words: string[]; droppedSecret: boolean } {
  // A value is dropped even when it looks like an option: that one drops its own value too.
  const words = rest.filter((word, index) => {
    const before = rest[index - 1]
    return !isSecret(word) && !(isSecret(before) && !before?.includes('='))
  })
  return { words, droppedSecret: rest.some(isSecret) }
}

const SECRET_HINT =
  '; credentials are not passed on the command line: set SENTRY_AUTH_TOKEN (Sentry CLI v4 has no --auth-token)'

/** A word to show in a command line, quoted when needed. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

/** The v3 command these words start with, and the rest of the command line. */
function findV3(words: readonly string[]) {
  for (const command of V3_COMMANDS) {
    if (command.words.every((word, index) => words[index] === word)) {
      return { command, rest: words.slice(command.words.length) }
    }
  }
  return undefined
}

/**
 * What to say about a top-level command errilo-cli does not know, given the command line
 * (without global options). `known`: the names errilo-cli accepts, for typos.
 */
export function explainUnknownCommand(words: readonly string[], known: readonly string[]): string {
  const [name = ''] = words
  const v3 = findV3(words)
  if (v3) return explainV3(v3.command, v3.rest)
  if (name === 'releases') {
    return `'releases' is the Sentry CLI v3 syntax: Sentry CLI v4 and errilo-cli use 'release' (errilo-cli release --help)`
  }
  if (V4_NOT_COVERED.has(name)) {
    return `'${name}' is a Sentry CLI command that errilo-cli does not cover yet (see ${DIFFERENCES_URL})`
  }
  return withSuggestion(`unknown command '${unexpectedWord(name)}'`, name, known)
}

/** The same for a subcommand: `release info`, `sourcemap explain`... */
export function explainUnknownSubcommand(
  command: string,
  subcommand: string,
  rest: readonly string[],
  known: readonly string[],
): string {
  const v3 = findV3([`${command}s`, subcommand, ...rest])
  if (v3?.command.errilo && v3.command.errilo !== `${command} ${subcommand}`) {
    const { words, droppedSecret } = safeRest(v3.rest)
    const line = ['errilo-cli', v3.command.errilo, ...words.map(shellWord)].join(' ')
    return `'${command} ${subcommand}' does not exist in Sentry CLI v4 ('${v3.command.words.join(' ')}' in v3): run: ${line}${droppedSecret ? SECRET_HINT : ''}`
  }
  const planned = V4_SUBCOMMANDS_NOT_COVERED[command]?.[subcommand]
  if (planned !== undefined) {
    return `'${command} ${subcommand}' is a Sentry CLI command that errilo-cli does not cover yet${planned} (see ${DIFFERENCES_URL})`
  }
  if (v3?.command.v4) {
    return `'${command} ${subcommand}' is the Sentry CLI v3 syntax; its v4 equivalent '${v3.command.v4}' is not covered by errilo-cli yet (see ${DIFFERENCES_URL})`
  }
  return withSuggestion(
    `unknown subcommand '${command} ${unexpectedWord(subcommand)}'`,
    subcommand,
    known,
  )
}

function explainV3(command: V3Command, rest: readonly string[]): string {
  const typed = command.words.join(' ')
  if (command.errilo) {
    const { words, droppedSecret } = safeRest(rest)
    const line = ['errilo-cli', command.errilo, ...words.map(shellWord)].join(' ')
    return `'${typed}' is the Sentry CLI v3 syntax: run: ${line}${droppedSecret ? SECRET_HINT : ''}`
  }
  const instead = command.usage ? `; with errilo-cli: '${command.usage}'` : ''
  return `'${typed}' is the Sentry CLI v3 syntax; its v4 equivalent is '${command.v4}'${
    command.usage ? '' : ', not covered by errilo-cli yet'
  }${instead} (see ${DIFFERENCES_URL})`
}

/** Adds "did you mean" when a known name is close enough (one or two typos). */
function withSuggestion(message: string, typed: string, known: readonly string[]): string {
  const closest = known
    .map((name) => ({ name, distance: distance(typed, name) }))
    .filter(
      ({ distance: value }) => value <= Math.max(1, Math.min(2, Math.floor(typed.length / 3))),
    )
    .toSorted((a, b) => a.distance - b.distance)[0]
  return closest ? `${message}, did you mean '${closest.name}'?` : message
}

/** Levenshtein distance, with a transposition counted as one edit. */
export function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_cell, j) => (i === 0 ? j : j === 0 ? i : 0)),
  )
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const row = rows[i] as number[]
      const previous = rows[i - 1] as number[]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      row[j] = Math.min(
        (previous[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j] as number, ((rows[i - 2] as number[])[j - 2] as number) + 1)
      }
    }
  }
  return (rows[a.length] as number[])[b.length] as number
}
