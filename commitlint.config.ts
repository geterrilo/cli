import type { UserConfig } from '@commitlint/types'

// Conventional Commits, written in English (AGENTS.md).
const config: UserConfig = {
  extends: ['@commitlint/config-conventional'],
}

export default config
