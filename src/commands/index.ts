import { authCommand } from './auth.ts'
import { contextCommand } from './context.ts'
import { curlCommand } from './curl.ts'
import { deployCommand } from './deploy.ts'
import { depsCommand } from './deps.ts'
import { devCommand } from './dev.ts'
import { doctorCommand } from './doctor.ts'
import { eventCommand } from './event.ts'
import { helpCommand } from './help.ts'
import { infoCommand } from './info.ts'
import { ingestCommand } from './ingest.ts'
import { releaseCommand } from './release.ts'
import { runCommand } from './run.ts'
import { scrubCommand } from './scrub.ts'
import { shipCommand } from './ship.ts'
import { sourcemapCommand } from './sourcemap.ts'
import type { Command } from './types.ts'

/** Every command of errilo-cli, in the order `--help` lists them. */
export const commands: readonly Command[] = [
  authCommand,
  contextCommand,
  curlCommand,
  deployCommand,
  depsCommand,
  devCommand,
  doctorCommand,
  eventCommand,
  helpCommand,
  infoCommand,
  ingestCommand,
  releaseCommand,
  runCommand,
  scrubCommand,
  shipCommand,
  sourcemapCommand,
]
