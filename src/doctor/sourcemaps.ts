import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { parseCommandArgs } from '../args.ts'
import type { CommandContext } from '../commands/types.ts'
import { CliError, UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient, HttpError } from '../http.ts'
import { parseEventId } from '../issue-ref.ts'
import { readDebugIdComment } from '../sourcemap/debug-id.ts'
import { BUILD_DIRECTORIES, DEFAULT_EXTENSIONS, scanDirectory } from '../sourcemap/files.ts'
import { replaceControls } from '../text.ts'

type Reason = 'no_debug_id' | 'bundle_missing' | 'file_missing' | 'mapping_failed' | 'ok'

/** A minified frame, as Errilo's diagnosis describes it (`GET …/events/:id/symbolication`). */
interface FrameDiagnosis {
  exceptionIndex: number
  frameIndex: number
  absPath: string
  lineno: number | null
  colno: number | null
  debugId: string | null
  bundleFound: boolean | null
  bundleRelease: string | null
  expectedFile: string | null
  symbolicated: boolean
  reason: Reason
  hint: string
}

interface Diagnosis {
  eventId: string
  release: string | null
  source: 'current' | 'recorded'
  truncated: boolean
  frames: FrameDiagnosis[]
}

/** Frames of one file with the same diagnosis: shown once, with their positions. */
interface Group {
  frame: FrameDiagnosis
  positions: string[]
  local?: string
}

/** A JavaScript file of the local build, with its debug ID and whether its map is there. */
interface LocalFile {
  relativePath: string
  debugId: string | undefined
  hasMap: boolean
}

const one = (text: string) => replaceControls(text).replace(/[\t\r\n]+/g, ' ')

/** The path of a URL (`https://cdn.example.com/assets/app.js` → `/assets/app.js`) or of a file. */
function pathOf(file: string): string {
  try {
    const url = new URL(file)
    if (/^(https?|file|app):$/.test(url.protocol)) return url.pathname
  } catch {
    // A path.
  }
  return `/${file.replaceAll('\\', '/').replace(/^\/+/, '')}`
}

/** The debug ID of a file of the build, or undefined (none, or the file is gone). */
function debugIdOf(path: string): string | undefined {
  try {
    return readDebugIdComment(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** The JavaScript files of the build directories (never through a link, never outside them). */
function scanBuild(directories: readonly string[]): { directory: string; files: LocalFile[] }[] {
  return directories.flatMap((directory) => {
    let scan: ReturnType<typeof scanDirectory>
    try {
      scan = scanDirectory(directory, {
        extensions: DEFAULT_EXTENSIONS,
        ignore: ['node_modules/'],
        ignoreFiles: [],
      })
    } catch {
      return []
    }
    const files = [
      ...scan.pairs.map((pair) => ({
        relativePath: pair.code.relativePath,
        debugId: debugIdOf(pair.code.path),
        hasMap: true,
      })),
      ...scan.unpaired.map((code) => ({
        relativePath: code.relativePath,
        debugId: debugIdOf(code.path),
        hasMap: false,
      })),
    ]
    return [{ directory, files }]
  })
}

/** What the local build says about a minified file of the event, and the command that fixes it. */
function localCheck(
  frame: FrameDiagnosis,
  builds: { directory: string; files: LocalFile[] }[],
  cwd: string,
): string | undefined {
  const path = pathOf(frame.absPath)
  const all = builds.flatMap(({ directory, files }) => files.map((file) => ({ directory, file })))
  // Across every build directory: the longest path that ends the URL (the deployed file itself),
  // else the same debug ID (a file renamed by a CDN).
  const byPath = all
    .filter(({ file }) => path.endsWith(`/${file.relativePath}`))
    .toSorted((a, b) => b.file.relativePath.length - a.file.relativePath.length)[0]
  const found =
    byPath ?? (frame.debugId ? all.find(({ file }) => file.debugId === frame.debugId) : undefined)
  if (!found) return undefined
  const { directory, file } = found
  const shown = relative(cwd, directory) || '.'
  const where = `${shown}/${file.relativePath}`
  if (!file.debugId) {
    return `local ${where} has no debug ID: run errilo-cli sourcemap inject ${shown}, deploy that build, then errilo-cli sourcemap upload ${shown}`
  }
  if (!frame.debugId) {
    return `local ${where} has a debug ID, the deployed file has none: deploy the build after errilo-cli sourcemap inject ${shown}, then upload it`
  }
  if (file.debugId !== frame.debugId) {
    return `local ${where} has another debug ID (${file.debugId}): the deployed file is not this build; upload the source maps of the build that was deployed`
  }
  if (!file.hasMap) {
    return `local ${where} has the debug ID but no source map next to it: generate it with the build`
  }
  if (frame.reason === 'bundle_missing' || frame.reason === 'file_missing') {
    return `local ${where} has the same debug ID and its map: run errilo-cli sourcemap upload ${shown}`
  }
  if (frame.reason === 'mapping_failed') {
    return `local ${where} has the same debug ID: build again with the source maps generated last, run errilo-cli sourcemap inject ${shown}, then errilo-cli sourcemap upload ${shown}`
  }
  return `local ${where} has the same debug ID and its map`
}

/** Frames of one file with the same diagnosis, with their positions (each once). */
function groupFrames(
  frames: readonly FrameDiagnosis[],
  locals: readonly (string | undefined)[],
): Group[] {
  const groups = new Map<string, Group>()
  for (const [index, frame] of frames.entries()) {
    const key = JSON.stringify([
      frame.absPath,
      frame.debugId,
      frame.reason,
      frame.symbolicated,
      frame.bundleFound,
      frame.bundleRelease,
      frame.expectedFile,
    ])
    const local = locals[index]
    const group = groups.get(key) ?? { frame, positions: [], ...(local ? { local } : {}) }
    const position = frame.lineno === null ? undefined : `${frame.lineno}:${frame.colno ?? '?'}`
    if (position && !group.positions.includes(position)) group.positions.push(position)
    groups.set(key, group)
  }
  return [...groups.values()]
}

function format(diagnosis: Diagnosis, groups: Group[]): string {
  const lines = [
    `Event ${one(String(diagnosis.eventId))}${diagnosis.release ? ` (release ${one(diagnosis.release)})` : ''}: source maps as they are now on Errilo`,
  ]
  if (diagnosis.source === 'recorded') {
    lines.push(
      '  The raw event expired: the debug IDs were not read again, the reasons are the ones recorded when it arrived.',
    )
  }
  lines.push('')
  for (const { frame, positions, local } of groups) {
    const fixed = frame.reason === 'ok'
    lines.push(
      `${fixed ? '✓' : '✗'} ${one(frame.absPath)}${positions.length > 0 ? ` (${positions.join(', ')})` : ''}  ${one(String(frame.reason))}${fixed && !frame.symbolicated ? ', this event not translated' : ''}`,
    )
    const details = [
      frame.debugId ? `debug ID ${one(String(frame.debugId))}` : 'no debug ID',
      frame.bundleFound === true
        ? `bundle found${frame.bundleRelease ? ` (release ${one(frame.bundleRelease)})` : ''}`
        : frame.bundleFound === false
          ? 'no bundle'
          : undefined,
      frame.expectedFile ? `map ${one(frame.expectedFile)}` : undefined,
    ].filter(Boolean)
    lines.push(`    ${details.join(' · ')}`)
    if (!fixed || !frame.symbolicated) lines.push(`    → ${one(frame.hint)}`)
    if (local) lines.push(`    → ${one(local)}`)
  }
  if (diagnosis.truncated) lines.push('Only the first frames were examined.')
  const broken = groups.filter((group) => group.frame.reason !== 'ok').length
  let summary = 'Every minified file has its source map.'
  if (diagnosis.frames.length === 0)
    summary = 'No minified frame in this event: nothing to map back.'
  else if (broken > 0) summary = `${broken} file${broken === 1 ? '' : 's'} to fix (✗).`
  lines.push('', summary)
  return `${lines.join('\n')}\n`
}

export const SOURCEMAPS_HELP = `Usage: errilo-cli doctor sourcemaps <event> [options]

Explain, frame by frame, why the stack trace of an event is (or is not) mapped back to the source,
and how to fix it: the file has no debug ID, no source map was uploaded for it, the bundle lacks
the map, or the map does not match the file. It is the state of the source maps now: a map
uploaded after the event fixes the next events, not this one.

<event>: the id of the event (the 32 hex digits of the SDK, or the id shown by Errilo). The
organization and project are the ones of the configuration (SENTRY_ORG, SENTRY_PROJECT, --org,
--project).

Options:
  --build <dir>   Also check the local build (repeatable; default: the ones found among
                  ${BUILD_DIRECTORIES.join(', ')}): the same debug ID, its map, the command to run
  --json          Print Errilo's diagnosis, with the local check of each frame

Exits with 1 when a minified file has no usable source map. Needs a token with the project:read
scope.`

export async function doctorSourcemaps(
  args: readonly string[],
  context: CommandContext,
): Promise<number> {
  const { values, positionals } = parseCommandArgs('doctor sourcemaps', args, {
    build: { type: 'string', multiple: true },
    json: { type: 'boolean' },
  })
  if (positionals.length !== 1) {
    throw new UsageError('doctor sourcemaps needs one event: errilo-cli doctor sourcemaps <event>')
  }
  const eventId = parseEventId(positionals[0] as string, 'event')
  const config = context.config()
  if (!config.org) throw new CliError('missing organization: set SENTRY_ORG or --org')
  if (!config.project) throw new CliError('missing project: set SENTRY_PROJECT or --project')
  const org = config.org.value
  const project = config.project.value

  const client = new ErriloClient(config, context.logger, 'project:read')
  let diagnosis: Diagnosis
  try {
    const response = await client.request(
      `api/v1/organizations/${encodeURIComponent(org)}/projects/${encodeURIComponent(project)}/events/${eventId}/symbolication`,
      { method: 'GET' },
    )
    diagnosis = (await response.json()) as Diagnosis
    if (!Array.isArray(diagnosis?.frames))
      throw new CliError('Errilo answered a diagnosis without frames')
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new CliError(
        `event ${eventId} not found in ${org}/${project} (or not visible with this token)`,
      )
    }
    throw error
  }

  const explicit = values.build !== undefined
  const directories = (values.build ?? BUILD_DIRECTORIES).map((directory) =>
    resolve(context.cwd, directory),
  )
  const builds = scanBuild(directories)
  if (explicit) {
    const missing = (values.build ?? []).filter(
      (_, index) => !builds.some((build) => build.directory === directories[index]),
    )
    if (missing.length > 0) throw new CliError(`no build directory to check: ${missing.join(', ')}`)
  }
  // The local check of each frame, once: shown by file, and in --json.
  const locals = diagnosis.frames.map((frame) =>
    builds.length > 0 ? localCheck(frame, builds, context.cwd) : undefined,
  )
  const groups = groupFrames(diagnosis.frames, locals)

  if (values.json) {
    const frames = diagnosis.frames.map((frame, index) => ({
      ...frame,
      local: locals[index] ?? null,
    }))
    context.io.stdout(`${JSON.stringify({ ...diagnosis, frames }, null, 2)}\n`)
  } else {
    context.io.stdout(format(diagnosis, groups))
  }
  return groups.some((group) => group.frame.reason !== 'ok') ? ExitCode.Error : ExitCode.Success
}
