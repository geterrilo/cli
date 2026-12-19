# AGENTS.md

Rules for any AI coding agent (Claude Code, Codex, Cursor, Copilot...) working on this repository, and for the people who drive them. Human contributors: read [CONTRIBUTING.md](CONTRIBUTING.md) too. Claude Code reads this file through `CLAUDE.md`.

## Project

`errilo-cli`: Errilo's CLI, a drop-in replacement for Sentry CLI (latest major, v4 today) plus commands Sentry does not have. Public repository, MIT.

## Hard rules

- **Never read, copy or translate Sentry CLI source code** (FSL). Work only from its public documentation and from the HTTP calls observed against a disposable Errilo. Never paste Sentry CLI source in issues, commits or code comments.
- **Only the latest Sentry CLI syntax** (v4: singular `sourcemap`, `release`). An older syntax gets a `UsageError` naming the v4 command; never an alias of an older syntax. Only the aliases the latest version itself accepts are kept (v4: `sourcemaps` for `sourcemap`, `release new` for `release create`), through `Command.aliases` or the subcommand aliases of a command. The v3 syntax and the v4 commands not covered are explained by `src/compat.ts`, never run.
- **No telemetry**: requests only go to the configured Errilo URL. The default URL is Errilo's, never `sentry.io`.
- **Tokens never appear** in output, error messages or debug logs.
- **Everything public is in English**: issues, issue comments, pull requests, commits, docs and code comments. The repository is public, and English is what lets contributors and users who do not read French follow the project.
- **Conventional Commits in English** (enforced by commitlint in CI). SemVer from `0.1.0`; version and changelog are generated from commits.
- **Oxlint lints, Biome formats.** Biome's linter stays disabled (`biome.json`); lint rules go in `.oxlintrc.json`.
- **Workflows only get `contents: read`**, except `release.yml` (geterrilo/cli#3): `contents: write` and `pull-requests: write` for release-please, `contents: write` and `id-token: write` for the publish job, `packages: write` for the docker job, none for the homebrew job (it writes to geterrilo/homebrew-tap with `secrets.HOMEBREW_TAP_TOKEN`, a fine-grained token limited to that repository); none of them runs code of the repository. No secrets in the repository.
- **No AI attribution**: no `Co-Authored-By` trailer for an AI, no "Generated with..." line in commits, issues or pull requests. The person who submits the change is responsible for it.

## Layout

- `src/main.ts`: entry point, sets the process exit code.
- `src/cli.ts`: `run(argv, io, options)` parses global options (`--help`, `--version`, `--log-level`, `-v`, `--org`, `--project`) and dispatches to a command. Never throws. `options` injects `env`, `cwd` and `homeDir` for tests.
- `src/config.ts`: resolves URL, token, org and project like Sentry CLI v4 (flags, `ERRILO_*`, `SENTRY_*`, `.sentryclirc` walked up then `~`, default URL). Commands read it through `context.config()`, lazily. Every value keeps its source, shown by `info`.
- `src/commands/`: one file per command, registered in `src/commands/index.ts`. A command implements `Command` (`src/commands/types.ts`) and returns its exit code, or throws `CliError` / `UsageError` (`src/errors.ts`). Commands with subcommands set `handlesHelp` and show their own `--help`.
- `src/args.ts`: `parseCommandArgs()` (strict `node:util` `parseArgs`, errors as `UsageError`) and `splitList()` for repeatable comma-separated options.
- `src/sourcemap/`: `files.ts` scans a directory for JS + source map pairs (never follows links, never leaves the directory, a map is a `.map` file that parses as one), `inject.ts` is a pure text-to-text injection, `debug-id.ts` holds the deterministic ID, the `//# debugId=` comment and errilo-cli's own registration snippet, `bundle.ts` builds the artifact bundle (deterministic zip), `upload.ts` runs the chunk upload protocol (options, assemble, chunks, assemble, optional wait).
- `src/compat.ts`: what to say about a command errilo-cli does not run (Sentry CLI v3 syntax with its v4 equivalent, v4 commands not covered, "did you mean"); it builds messages only, never runs anything, and never shows back an option that looks like a secret.
- `src/ingest/` and `src/commands/ingest.ts`: `ingest` reads JSON logs (`formats.ts`: pino, winston, bunyan; only `error` and `fatal` become events), parses V8 stack traces (`stack.ts`), finds Python tracebacks and PHP stack traces in the other lines (`text-traces.ts`, `TraceScanner`, fed line by line; also used by `run` on stderr) and sends one envelope per event to the DSN (`send.ts`), the only place it goes: no access token, `Retry-After` respected, stop on `quota_exceeded`.
- `src/commands/run.ts`: `run` spawns the command (stdin and stdout inherited, stderr shown and its tail kept), always exits with its exit code, and on failure sends one event with `sendEvent` limited to one attempt and 5 seconds; never sends the environment, masks secret-looking options.
- `src/commands/doctor.ts` and `src/doctor/`: `doctor` runs its checks and prints them (or `--json`), exit 1 when one fails. `errilo.ts` calls the configured Errilo (`/api/v1/meta` without the token, the only call outside `ErriloClient`: configured origin only, redirects never followed; `/api/v1/auth/me`, the chunk upload options for the `project:releases` scope, the project list) and sends the test event only with `--send-test`; `sourcemaps.ts` is `doctor sourcemaps <event>`: Errilo's symbolication diagnosis (`/api/v1/.../events/<id>/symbolication`, `project:read`) by file, and the local build (same path first, else same debug ID); `project.ts` only reads files of the project (manifests, lock files, the build through `scanDirectory`) and never runs Sentry CLI.
- `src/commands/dev.ts` and `src/dev/`: `dev` runs a local ingestion server (`server.ts`, `Bun.serve` on `127.0.0.1` by default) that never calls Errilo: `envelope.ts` decompresses and splits envelopes, `render.ts` prints an event for a terminal (control characters of the event replaced), `symbolicate.ts` maps frames back with the source maps of local build directories (`scanDirectory`, mappings decoded by `@jridgewell/sourcemap-codec`).
- `src/commands/deps.ts` and `src/deps/`: `deps upload` reads the lock files at the root of `--dir` (`collect.ts`; one reader per format: `npm-lock.ts`, `pnpm-lock.ts`, `yarn-lock.ts`, `bun-lock.ts`, `composer-lock.ts`, `poetry-lock.ts`, `uv-lock.ts`, `cargo-lock.ts`) and sends `{ ecosystem, name, version }` of the production packages to `PUT .../releases/<version>/packages` (`project:releases`, `ErriloClient` only; `--dry-run` sends nothing and needs no token). Every file goes through `DirectoryReader` (`files.ts`: plain relative paths, a link or a non-regular file never read, `O_NOFOLLOW`, 100 MiB cap). `runtime.ts` reads the declared Node.js version (`.nvmrc`, `.node-version`, `package.json` `engines.node`, last `FROM` of `Dockerfile`; an exact version only, never a range or an alias). `registries.ts` tells public from private (a lock file note, else the registry keys of `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml` and the environment, never shown). A private package needs `--include-private`; local code is never sent; no lock file is an error, never an empty list.
- `src/commands/context.ts` and `src/commands/curl.ts`: read an issue through `/api/v1` (`ai-prompt` without instructions, the same text as the MCP `get_issue`; the request of an event). `src/issue-ref.ts` reads `<id>`, `<org>/<id>` or the link of an issue, refused when it points to another server than the configured one. `ErriloClient` takes the scope of the command, named on a 403.
- `src/commands/event.ts`: `event view [<org>/<project>] <event-id>` (or the link of an event, its project read from `GET /api/v1/organizations/<org>/issues/<id>` after the origin check) asks `/api/v1/organizations/<org>/projects/<project>/events/<id>/json` (`project:read`). `--json` prints the bytes of the answer unchanged (UTF-8 decoded losslessly, byte order mark kept, never `response.text()`); otherwise a summary built with `src/dev/render.ts` helpers, every value through `clean`. `HttpError.code` carries the `code` of an `/api/v1` error body (`payload_expired`). The v4 options and targets not covered are usage errors, nothing requested.
- `src/commands/scrub.ts` and `src/scrub/`: `scrub <file>` shows what ingestion filters out of an event, with the rules of `@errilo/scrub` (pinned to the version Errilo runs in production: upgrade both together). `read.ts` reads the JSON of an event or feedback, or an envelope (`src/dev/envelope.ts`); `diff.ts` lists what changed. No network, no configuration, no login (`noToken`); the values before filtering are only shown with `--show-values`.
- `src/commands/auth.ts` and `src/credentials.ts`: `auth login` (device flow RFC 8628 or `--token`) and `auth logout` (revocation RFC 7009), only with the Errilo logged in to; the link of the device flow is refused outside it. The token goes to `Bun.secrets` (keychain), else to the credentials file in `0600`, refused when others can read it. `cli.ts` reads the login before the command (the keychain is asynchronous): as in Sentry CLI v4 its token comes first unless `SENTRY_FORCE_ENV_TOKEN`, for its own origin only. Tests set `ERRILO_CREDENTIALS_STORE=file` and a home of their own: never the keychain of the machine.
- `src/git.ts`: `GitRepository` reads the local history for `release set-commits`, by running `git` without a shell (argument array); a value from the command line or the server never reaches git as an option.
- `src/commands/deploy.ts` and `src/commands/deploy-check.ts`: `deploy check` asks `/api/v1/organizations/<org>/projects/<project>/release-check` (`project:read`) and exits 0 `ok`, 1 `broken`, 3 `degraded` with `--fail-on degraded`, 4 when there is no verdict (any failure of Errilo or of its answer: never 0, never 1), 2 for a wrong command line (a 422 on `since` included). `--since` is resolved at launch and checked locally (at most 24 hours, with the wait counted); the wait goes through `context.sleep`. Issue titles come from production: control characters replaced.
- `src/commands/release-common.ts`: helpers of the `release` subcommands (`[<org>/]<version>`, release paths). The command context also carries `cwd` (where `.sentryclirc` and the git history are read).
- `src/http.ts`: `ErriloClient`, the only way to call Errilo: refuses any URL outside the configured origin, redacts the token from errors.
- `src/exit-codes.ts`: 0 success, 1 error, 2 usage, 3 degraded, 4 no verdict (the last two for `deploy check`). Keep the README table in sync.
- `src/logger.ts`: logs go to stderr; stdout is for command output only.
- `test/`: `bun test`. `runCli()` in `test/helpers.ts` runs the CLI in process and captures stdout, stderr and the exit code. `test/mock-errilo.ts` is a local Errilo (chunk upload, releases, recorded requests, unzipped bundles).
- `scripts/build.ts`: `bun build --compile` for linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl (Alpine), darwin-x64, darwin-arm64, windows-x64 (x64 in baseline builds, for older CPUs). A glibc machine never gets a musl binary, and the reverse: the launcher, `install.sh` and `currentTarget()` choose by libc. The binaries never load the `.env` nor the `bunfig.toml` of the directory they run in (`--no-compile-autoload-*`). `scripts/check-binaries.ts` checks that no build data (environment, checkout path) is embedded; `scripts/smoke-binary.ts` runs the binary of the machine.
- Releases: `release-please-config.json` and `.release-please-manifest.json`; `.github/workflows/release.yml` (the only workflow with `contents: write`, `id-token: write` and `packages: write`). `scripts/npm-packages.ts` builds the npm packages in `npm-dist/` (`@errilo/cli`, the launcher `npm/cli/bin/errilo-cli.js`, plus one `@errilo/cli-<platform>` per binary, as optional dependencies); `scripts/check-npm-packages.ts` checks their contents and runs `errilo-cli --version` after an `npm install`; `scripts/test-alpine.sh` runs the musl binary, `install.sh` and the npm install in Alpine containers (CI).
- `install/install.sh` (POSIX sh) and `install/install.ps1`: install the binary of a release, checked against `SHA256SUMS`, without sudo and without writing anywhere but the install directory; attached to every GitHub Release. `scripts/test-install.sh` tests `install.sh` against the binaries of `dist/` (CI).
- `docker/Dockerfile`: the image of GHCR (distroless/cc pinned by digest, user 65532, `WORKDIR /work`, no `RUN`). `scripts/docker-context.sh` builds its context from `dist/` (only the two glibc Linux binaries and the Dockerfile: the Docker image and the Homebrew formula never use the musl ones), `scripts/test-docker.sh` checks the image (CI and release build).
- `scripts/homebrew-formula.sh`: the formula of geterrilo/homebrew-tap (`brew install geterrilo/tap/errilo-cli`), from the `SHA256SUMS` of a release; generated by the release build job, committed to the tap by the homebrew job. `scripts/test-homebrew.sh` installs it from the binaries of `dist/`, runs its test and `brew audit --strict` (CI and release build).
- `test/fixtures/`: real Vite and webpack bundles, never edited (excluded from Biome and Oxlint). See its README.

## Tickets and tests

- Issues are GitHub issues of `geterrilo/cli`, read with `gh` (see `docs/agents/issue-tracker.md`). The issue is the spec of a change: its scope, out of scope, acceptance criteria and forbidden cases (`Forbidden cases`).
- One ticket = one command or one building block, with its tests, in one commit with `Closes #<n>`. The maintainer pushes to `main` directly; contributors open a pull request from a fork ([CONTRIBUTING.md](CONTRIBUTING.md)).
- **Releases**: release-please keeps a release pull request up to date from the commits of `main` (version and `CHANGELOG.md`). Merging it publishes the release: GitHub Release with the binaries and `SHA256SUMS`, then npm. Never edit `CHANGELOG.md` or the version by hand, never republish a version.
- **`docs/differences-from-sentry-cli.md` is updated in the same commit** as any change to a command or the configuration: every difference from Sentry CLI v4, with its impact (None, Check, Change). Developers and agents read it before switching.
- Test through `runCli()` (exit code and both streams), not internal functions only. Every forbidden case of the issue has a test.
- Commands that call Errilo are tested against `test/mock-errilo.ts`; end-to-end checks against a disposable Errilo live in the compatibility suite of geterrilo/errilo.

## Reviews before every commit

Same workflow as geterrilo/errilo, adapted to this repository: the base is `origin/main`.

1. **Targeted checks first**: the tests of what changed, `bun run lint`, `bun run typecheck`.
2. **Security review**, following [`.claude/skills/security-review/SKILL.md`](.claude/skills/security-review/SKILL.md) (any agent can run it; Claude Code as `/security-review`), of the change against `origin/main`, new files included: tokens (output, errors, logs, where they are sent), every network request (only the configured Errilo), every file read or written (never outside the given directory, never through a link, never a file that was not asked for), and the forbidden cases of the issue. Fix what it finds and review again until nothing is left. A point that is debatable or needs a decision is not settled alone: ask the user.
3. **Code review**, following [`.claude/skills/code-review/SKILL.md`](.claude/skills/code-review/SKILL.md) (Claude Code: `/code-review`), from `origin/main`, on two separate axes: **Standards** (this file and `CONTRIBUTING.md`) and **Spec** (the GitHub issue: anything missing, out of scope, or a forbidden case without a test). Apply the relevant fixes, run the targeted tests again.
4. **Full checks, once, at the end**: `bun run format:check && bun run lint && bun run typecheck && bun test`.
5. Summarize what was fixed and what was left aside (and why), then commit once the user asks.

**Steps 2 to 5 follow each other in the same turn, without pause.** A review report is an input for the next step, never the end of the task, even when the review tool asks for its report to be the final reply: show the report, then go on with the fixes and the next step. Stop early only for a point that needs the user's decision, and then say which one.

**Exception, trivial changes**: a change with no effect on behavior (docs, typo, comment, formatting, local rename) may skip the reviews. Never for dependencies, workflows, release or install scripts, configuration resolution, authentication, the token, or anything that reads files or sends data over the network: those always go through the security review.

## Commands

```sh
bun install
bun run errilo-cli --help
bun test
bun run lint          # Oxlint (code linting)
bun run format        # Biome (formatting only), writes fixes
bun run format:check  # Biome, fails on unformatted files
bun run typecheck     # tsc --noEmit
bun run build         # standalone binaries in dist/, every platform (-- --current: this machine)
bun scripts/smoke-binary.ts      # runs the binary of this machine
```
