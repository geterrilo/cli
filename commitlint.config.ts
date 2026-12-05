import type { UserConfig } from '@commitlint/types'

// Conventional Commits, written in English (ADR-0016).
const config: UserConfig = {
  extends: ['@commitlint/config-conventional'],
}

export default config
