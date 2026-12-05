import packageJson from '../package.json' with { type: 'json' }

/** Version of `@errilo/cli`, embedded in the binary at build time. */
export const VERSION: string = packageJson.version
