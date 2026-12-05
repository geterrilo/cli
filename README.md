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

| Option                | Description                                                                             |
| --------------------- | --------------------------------------------------------------------------------------- |
| `-h`, `--help`        | Show help, or the help of a command (`errilo-cli <command> --help`)                     |
| `-V`, `--version`     | Show the version                                                                        |
| `--log-level <level>` | `trace`, `debug`, `info`, `log`, `warn` or `error` (default: `info`). Logs go to stderr |
| `-v`, `--verbose`     | Same as `--log-level debug`                                                             |
| `--org <slug>`        | Organization                                                                            |
| `--project <slug>`    | Project, or `<org>/<project>`                                                           |

Global options are accepted anywhere before `--`, before or after the command.

### Configuration

`errilo-cli` reads the configuration of Sentry CLI v4, so an existing CI keeps working. Each value is taken from the first source that sets it:

1. Command line: `--org`, `--project`, `--log-level`.
2. `ERRILO_*` variables: `ERRILO_URL`, `ERRILO_AUTH_TOKEN`, `ERRILO_ORG`, `ERRILO_PROJECT`, `ERRILO_LOG_LEVEL`.
3. Sentry CLI variables: `SENTRY_HOST` or `SENTRY_URL`, `SENTRY_AUTH_TOKEN` or `SENTRY_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_LOG_LEVEL`.
4. `.sentryclirc` files, from the current directory up to the root (the closest wins, key by key), then `~/.sentryclirc`:

   ```ini
   [defaults]
   url = https://app.errilo.com
   org = my-org
   project = my-project

   [auth]
   token = ...
   ```

5. Default URL: `https://app.errilo.com`. Without a configured URL, nothing is ever sent to `sentry.io`.

A project given as `<org>/<project>` also sets the organization, unless one is set by a source with a higher priority.

`errilo-cli info` prints the resolved values and where each one comes from. The token is always masked. It exits with `1` if the token, the organization or the project is missing (`--no-defaults`: only the token is required).

`errilo-cli` sends no telemetry: it only talks to the configured Errilo URL.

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
