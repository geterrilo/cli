import { UsageError } from '../errors.ts'
import { invalidReleaseName } from '../release-name.ts'

/** `<meta>` read by `@sentry/browser` 11 before the global, and by the snippet for the others. */
const RELEASE_META = 'sentry-release'

/**
 * The parts of the snippet around the name. The Sentry JavaScript SDKs read `SENTRY_RELEASE.id`
 * when neither `Sentry.init({ release })` nor the environment gives a release. The `<meta>` of the
 * page wins over the name written here: a chunk kept in the browser cache may come from an older
 * deploy, the page does not. One line, ES5, never throws, and always overwrites the global: static
 * imports run first, so the file that calls `Sentry.init` has the last word.
 *
 * Injecting again finds the snippet by these exact parts: a new wording must still find this one.
 */
const SNIPPET_START =
  ';(function(){try{' +
  "var r=typeof globalThis=='object'?globalThis:typeof self=='object'?self:" +
  "typeof window=='object'?window:typeof global=='object'?global:null;" +
  'if(r){var i;try{var m=r.document&&r.document.querySelector(' +
  `'meta[name="${RELEASE_META}"]');i=m&&m.getAttribute('content')}catch(_){}` +
  'r.SENTRY_RELEASE={id:i||'
const SNIPPET_END = '}}}catch(_){}})();'

const SNIPPET = new RegExp(
  `${escapeRegExp(SNIPPET_START)}"(?:[^"\\\\]|\\\\.)*"${escapeRegExp(SNIPPET_END)}`,
  'g',
)

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

/** `--release`: a name Errilo accepts, or a `UsageError`. */
export function parseReleaseOption(value: string): string {
  const reason = invalidReleaseName(value)
  if (reason) throw new UsageError(`invalid --release: ${reason}`)
  return value
}

/** A JavaScript string literal in plain ASCII, safe inside a `<script>` too. */
function scriptString(value: string): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]|[<>&']/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/** The statement that gives the release to the Sentry SDKs. */
export function releaseSnippet(release: string): string {
  return `${SNIPPET_START}${scriptString(release)}${SNIPPET_END}`
}

/** Puts `release` in the snippets the file already has; `undefined` when it has none. */
export function replaceReleaseSnippet(code: string, release: string): string | undefined {
  let found = false
  const replaced = code.replace(SNIPPET, () => {
    found = true
    return releaseSnippet(release)
  })
  return found ? replaced : undefined
}

/**
 * Whether the file gives a release by itself, after our snippet and so instead of it: the snippet
 * of a Sentry bundler plugin, or ours once another tool rewrote it.
 */
export function setsOwnRelease(code: string): boolean {
  return /SENTRY_RELEASE["'\]]*\s*=\s*\{\s*["']?id\b/.test(code.replace(SNIPPET, ''))
}

function releaseMeta(release: string): string {
  const content = release.replace(
    /[^A-Za-z0-9 ._+@:-]/gu,
    (character) => `&#x${(character.codePointAt(0) as number).toString(16)};`,
  )
  return `<meta name="${RELEASE_META}" content="${content}"/>`
}

/**
 * Writes the release `<meta>` into an HTML page: replaces the one it starts with, else adds it at
 * the top of `<head>`, before any script, or right after the charset when it is one of the `<meta>`
 * tags that open the page (it must stay in the first 1024 bytes). Returns `undefined` for a text that is not a whole page (no doctype, no `<html>`): a
 * fragment or a template is left alone.
 *
 * `html` holds one character per byte (latin1) and only ASCII is added: the page keeps its
 * encoding, whatever it is. Only the start of the page is read, tag by tag, so a `<head>` in a
 * comment or in a script is never taken for the real one.
 */
export function injectReleaseMeta(html: string, release: string): string | undefined {
  const start = html.startsWith('\u00ef\u00bb\u00bf') ? 3 : 0
  const prolog = skipBlank(html, start)
  let insertAt = prolog.doctypeEnd
  const root = tagEnd(html, prolog.at, 'html')
  if (root !== undefined) insertAt = root
  if (insertAt === undefined) return undefined
  insertAt = tagEnd(html, skipBlank(html, insertAt).at, 'head') ?? insertAt

  let hasCharset = false
  let at = skipBlank(html, insertAt).at
  for (let end = tagEnd(html, at, 'meta'); end !== undefined; end = tagEnd(html, at, 'meta')) {
    const tag = html.slice(at, end)
    if (/\sname\s*=\s*["']?sentry-release["'\s/>]/i.test(tag)) {
      return html.slice(0, at) + releaseMeta(release) + html.slice(end)
    }
    if (!hasCharset && /\scharset\s*=|\shttp-equiv\s*=\s*["']?content-type/i.test(tag)) {
      hasCharset = true
      insertAt = end
    }
    at = skipBlank(html, end).at
  }
  return html.slice(0, insertAt) + releaseMeta(release) + html.slice(insertAt)
}

/** Skips spaces, comments, `<?...>` and `<!...>`; tells where the doctype ends, if there is one. */
function skipBlank(html: string, from: number): { at: number; doctypeEnd?: number } {
  let at = from
  let doctypeEnd: number | undefined
  while (at < html.length) {
    if (/\s/.test(html.charAt(at))) {
      at++
      continue
    }
    const comment = html.startsWith('<!--', at)
    if (!comment && !html.startsWith('<!', at) && !html.startsWith('<?', at)) break
    // `<!-->` is a whole comment for a browser.
    const close = comment ? html.indexOf('-->', at + 2) : html.indexOf('>', at)
    if (close === -1) break
    const end = close + (comment ? 3 : 1)
    if (/^<!doctype[\s>]/i.test(html.slice(at, at + 10))) doctypeEnd = end
    at = end
  }
  return doctypeEnd === undefined ? { at } : { at, doctypeEnd }
}

/** Where the tag `<name ...>` that starts at `at` ends, or `undefined` when there is none there. */
function tagEnd(html: string, at: number, name: string): number | undefined {
  const open = html.slice(at, at + name.length + 2).toLowerCase()
  if (!open.startsWith(`<${name}`) || !/[\s/>]$/.test(open)) return undefined
  let quote = ''
  for (let index = at + name.length + 1; index < html.length; index++) {
    const character = html.charAt(index)
    if (quote) {
      if (character === quote) quote = ''
    } else if (character === '"' || character === "'") quote = character
    else if (character === '>') return index + 1
  }
  return undefined
}
