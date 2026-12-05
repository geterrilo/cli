import { helpCommand } from './help.ts'
import { infoCommand } from './info.ts'
import { ingestCommand } from './ingest.ts'
import { releaseCommand } from './release.ts'
import { sourcemapCommand } from './sourcemap.ts'
import type { Command } from './types.ts'

/** Every command of errilo-cli, in the order `--help` lists them. */
export const commands: readonly Command[] = [
  helpCommand,
  infoCommand,
  ingestCommand,
  releaseCommand,
  sourcemapCommand,
]
