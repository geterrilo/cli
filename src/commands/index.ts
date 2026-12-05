import { helpCommand } from './help.ts'
import { infoCommand } from './info.ts'
import type { Command } from './types.ts'

/** Every command of errilo-cli, in the order `--help` lists them. */
export const commands: readonly Command[] = [helpCommand, infoCommand]
