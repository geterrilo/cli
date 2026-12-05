# errilo-cli

The command line tool of [Errilo](https://errilo.com), the error tracker compatible with Sentry SDKs, hosted in France.

`errilo-cli` has two jobs:

1. **Replace Sentry CLI in your CI without rewriting anything.** Same commands, same options, same environment variables: migrating means replacing `sentry-cli` (or `sentry`) with `errilo-cli`. It follows the latest Sentry CLI release, v4 today (`sourcemap upload`, `release create`).
2. **Add commands Sentry does not have**: try Errilo without an SDK, block a deployment that breaks, spot the risk of a pull request, reproduce an error, check what personal data gets filtered.

> **Status: early development.** No command is available yet. Follow the [roadmap](https://github.com/geterrilo/docs/issues/109).

`errilo-cli` is written from Sentry CLI's public documentation and its observed HTTP calls. It contains no code from Sentry CLI, whose license (FSL) forbids its use in a competing product.

## Usage

```
errilo-cli [options] <command> [args]
```

| Option                | Description                                                                      |
| --------------------- | -------------------------------------------------------------------------------- |
| `-h`, `--help`        | Show help, or the help of a command (`errilo-cli <command> --help`)              |
| `-V`, `--version`     | Show the version                                                                 |
| `--log-level <level>` | `trace`, `debug`, `info`, `warn` or `error` (default: `warn`). Logs go to stderr |

Global options are accepted anywhere before `--`.

### Exit codes

| Code | Meaning                                                           |
| ---- | ----------------------------------------------------------------- |
| `0`  | Success                                                           |
| `1`  | Error (network, server, invalid data)                             |
| `2`  | Invalid command line: unknown command or option, missing argument |

## Development

Requires [Bun](https://bun.sh) (version in `packageManager` of `package.json`).

```sh
bun install
bun run errilo-cli --help
bun test
bun run lint          # Oxlint
bun run format:check  # Biome
bun run typecheck
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © IOfate
