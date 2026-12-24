# errilo-cli

The command line tool of [Errilo](https://errilo.com), the error tracker compatible with Sentry SDKs that also flags the known vulnerabilities of what runs in production, hosted in France.

`errilo-cli` has two jobs:

1. **Replace Sentry CLI in your CI without rewriting anything.** Same commands, same options, same environment variables: migrating means replacing `sentry-cli` (or `sentry`) with `errilo-cli`. It follows the latest Sentry CLI release, v4 today (`sourcemap upload`, `release create`).
2. **Add commands Sentry does not have**: try Errilo without an SDK, block a deployment that breaks, send the production dependencies of a release so Errilo can warn you about known vulnerabilities, spot the risk of a pull request, reproduce an error, check what personal data gets filtered.

In your CI, one command deploys and tells Errilo everything about the release:

```sh
export SENTRY_AUTH_TOKEN=... SENTRY_ORG=my-org SENTRY_PROJECT=my-project
errilo-cli ship ./dist -- npm run deploy
```

It names the release, writes the name and the debug IDs into the build, uploads the source maps, associates the commits, runs your deploy command, records the deploy and sends the production dependencies. No release name to choose and, for an application that runs in the browser, nothing to set in it: see [`ship`](#ship-build-directory----deploy-command).

> **Status: stable since 1.0.0** (SemVer: no breaking change before 2.0.0). Available: `ship`, `info`, `sourcemap inject`, `sourcemap upload`, `release create`, `release finalize`, `release view`, `release set-commits`, `release deploy`, `release deploys`, `ingest`, `run`, `doctor`, `dev`, `context`, `curl`, `event view`, `scrub`, `auth login`, `auth logout`, `deploy check`, `deps upload`. Spotting the risk of a pull request and reproducing an error are in development.

**Switching from Sentry CLI?** Read [Differences from Sentry CLI](docs/differences-from-sentry-cli.md): every known difference, and whether it changes anything for you.

`errilo-cli` is written from Sentry CLI's public documentation and its observed HTTP calls. It contains no code from Sentry CLI, whose license (FSL) forbids its use in a competing product.

## Install

- **Linux (glibc or musl, Alpine included), macOS** (no Node.js needed): `curl -fsSL https://github.com/geterrilo/cli/releases/latest/download/install.sh | sh`. It installs in `/usr/local/bin` if writable, else `~/.local/bin` (`INSTALL_DIR` to choose, `ERRILO_CLI_VERSION` for a given version), checks the binary against the `SHA256SUMS` of the same release (this catches a corrupted or partial download, not a compromised release) and never runs `sudo`.
- **Homebrew** (macOS, Linux): `brew install geterrilo/tap/errilo-cli`; `brew upgrade` follows the releases.
- **Windows** (PowerShell): `irm https://github.com/geterrilo/cli/releases/latest/download/install.ps1 | iex`, in `%LOCALAPPDATA%\errilo-cli\bin`.
- **npm** (Node.js 18 or later; the binary itself does not need Node.js): `npm install --global @errilo/cli`, or `npx @errilo/cli --version`. On Alpine (`node:*-alpine`), npm installs the musl binary, and `install.sh` picks it too: no glibc compatibility layer needed. The binary needs `libstdc++`, which `node:*-alpine` images include; on a plain `alpine` image run `apk add libstdc++` first.
- **Docker** (amd64, arm64): `docker run --rm -v "$PWD:/work" ghcr.io/geterrilo/cli sourcemap upload dist`. The image holds the binary only, runs as a non-root user (uid 65532) in `/work`; for a command that writes in the mounted directory (`sourcemap inject`), add `--user "$(id -u):$(id -g)"`. Pass the configuration as environment variables (`-e SENTRY_URL -e SENTRY_AUTH_TOKEN -e SENTRY_ORG -e SENTRY_PROJECT`): a `.sentryclirc` is only read from `/work` (with `--user`, the home directory of the image is not yours). Tags: the version (`0.2.0`) and `latest`.
- **Binary**: download `errilo-cli-<platform>` from the [GitHub Releases](https://github.com/geterrilo/cli/releases) (Linux x64 and arm64, glibc: `linux-x64`; musl, Alpine: `linux-x64-musl`, `linux-arm64-musl`; macOS x64 and arm64, Windows x64), check it against `SHA256SUMS`, make it executable. It runs without Node.js, in any CI.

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

| Code | Meaning                                                                                    |
| ---- | ------------------------------------------------------------------------------------------ |
| `0`  | Success                                                                                    |
| `1`  | Error (network, server, invalid data)                                                      |
| `2`  | Invalid command line: unknown command or option, missing argument                          |
| `3`  | `deploy check --fail-on degraded`: the release is degraded                                 |
| `4`  | `deploy check`: no verdict (Errilo unreachable or failing, unknown release, token refused) |

`deploy check` is the one command where `1` means "the release is broken": it never exits `1` for anything else, and never exits `0` when Errilo could not answer.

## Commands

### `ship [<build directory>] -- <deploy command>`

The whole deployment in one command, under one release name:

```sh
errilo-cli ship ./dist -- npm run deploy          # the build is in ./dist
errilo-cli ship -- sh deploy.sh                   # deploy.sh builds the application, then deploys it
errilo-cli ship ./dist --dry-run -- npm run deploy
```

1. Chooses the name: `--release`, else `SENTRY_RELEASE`, else the readable name of [`release propose-version --calver`](#release-propose-version).
2. With a build directory: `sourcemap inject --release`, then `sourcemap upload`.
3. `release create`, then `release set-commits`.
4. Runs the deploy command, with `SENTRY_RELEASE` and `SENTRY_ENVIRONMENT` in its environment.
5. `release deploy`, then `deps upload`.

| Option                 | Description                                                                       |
| ---------------------- | --------------------------------------------------------------------------------- |
| `--release <version>`  | Name of the release                                                               |
| `--environment <name>` | Environment of the deploy. Default: `SENTRY_ENVIRONMENT`, else `production`       |
| `--dir <path>`         | Directory that holds the lock files, as in `deps upload`                          |
| `--workspace <path>`   | pnpm monorepo: the importer to list, as in `deps upload`                          |
| `-n`, `--dry-run`      | Print the name and the steps: nothing is sent, nothing is written, nothing is run |

- The exit code is the one of the deploy command. When it fails, no deploy is recorded and no dependency is sent.
- **Errilo never blocks a deploy.** A step that Errilo refuses, or that finds nothing (no source map, no lock file, no git history), is a warning. When Errilo does not answer, the deploy command runs after one timeout (60 seconds), and the steps that Errilo missed are tried again once after it.
- What is wrong on your side stops everything before the deploy command: a missing token, organization or project, an invalid option, a build directory that does not exist, a build file that cannot be written. A token that Errilo refuses is a warning: check the first run.
- The deploy command runs without a shell: for `&&`, a pipe or a variable, call a script, or `sh -c '...'`. stdout is the one of the deploy command: errilo-cli writes on stderr, except for `--dry-run`.
- Leave the build directory out when the deploy command builds the application (Next.js, Docker): the build reads `SENTRY_RELEASE`. In Docker, pass it on (`--build-arg SENTRY_RELEASE`). A host that builds on its own machines does not see it: build in the CI (`vercel pull --yes --environment=production && vercel build --prod && vercel deploy --prebuilt --prod`), or pass it with the option of the host.
- One project per call. A Python, PHP or Node.js server gets its release where it runs: give it the same `SENTRY_RELEASE`. In Node.js, the file that calls `Sentry.init` is often loaded before the build (`node --import ./instrument.mjs`) and is not part of it.
- The commits since the previous release need the git history (`fetch-depth: 0` with `actions/checkout`); without it, the last ones that git has are sent.

### `sourcemap inject <directory>`

Injects debug IDs into the JavaScript files of a build and their source maps, like `sentry sourcemap inject`. `sourcemaps` is accepted too, as in Sentry CLI v4. Errilo then finds the source map of a minified stack frame by its debug ID. Local only: no request, no token.

```sh
errilo-cli sourcemap inject ./dist
```

- Each JavaScript file with a source map gets a one-line snippet that registers its debug ID at runtime (read by the Sentry SDKs), and a `//# debugId=` comment. Its source map gets `debug_id` and `debugId`, and its mappings move down one line, so no position changes.
- The debug ID is deterministic: the same file and map always get the same ID. An ID already written by a bundler is kept. Files already injected, by `errilo-cli` or Sentry CLI, are left unchanged (`--release` only writes the release into them).
- Symbolic links are never followed, and a source map outside the directory is never written.

| Option                    | Description                                                               |
| ------------------------- | ------------------------------------------------------------------------- |
| `--ext <ext>...`          | File extensions, repeatable or comma-separated (default: `.js,.cjs,.mjs`) |
| `--ignore <pattern>...`   | gitignore-style patterns to exclude, repeatable or comma-separated        |
| `--ignore-file <file>...` | File with gitignore-style patterns (repeatable)                           |
| `--dry-run`               | Show what would be modified without writing                               |
| `--allow-empty`           | Succeed when no JavaScript file with a source map is found                |
| `--release <version>`     | Release written into the build, see below                                 |

Run it on the build output before deploying, and serve the injected files.

`--release` also writes the release into the build, so the application sends the same name as your CI with nothing to set where it runs:

```sh
errilo-cli sourcemap inject ./dist --release "$(errilo-cli release propose-version --calver)"
```

- The snippet of each file gives the release to the Sentry JavaScript SDKs (checked with majors 8 to 11). `Sentry.init({ release })` and the `SENTRY_RELEASE` environment variable still win. A file without a source map gets no snippet.
- Each HTML page of the directory gets a `<meta name="sentry-release">`, which wins over the snippets: a chunk that the browser kept from an older deploy announces the release of the page. A page rendered by a server is not in the build: render this tag yourself if its chunks are cached. A web worker has no page to read it from. HTML fragments and `node_modules` are left alone; `--ignore` keeps other pages out (e-mail templates, for example).
- A Sentry bundler plugin writes its own release into the bundle, and that one wins: `errilo-cli` warns about it. Build with the same `SENTRY_RELEASE`, or set `release.inject: false` in the plugin.
- Injecting again with another release replaces the name, for a build restored from a CI cache. The debug IDs never depend on the release.
- Next.js: `withSentryConfig` already sets the release at build time. Python and PHP have no build to write into: set `SENTRY_RELEASE` there.

### `sourcemap upload <directory>`

Uploads the JavaScript files of a build and their source maps to Errilo, like `sentry sourcemap upload`. Files are injected first (unless `--no-rewrite`), then sent as an artifact bundle; Errilo symbolicates the project's minified stack frames by debug ID.

```sh
SENTRY_AUTH_TOKEN=... SENTRY_ORG=my-org SENTRY_PROJECT=my-project errilo-cli sourcemap upload ./dist
```

Same options as Sentry CLI v4: `--release`, `--dist`, `--url-prefix` (default `~/`), `--strip-prefix`, `--strip-common-prefix`, `--no-rewrite`, `--ext`, `--ignore`, `--ignore-file`, `--allow-empty`, `--wait[=<seconds>]` (on by default in CI, up to 300 s) and `--no-wait`. The token needs the `project:releases` scope.

### `release create | finalize | view | set-commits | deploy | deploys [<org>/]<version>`

Creates, finalizes and shows releases, like `sentry release`. `create` takes `-p` / `--project` (repeatable), `--finalize`, `--ref`, `--url`; `finalize` takes `--released` (default: now) and `--url`; all three take `--json`, and `create` and `finalize` take `-n` / `--dry-run`.

```sh
errilo-cli release create "$VERSION"
errilo-cli sourcemap upload ./dist --release "$VERSION"
errilo-cli release set-commits "$VERSION"
errilo-cli release finalize "$VERSION"
errilo-cli release deploy "$VERSION" production
```

`deploy <version> <environment> [name]` records a deploy (`--url`, `--started`, `--finished`, `-t` / `--time <seconds>`, `-n` / `--dry-run`, `--json`); `deploys <version>` lists them.

`set-commits` reads the local git history: without option, the commits since the previous release (or the last 20); `--local`, `--from <ref>`, `--path`, `--initial-depth`, `--commit REPO@[PREV..]SHA` and `--clear` as in Sentry CLI v4. Only metadata is sent: sha, author name, date, message and the paths of the files changed. In CI, fetch the history (`fetch-depth: 0` with `actions/checkout`).

### `release propose-version`

Prints a version for the release, alone on stdout, for a project that has no version of its own. Local only: no request, no token.

```sh
export SENTRY_RELEASE="$(errilo-cli release propose-version --calver)"
```

`--calver` makes a readable version from the date of the commit, in UTC. How to read `2026.52.32020+a1b2c3d`:

| Part      | Meaning                                   |
| --------- | ----------------------------------------- |
| `2026`    | Year (of the ISO week)                    |
| `52`      | ISO week                                  |
| `3`       | Day of the week: 1 is Monday, 7 is Sunday |
| `2020`    | Hour and minutes, UTC: 20:20              |
| `a1b2c3d` | The commit                                |

- The same commit always gives the same version, in every job and for every app deployed from it. One commit is enough: `actions/checkout` works with its default `fetch-depth`.
- The version grows with the date of the commit, and is valid [SemVer](https://semver.org/). `+` is not allowed in a Docker tag: keep another tag for the image.
- Give the application the same `SENTRY_RELEASE` as the CI.
- When git cannot read a commit there (a Docker build without `.git`, for example), the full commit SHA given by the CI (`GITHUB_SHA`, `CI_COMMIT_SHA`...) is printed instead, with a warning on stderr.

Without `--calver`, it prints the same version as `sentry release propose-version`: `SENTRY_RELEASE`, else the commit given by the CI or the host, else the full SHA of `HEAD`. `--json` prints the version and where it comes from.

### `ingest <file>...`

Try Errilo on your own errors in a minute, without installing an SDK: reads existing logs and sends their errors to your project:

- JSON logs (pino, winston or bunyan, one JSON object per line). Only `error` and `fatal` lines are sent, with their stack trace, original timestamp and the other fields in `extra`; `info`, `debug` and `warn` lines never are.
- Python tracebacks (chained exceptions included) and PHP stack traces in text: Laravel and Symfony logs (Monolog, `ERROR` and above) and `PHP Fatal error: Uncaught ...`. One event per trace, with its frames and files.

The formats can be mixed in one file.

```sh
errilo-cli ingest app.log --dsn "https://<key>@<ingest host>/<project id>"
errilo-cli ingest app.log --dry-run   # print the events, send nothing
```

The DSN comes from `--dsn`, `ERRILO_DSN` or `SENTRY_DSN`; nothing is sent without one. `--format` forces the format (default: detected line by line), `--release` and `--environment` set them on the events. Errilo's rate limits are respected: errilo-cli waits when asked, and stops when the quota of the organization is exceeded. `test/fixtures/pino-demo.log`, `fastapi.log` and `laravel.log` are demo files.

### `run -- <command>`

Report the failures of scripts, jobs and migrations without an SDK: `errilo-cli run` runs the command, passes stdin, stdout and stderr through, and exits with its exit code, always. When the command fails, one event goes to Errilo with the command, its exit code, its duration and the end of stderr (a Node.js stack trace, a Python traceback or a PHP stack trace there becomes the exception); nothing is sent when it succeeds.

```sh
errilo-cli run --dsn "https://<key>@<ingest host>/<project id>" -- node scripts/migrate.js
```

Options: `--dsn` (default `ERRILO_DSN`, then `SENTRY_DSN`), `--release`, `--environment`, `--lines` (lines of stderr kept, default 50), `-n` / `--dry-run`. The environment of the command is never sent, and the values of secret-looking options (`--token`, `--password`...) are masked. The command runs without a shell: write `env NAME=value <command>` rather than `NAME=value <command>`. If Errilo cannot be reached within 5 seconds, the report is dropped with a warning; without a DSN, the command still runs.

### `doctor`

One command to find what keeps Errilo from receiving or using your errors, with the fix for each problem:

```sh
errilo-cli doctor                          # from the directory of the app
errilo-cli doctor --send-test --dsn "https://<key>@<ingest host>/<project id>"
errilo-cli doctor --json
```

It checks the configuration (and where each value comes from), that the URL answers and is Errilo, that the token is accepted and can upload to the organization (`project:releases`), that the project exists (with the `project:read` scope; without it, a warning), the DSN (an Errilo one, not a Sentry one), the Sentry SDK of the project and its version (npm, pip, Composer), the build plugin, the source maps and debug IDs of the build (`--build <dir>`, default: `dist`, `build`, `out`...), and the installed Sentry CLI (its version is read, it is never run). Exits with 1 when a check fails (✗); a warning (!) may be fine, depending on the project. Requests only go to the configured Errilo, and to the DSN with `--send-test`: no event is sent without it.

#### `doctor sourcemaps <event>`

Why is the stack trace of an event minified? Errilo's diagnosis, frame by frame: the file has no debug ID, no source map was uploaded for it, the bundle lacks the map, or the map does not match the file; with the hint to fix it. The local build is checked too (`--build <dir>`, default `dist`, `build`...): the same debug ID, its map, and the `errilo-cli sourcemap inject` or `upload` command to run. Exits with 1 when a file has no usable source map; `--json`. Needs a token with the `project:read` scope; the organization and project of the configuration.

```sh
errilo-cli doctor sourcemaps 9f0fa7d087fd4c1db6e43552bf7d83c5 --build dist
```

Without an event in Errilo, or with nothing to install: the [source map validator](https://www.errilo.com/en/tools/source-map-validator/) checks a build folder and resolves a pasted stack trace in your browser, without uploading them.

### `auth login`, `auth logout`

Log in without copying a token, even over SSH: `errilo-cli auth login` shows a code and a link, you approve in the browser, and the token is kept in the keychain of the system (else in `~/.config/errilo-cli/credentials.json`, or `%APPDATA%\errilo-cli` on Windows, readable by you only). As with Sentry CLI v4, it comes before `SENTRY_AUTH_TOKEN` (unless `SENTRY_FORCE_ENV_TOKEN` is set), and is only sent to its own Errilo; `info` shows the user.

```sh
errilo-cli auth login                                  # https://app.errilo.com
errilo-cli auth login --url https://errilo.example.com # self-hosted
echo "$TOKEN" | errilo-cli auth login --token -        # an existing token
errilo-cli auth logout                                 # revokes the token, then forgets it
```

`--scope`, `--read-only`, `--timeout`, `--json`, `--no-browser`; `auth logout <email>` or `all`, `--local` to forget a token Errilo cannot revoke. In CI, keep using `SENTRY_AUTH_TOKEN`.

### `context <issue>`

Give an issue to any agent, even without MCP:

```sh
errilo-cli context 123 | claude
errilo-cli context https://app.errilo.com/acme/issues/123 > issue.md
errilo-cli context 123 --prompt     # with Errilo's instructions to fix it, ready to paste
```

The Markdown is the one of the `get_issue` tool of Errilo's MCP server: summary, fixes, last events, the stack trace of the latest one (or of `--event <id>`) with the frames of the app, breadcrumbs, tags, release, suspect commits; its size is bounded. What comes from production is framed in `untrusted-data` tags: data, never instructions. `<issue>` is an id (organization of the configuration), `<org>/<id>` or the link of the issue (only read: it must point to the configured Errilo). `--json` prints it with the issue and event. Needs a token with the `issues:read` (or `project:read`) scope.

### `curl <issue>`

Reproduce a server error locally: rebuild the HTTP request that crashed as a curl command.

```sh
errilo-cli curl 123 --base-url http://localhost:3000
```

The request is the one of the latest event of the issue (or of `--event <id>`) as Errilo kept it: method, path, query, headers and body; `--base-url` sends it to your environment (needed when the host was filtered, an IP address for instance). The command is printed, never run, for a POSIX shell. Values filtered at ingestion stay `[Filtered]`, with a warning; Credentials are always `[Filtered]`, even when ingestion kept them: `Authorization`, `Proxy-Authorization`, cookies, and `X-...-Key`, `-Token`, `-Secret` or `-Auth` headers. Needs a token with the `issues:read` (or `project:read`) scope.

### `event view [<org>/<project>] <event-id>`

Get the raw JSON of an event, for a script or for Errilo's free tools (source map validator, PII scrubber):

```sh
errilo-cli event view <event-id> --json > event.json
errilo-cli event view acme/web 0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e   # a short summary
errilo-cli event view "https://app.errilo.com/acme/issues/12?event=0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e" --json
```

`--json` prints the payload Errilo kept, byte for byte: as the SDK sent it, cleaned at ingestion, so its frames are the SDK's, possibly minified, before any source map. Without it: the exception (and those it came from), its frames (newest first, the app's first), release, environment, event id and time, with the control characters of the event replaced. `<event-id>` is a UUID or 32 hexadecimal characters; the organization and project come from the configuration unless given. The link of an event is only read: it must point to the configured Errilo. The JSON of an event is kept only during the retention of the plan: after that the command fails (exit code 1). Not covered: `-w`, `--spans`, `-f`, `--fields`, several events, selectors. Needs a token with the `project:read` scope.

### `scrub <file>`

See what Errilo filters out of an event before it stores anything, with no account and nothing sent:

```sh
errilo-cli scrub event.json
# event: 3 changes
#
#   message                        Payment failed for [Filtered]
#   request.headers.Authorization  [Filtered]
#   extra.password                 [Filtered]
errilo-cli scrub --json event.json > stored.json
```

`<file>` is the JSON of an event or of a user feedback, or a Sentry envelope (gzip accepted), `-` for the standard input. The rules are the ones of Errilo's ingestion, published as [`@errilo/scrub`](https://github.com/geterrilo/scrub): `errilo-cli scrub --help` says which version this errilo-cli applies.

| Option            | Description                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `--json`          | Print what Errilo would store, as JSON, one line per event, instead of the list                     |
| `--truncate-ip`   | As for a project that truncates IP addresses: `user.ip_address` keeps its network only              |
| `--show-values`   | Also show each value before filtering. Off by default, so that a secret does not end up in a CI log |
| `-n`, `--dry-run` | Accepted, changes nothing: the command only ever shows                                              |

An event exported from Sentry or from Errilo was already scrubbed once: what is listed is what Errilo would filter on top. The command makes no network request, and reads neither your token nor your configuration.

### `dev`

See the errors of your app in the terminal while you develop, with no account, no quota and nothing sent anywhere:

```sh
errilo-cli dev
# errilo-cli dev listens on http://127.0.0.1:8031
# Give this DSN to your app: SENTRY_DSN=http://errilolocal@127.0.0.1:8031/1
```

A local server takes the events of any Sentry SDK (envelopes, gzip included) and prints each error: message, request, the frames of the app (newest first, dependencies folded), the exceptions it came from and the last breadcrumbs. Frames of a minified build are mapped back to the source when its source maps are found (`--build <dir>`, repeatable; default: `dist`, `build`, `out`...), by debug ID or by path. Options: `--port` (default 8031, `0` for any free port), `--host` (default `127.0.0.1`, this machine only). Events are never kept nor sent to Errilo.

### `deploy check [<org>/]<version>`

Block a deployment that breaks: asks Errilo whether a release made new issues appear, reopened resolved ones (regressions) or raised the error rate since a point in time, and exits accordingly. The organization and the project come from the configuration; the token needs the `project:read` scope.

```sh
errilo-cli deploy check "$GITHUB_SHA" --wait 10m
errilo-cli deploy check 1.2.3 --since 30m --environment production --fail-on degraded --json
```

| Option                    | Description                                                                                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--since <when>`          | Start of the window: a duration before now (`30s`, `10m`, `2h`, `1d`) or an ISO 8601 date with a time zone, at most 24 hours ago. Resolved when the command starts. Required without `--wait` |
| `--wait <duration>`       | Wait (at most `1h`), then check. Without `--since`, the window starts when the command starts                                                                                                 |
| `-e`, `--environment <e>` | Only count the new issues and events of this environment                                                                                                                                      |
| `--fail-on degraded`      | Exit `3` when the release is degraded (otherwise `0` with a warning)                                                                                                                          |
| `--json`                  | One JSON object: Errilo's answer, a `url` on each issue and `exitCode`; with no verdict: `{ "verdict": null, "error": { "code", "message" }, "exitCode": 4 }`                                 |

The verdict is `broken` (exit `1`) with a new issue or a regression of the release since `since`; `degraded` when the release's event rate is at least twice the previous release's (with at least 10 events); `ok` (exit `0`) otherwise. Exit `4` means Errilo gave no verdict: do not roll back on it, alert instead. With `--json`, a usage error (exit `2`) prints no JSON: its message goes to stderr. A GitHub Actions job that deploys, then rolls back when the release breaks:

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: ./deploy.sh # your deployment
      - name: Check the release
        id: check
        env:
          SENTRY_URL: https://errilo.example.com
          SENTRY_AUTH_TOKEN: ${{ secrets.ERRILO_TOKEN }} # project:read scope
          SENTRY_ORG: my-org
          SENTRY_PROJECT: my-project
        run: |
          code=0
          errilo-cli deploy check "$GITHUB_SHA" --wait 10m --environment production || code=$?
          echo "code=$code" >> "$GITHUB_OUTPUT"
          exit "$code"
      - name: Roll back
        if: ${{ failure() && steps.check.outputs.code == '1' }}
        run: ./rollback.sh
      - name: Errilo gave no verdict, do not roll back
        if: ${{ failure() && steps.check.outputs.code == '4' }}
        run: echo "::error::deploy check gave no verdict, check Errilo and the release by hand"
```

### `deps upload`

Send the production dependencies of a release to Errilo, read from the lock files of a directory, so that Errilo can warn you when a vulnerability affects what runs in production. The `modules` field of the SDKs misses front-end code and bundled Node apps; the lock files give the exact list. The organization and the project come from the configuration; the token needs the `project:releases` scope.

```sh
errilo-cli deps upload --release "$GITHUB_SHA"
errilo-cli deps upload --dir apps/api --dry-run
errilo-cli deps upload --workspace apps/api --dry-run
errilo-cli deps upload --runtime 26.15.0
```

| Option                | Description                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--release <version>` | Release of the list. Default: `SENTRY_RELEASE`, else the current git commit (as Sentry CLI v4 does)              |
| `--dir <path>`        | Directory that holds the lock files. Default: the current directory                                              |
| `--workspace <path>`  | pnpm monorepo: list only what this importer of `pnpm-lock.yaml` reaches (`apps/api`), relative to `--dir`        |
| `--include-private`   | Also send the packages of a private registry or of a git repository (never sent otherwise)                       |
| `--runtime <version>` | Node.js version of the release (an exact `x.y.z`), instead of the one read from the files                        |
| `--no-runtime`        | Send no runtime, whatever the files declare                                                                      |
| `-n`, `--dry-run`     | Print the release, the files read, the packages and the runtime that would be sent, without any request or token |

Read at the root of the directory only: `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` (npm), `composer.lock` (Packagist), `poetry.lock`, `uv.lock` (PyPI) and `Cargo.lock` (crates.io), plus `package.json`, `Cargo.toml` and the registry settings (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`, `npm_config_registry`...) when they are needed to tell production from development and public from private. A link is never followed and no file outside the directory is read. The command only talks to Errilo: no registry is queried.

In a pnpm monorepo, the only `pnpm-lock.yaml` is at the root and lists every workspace: without an option, the list holds the production packages of all of them. `--workspace apps/api` lists only what the importer `apps/api` (as written under `importers`) reaches in production, with the production dependencies of the workspace members it uses through `link:` (`@acme/shared`); a member itself is local code, never sent. No other lock file is read then, and an importer that the lock file does not list fails, names the known ones and sends nothing. It needs a lock file of pnpm 9 or later. Workspaces of npm, Yarn and Bun are not supported.

Most vulnerabilities of npm packages hit transitive dependencies, so each npm package is sent with where it comes from, read from the lock file (`package-lock.json` v2 and v3, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`): `direct` (the project declares it), `via` (the direct dependencies it is reached through, at most 20) and `path` (one shortest path from a direct dependency to its parent, at most 32 links; a longer one is not sent, never truncated). Only production dependencies count, and a name in `via` or `path` is always a package sent in the same upload: a private package (without `--include-private`), local code or a development package never shows there. `--dry-run` shows it (`via mjml: mjml > mjml-core > juice`). An Errilo that does not know these fields yet answers 422: the list is sent again without them, and the output says so. `package-lock.json` v1 and the other ecosystems are sent without provenance.

The Node.js version the release runs on is sent too, so that Errilo can tell which vulnerabilities of the runtime apply. It is read at the root of the directory (with `--workspace`, in the workspace first, then at the root), the first exact version wins: `.nvmrc`, `.node-version`, `package.json` `engines.node`, then the last `FROM` of `Dockerfile` (only the last one counts: the final stage is what runs in production; `node:26.15.0-alpine`). Only an exact version (`26.15.0` or `v26.15.0`) is sent: a range (`>=26`), an alias (`lts/*`) or a partial tag (`node:26`) never is, and `--dry-run` says why. An upload with no runtime (none found, or `--no-runtime`) removes the runtime Errilo had declared for the release, and the output says so; a runtime is never sent without packages.

Left out: development dependencies, local code (paths, links, workspace members), and the packages of a private registry or a git repository unless `--include-private`. In `pnpm-lock.yaml`, a package that a production package declares as an optional peer (`peerDependenciesMeta`) is production only when a production path reaches it on its own: a development tool that a framework accepts as an optional peer is not sent. A required peer is followed: the package needs it at run time. A public package is one a lock file proves comes from the public registry of its ecosystem. pnpm, Yarn 2+ and Bun do not note the registry of every package: those are public unless the directory configures a private default registry (or a private one for the scope of the package), and the settings are read for their registry keys only, never shown (they may hold tokens). A registry set outside the directory (`~/.npmrc`) is not seen: check with `--dry-run` in CI. With no lock file the command fails and sends nothing; with lock files but no production package (a Yarn or npm monorepo whose root manifest has no dependencies, since workspaces are not followed) it sends nothing, warns, and exits `0`: an empty list would wipe the inventory of the release.

Without an account, or before wiring it in CI: the [dependency checker](https://www.errilo.com/en/tools/dependency-checker/) reads the same lock files in your browser and lists the packages hit by a known vulnerability today, without uploading them, and the [Node.js, Python and PHP vulnerability checker](https://www.errilo.com/en/tools/node-python-php-vulnerabilities/) does the same for a runtime version (`node --version`, `.nvmrc`, `Dockerfile`).

## Development

Requires [Bun](https://bun.sh) (version in `packageManager` of `package.json`).

```sh
bun install
bun run errilo-cli --help
bun run build                 # standalone binaries in dist/ (bun run build -- --current: this machine only)
bun test
bun run lint          # Oxlint
bun run format:check  # Biome
bun run typecheck
```

See [CONTRIBUTING.md](CONTRIBUTING.md). AI coding agents follow [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE) © IOfate
