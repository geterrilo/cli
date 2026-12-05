/**
 * Checks the binaries of dist/ after `bun run build`: every target is there, and none embeds data
 * of the build machine (a fake token set in the environment of the build, or the checkout path).
 *
 *   ERRILO_BUILD_CANARY=<value> bun run build && ERRILO_BUILD_CANARY=<value> bun scripts/check-binaries.ts
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { binaryName, DIST, TARGETS } from './build.ts'

export interface Needle {
  label: string
  value: string
}

/** The needles found in a binary, in UTF-8 or UTF-16LE. */
export function findEmbedded(bytes: Uint8Array, needles: readonly Needle[]): string[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const found: string[] = []
  for (const { label, value } of needles) {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      if (buffer.includes(Buffer.from(value, encoding))) found.push(`${label} (${encoding})`)
    }
  }
  return found
}

if (import.meta.main) {
  const canary = process.env.ERRILO_BUILD_CANARY
  if (!canary || canary.length < 16) {
    console.error('set ERRILO_BUILD_CANARY (16 characters or more), the same as during the build')
    process.exit(2)
  }
  const checkout = resolve(join(import.meta.dir, '..'))
  const needles = [
    { label: 'the canary token of the build environment', value: canary },
    { label: 'the path of the checkout', value: checkout },
    { label: 'the path of the checkout (slashes)', value: checkout.replaceAll('\\', '/') },
  ]

  let failed = false
  for (const target of TARGETS) {
    const file = join(DIST, binaryName(target))
    if (!existsSync(file)) {
      console.error(`${binaryName(target)}: missing, run bun run build first`)
      failed = true
      continue
    }
    for (const found of findEmbedded(readFileSync(file), needles)) {
      console.error(`${binaryName(target)}: contains ${found}`)
      failed = true
    }
  }
  if (failed) process.exit(1)
  console.log(`${TARGETS.length} binaries, no build data in any`)
}
