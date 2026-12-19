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
