/**
 * `fail` blocks Errilo from receiving or using the errors: `doctor` exits with 1. `warn` may be
 * fine, depending on the project. `info` is only shown. `skip`: not checked, and why.
 */
export type CheckStatus = 'ok' | 'fail' | 'warn' | 'info' | 'skip'

export interface Check {
  /** Stable name, for `--json`: `config`, `errilo`, `token`... */
  id: string
  title: string
  status: CheckStatus
  detail: string
  /** What to do about it, for `fail` and `warn`. */
  hint?: string
}

/** The message of anything thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function check(
  id: string,
  title: string,
  status: CheckStatus,
  detail: string,
  hint?: string,
): Check {
  return hint ? { id, title, status, detail, hint } : { id, title, status, detail }
}
