import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { Env } from './config.ts'
import { CliError } from './errors.ts'

/** Name of the keychain entries: one per Errilo (its origin). */
const KEYCHAIN_SERVICE = 'errilo-cli'
/** A keychain that does not answer (no D-Bus session on a server) never blocks a command. */
const KEYCHAIN_TIMEOUT_MS = 3000

export type Storage = 'keychain' | 'file'

/** One Errilo the user logged in to with `errilo-cli auth login`. */
export interface StoredLogin {
  /** Where the token is: the keychain of the system, or this file (`token`). */
  storage: Storage
  token?: string
  /** E-mail of the user, shown by `info`. */
  user?: string
  createdAt?: string
}

export interface StoredLogins {
  version: 1
  /** The origin of the last login: the Errilo used when no URL is configured. */
  active?: string
  /** By origin of the Errilo URL: `https://app.errilo.com`. */
  logins: Record<string, StoredLogin>
}

/** A token of `errilo-cli auth login`, and where it was read. */
export interface LoginToken {
  /** Origin of the Errilo the token belongs to: never sent elsewhere. */
  origin: string
  token: string
  /** `errilo-cli auth login (keychain)` or the path of the file. */
  source: string
  user: string | undefined
}

/** `~/.config/errilo-cli/credentials.json` (`$XDG_CONFIG_HOME`), `%APPDATA%\errilo-cli\` on Windows. */
export function credentialsPath(env: Env, homeDir: string): string {
  const base =
    process.platform === 'win32'
      ? (env.APPDATA ?? join(homeDir, 'AppData', 'Roaming'))
      : (env.XDG_CONFIG_HOME ?? join(homeDir, '.config'))
  return join(base, 'errilo-cli', 'credentials.json')
}

/** The call to the keychain, or an error after 3 seconds. The timer never outlives the call. */
async function keychain<T>(call: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      call(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('the keychain does not answer')),
          KEYCHAIN_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Removes the keychain entry of an Errilo; a keychain that fails is not an error here. */
async function deleteFromKeychain(origin: string): Promise<void> {
  await keychain(() => Bun.secrets.delete({ service: KEYCHAIN_SERVICE, name: origin })).catch(
    () => false,
  )
}

/**
 * The logins of `errilo-cli auth login`. The file may hold tokens: refused when other users can
 * read it (POSIX), so that a token never stays readable by them. `rewrite`: for `auth login` and
 * `auth logout`, which write it again in 0600 (an unreadable file is then started afresh).
 */
export function readStoredLogins(env: Env, homeDir: string, rewrite = false): StoredLogins {
  const path = credentialsPath(env, homeDir)
  if (!existsSync(path)) return { version: 1, logins: {} }
  if (!rewrite && process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    throw new CliError(
      `${path} can be read by other users: run 'chmod 600 ${path}', or 'errilo-cli auth login' again (it writes it in 0600)`,
    )
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredLogins
    if (parsed?.logins && typeof parsed.logins === 'object') return parsed
  } catch {
    // Reported below.
  }
  if (rewrite) return { version: 1, logins: {} }
  throw new CliError(
    `${path} is not a credentials file of errilo-cli: run 'errilo-cli auth login' again`,
  )
}

/**
 * Only the user may read the file on Windows too: its inherited ACL (the profile of the user) is
 * replaced by one for the user alone. Best effort: %APPDATA% is private to the user already.
 */
function restrictWindowsAcl(path: string, env: Env): void {
  if (process.platform !== 'win32' || !env.USERNAME) return
  try {
    Bun.spawnSync(['icacls', path, '/inheritance:r', '/grant:r', `${env.USERNAME}:F`], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
  } catch {
    // icacls missing: the ACL of the profile stays.
  }
}

/** Written to a temporary file in 0600, then renamed: never readable by others, never half written. */
function writeStoredLogins(data: StoredLogins, env: Env, homeDir: string): string {
  const path = credentialsPath(env, homeDir)
  if (Object.keys(data.logins).length === 0) {
    rmSync(path, { force: true })
    return path
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // A directory created before keeps its mode: only its owner may list it.
  if (process.platform !== 'win32') chmodSync(dirname(path), 0o700)
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temporary, 0o600)
  restrictWindowsAcl(temporary, env)
  renameSync(temporary, path)
  return path
}

/** The token of a stored login: from the keychain, or from the file. */
export async function tokenOf(
  origin: string,
  login: StoredLogin,
  env: Env,
  homeDir: string,
): Promise<LoginToken | undefined> {
  if (login.storage === 'file') {
    return login.token
      ? { origin, token: login.token, source: credentialsPath(env, homeDir), user: login.user }
      : undefined
  }
  let token: string | null
  try {
    token = await keychain(() => Bun.secrets.get({ service: KEYCHAIN_SERVICE, name: origin }))
  } catch (error) {
    throw new CliError(
      `cannot read the token of 'errilo-cli auth login' in the keychain (${error instanceof Error ? error.message : String(error)}): set SENTRY_AUTH_TOKEN, or log in again with ERRILO_CREDENTIALS_STORE=file`,
    )
  }
  return token
    ? { origin, token, source: 'errilo-cli auth login (keychain)', user: login.user }
    : undefined
}

/**
 * Saves the token of a login and makes its Errilo the active one: in the keychain unless
 * `ERRILO_CREDENTIALS_STORE=file` or there is none, else in the file.
 */
export async function saveLogin(
  origin: string,
  token: string,
  user: string | undefined,
  env: Env,
  homeDir: string,
): Promise<{ storage: Storage; path: string }> {
  const data = readStoredLogins(env, homeDir, true)
  let storage: Storage = 'file'
  if (env.ERRILO_CREDENTIALS_STORE !== 'file') {
    try {
      await keychain(() =>
        Bun.secrets.set({ service: KEYCHAIN_SERVICE, name: origin, value: token }),
      )
      storage = 'keychain'
    } catch {
      storage = 'file'
    }
  }
  // A token kept in the keychain by an earlier login, now in the file: not left behind.
  if (storage === 'file' && data.logins[origin]?.storage === 'keychain') {
    await deleteFromKeychain(origin)
  }
  data.logins[origin] = {
    storage,
    ...(storage === 'file' ? { token } : {}),
    ...(user ? { user } : {}),
    createdAt: new Date().toISOString(),
  }
  data.active = origin
  return { storage, path: writeStoredLogins(data, env, homeDir) }
}

/** Forgets the login of an Errilo, in the keychain and in the file. */
export async function forgetLogin(origin: string, env: Env, homeDir: string): Promise<void> {
  const data = readStoredLogins(env, homeDir, true)
  if (data.logins[origin]?.storage === 'keychain') await deleteFromKeychain(origin)
  delete data.logins[origin]
  if (data.active === origin) {
    const others = Object.entries(data.logins).toSorted(([, a], [, b]) =>
      (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    )
    const next = others[0]?.[0]
    if (next) data.active = next
    else delete data.active
  }
  writeStoredLogins(data, env, homeDir)
}
