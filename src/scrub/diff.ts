import { TRUNCATED } from '@errilo/scrub'
import { isObject } from '../dev/render.ts'

/** One value that the scrubbing changed. */
export interface Change {
  /** Where it is in the scrubbed event (`request.headers.Authorization`): never holds a filtered name. */
  path: string
  before: unknown
  after: unknown
}

const PLAIN_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]*$/

function childPath(path: string, name: string): string {
  if (!PLAIN_NAME.test(name)) return `${path}[${JSON.stringify(name)}]`
  return path === '' ? name : `${path}.${name}`
}

/**
 * What changed between a payload and its scrubbed copy, in the order of the payload. The scrubbing
 * can rename a key (`[Filtered]`, `[Filtered]#2`) or, for a huge event, drop the end of a container
 * and mark it `[Truncated]`. The renamed keys keep their order; the others are found by their name
 * (the kept fields of a feedback move to the end).
 */
export function diffScrubbed(before: unknown, after: unknown, path = ''): Change[] {
  if (Array.isArray(before) && Array.isArray(after)) return diffArrays(before, after, path)
  if (isObject(before) && isObject(after)) return diffObjects(before, after, path)
  return before === after ? [] : [{ path, before, after }]
}

function diffArrays(before: readonly unknown[], after: readonly unknown[], path: string): Change[] {
  const changes: Change[] = []
  for (const [index, value] of after.entries()) {
    const last = index === after.length - 1
    const cut = last && value === TRUNCATED && before[index] !== TRUNCATED
    changes.push(
      ...(cut
        ? [{ path: `${path}[${index}...]`, before: before.slice(index), after: value }]
        : diffScrubbed(before[index], value, `${path}[${index}]`)),
    )
  }
  return changes
}

function diffObjects(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  path: string,
): Change[] {
  const changes: Change[] = []
  const dropped: [string, unknown][] = []
  const newNames = Object.keys(after).filter(
    (name) => !Object.hasOwn(before, name) && name !== TRUNCATED,
  )
  for (const [name, value] of Object.entries(before)) {
    const newName = Object.hasOwn(after, name) ? name : newNames.shift()
    if (newName === undefined) {
      dropped.push([name, value])
      continue
    }
    const where = childPath(path, newName)
    if (newName !== name) changes.push({ path: `${where} (name)`, before: name, after: newName })
    changes.push(...diffScrubbed(value, after[newName], where))
  }
  if (dropped.length > 0) {
    changes.push({
      path: childPath(path, TRUNCATED),
      before: Object.fromEntries(dropped),
      after: TRUNCATED,
    })
  }
  return changes
}
