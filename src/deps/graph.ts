import type { Provenance } from './types.ts'

/**
 * Every node reachable from the roots. `next` gives the nodes a node leads to (unknown nodes
 * lead nowhere). A node is visited once, so cycles end.
 */
export function reachable(roots: Iterable<string>, next: (node: string) => Iterable<string>) {
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const node = queue.pop() as string
    if (seen.has(node)) continue
    seen.add(node)
    for (const following of next(node)) if (!seen.has(following)) queue.push(following)
  }
  return seen
}

/**
 * The nodes `reachable` returns, each with where it comes from: `direct` (it is one of the
 * roots), `via` (the roots it is reached through, by name) and `path` (the names of one
 * shortest chain from a root down to its parent, the node excluded; none for a root, or when a
 * link has no name). The search is iterative: a lock file can be deep. The distinct roots are
 * sorted here (by name, a missing name last, then by key), so the result does not depend on the
 * order callers give them. `via` costs one walk per root, which is fine for a lock file.
 */
export function provenance(
  roots: readonly string[],
  next: (node: string) => Iterable<string>,
  nameOf: (node: string) => string | undefined,
): Map<string, Provenance> {
  const distinct = [...new Set(roots)].toSorted((a, b) => {
    const [x, y] = [nameOf(a), nameOf(b)]
    if (x !== y) return x === undefined ? 1 : y === undefined ? -1 : x < y ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
  })
  const rootSet = new Set(distinct)
  // Multi-source breadth-first search: the first discovery of a node sets its parent.
  const parent = new Map<string, string | undefined>()
  for (const root of distinct) parent.set(root, undefined)
  const queue = [...distinct]
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as string
    for (const following of next(node)) {
      if (parent.has(following)) continue
      parent.set(following, node)
      queue.push(following)
    }
  }
  const via = new Map<string, Set<string>>()
  for (const root of distinct) {
    const name = nameOf(root)
    if (name === undefined) continue
    for (const node of reachable(next(root), next)) {
      if (node === root) continue
      let names = via.get(node)
      if (!names) via.set(node, (names = new Set()))
      names.add(name)
    }
  }
  const result = new Map<string, Provenance>()
  for (const node of parent.keys()) {
    const entry: Provenance = { direct: rootSet.has(node), via: [...(via.get(node) ?? [])] }
    if (!entry.direct) {
      const names: string[] = []
      let link = parent.get(node)
      while (link !== undefined) {
        const name = nameOf(link)
        if (name === undefined) break
        names.push(name)
        link = parent.get(link)
      }
      if (link === undefined) entry.path = names.toReversed()
    }
    result.set(node, entry)
  }
  return result
}
