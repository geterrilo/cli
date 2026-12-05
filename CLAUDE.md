# errilo-cli

Errilo's CLI: a drop-in replacement for Sentry CLI (latest major, v4 today) plus commands Sentry does not have. Decisions: ADR-0016 in geterrilo/docs (`adr/0016-errilo-cli.md`). Roadmap: geterrilo/docs#109 (lot 39). Public repository, MIT.

## Hard rules

- **Never read, copy or translate Sentry CLI source code** (FSL). Work only from its public documentation and from the HTTP calls observed against a disposable Errilo. Never paste Sentry CLI source in issues, commits or code comments.
- **Only the latest Sentry CLI syntax** (v4: singular `sourcemap`, `release`). An older syntax gets a `UsageError` naming the v4 command; never an alias of an older syntax. Only the aliases the latest version itself accepts are kept (v4: `sourcemaps` for `sourcemap`), through `Command.aliases`.
- **No telemetry**: requests only go to the configured Errilo URL. The default URL is Errilo's, never `sentry.io`.
- **Tokens never appear** in output, error messages or debug logs.
- **Conventional Commits in English** (enforced by commitlint in CI). SemVer from `0.1.0`; version and changelog are generated from commits.
- **Oxlint lints, Biome formats.** Biome's linter stays disabled (`biome.json`); lint rules go in `.oxlintrc.json`.
- **Workflows only get `contents: read`** unless a ticket says otherwise. No secrets in the repository.

## Layout

- `src/main.ts`: entry point, sets the process exit code.
- `src/cli.ts`: `run(argv, io, options)` parses global options (`--help`, `--version`, `--log-level`, `-v`, `--org`, `--project`) and dispatches to a command. Never throws. `options` injects `env`, `cwd` and `homeDir` for tests.
- `src/config.ts`: resolves URL, token, org and project like Sentry CLI v4 (flags, `ERRILO_*`, `SENTRY_*`, `.sentryclirc` walked up then `~`, default URL). Commands read it through `context.config()`, lazily. Every value keeps its source, shown by `info`.
- `src/commands/`: one file per command, registered in `src/commands/index.ts`. A command implements `Command` (`src/commands/types.ts`) and returns its exit code, or throws `CliError` / `UsageError` (`src/errors.ts`).
- `src/args.ts`: `parseCommandArgs()` (strict `node:util` `parseArgs`, errors as `UsageError`) and `splitList()` for repeatable comma-separated options.
- `src/sourcemap/`: `files.ts` scans a directory for JS + source map pairs (never follows links, never leaves the directory), `inject.ts` is a pure text-to-text injection, `debug-id.ts` holds the deterministic ID, the `//# debugId=` comment and errilo-cli's own registration snippet. Commands with subcommands set `handlesHelp` and show their own `--help`.
- `src/http.ts`: `ErriloClient`, the only way to call Errilo: refuses any URL outside the configured origin, redacts the token from errors. `src/sourcemap/bundle.ts` builds the artifact bundle (deterministic zip), `src/sourcemap/upload.ts` runs the chunk upload protocol (options, assemble, chunks, assemble, optional wait).
- `test/mock-errilo.ts`: a local Errilo for tests (chunk upload protocol, recorded requests, unzipped bundles).
- `test/fixtures/`: real Vite and webpack bundles, never edited (excluded from Biome and Oxlint). See its README.
- `src/exit-codes.ts`: 0 success, 1 error, 2 usage. Keep the README table in sync.
- `src/logger.ts`: logs go to stderr; stdout is for command output only.
- `test/`: `bun test`. `runCli()` in `test/helpers.ts` runs the CLI in process and captures stdout, stderr and the exit code.

## Tickets and tests

- **`docs/differences-from-sentry-cli.md` is updated in the same commit** as any change to a command or the configuration: every difference from Sentry CLI v4, with its impact (None, Check, Change). Developers and agents read it before switching.

- One ticket = one command or one building block, with its tests, in one commit pushed to `main` (no pull request), with `Closes #<n>`.
- Test through `runCli()` (exit code and both streams), not internal functions only.
- Commands that call Errilo are tested against a mocked HTTP server; end-to-end checks against a disposable Errilo live in the compatibility suite of geterrilo/errilo.

## Agent skills

### Issue tracker

GitHub issues of `geterrilo/cli`, read with `gh`. See `docs/agents/issue-tracker.md`.

### Code review

`/code-review` is Matt Pocock's skill, kept in `.claude/skills/code-review/` (source and license in `SOURCE.md`). It reviews a diff on two axes: Standards (this file, `CONTRIBUTING.md`, ADR-0016) and Spec (the issue of `Closes #<n>`).

## Reviews before every commit

Same workflow as geterrilo/errilo (steps 4 and 5 of its `CLAUDE.md`), adapted to this repository: no pull request, the base is `origin/main`.

1. **Targeted checks first**: the tests of what changed, `bun run lint`, `bun run typecheck`.
2. **Security review**: `git add -N .` (new files show in the diff, nothing is staged), then `/security-review` on the working tree against `origin/main`. Fix what it finds and run it again until nothing is left. A point that is debatable or needs a decision is not settled alone: ask.
3. **Code review**: once the security review is clean, `/code-review` from `origin/main`. Apply the relevant fixes, run the targeted tests again.
4. **Full checks, once, at the end**: `bun run format:check && bun run lint && bun run typecheck && bun test`.
5. Summarize what was fixed and what was left aside (and why), then commit and push to `main` once asked.

Steps 2 to 5 follow each other without pause: a review report is an input for the next step, not the end of the task.

**Exception, trivial changes**: a change with no effect on behavior (docs, typo, comment, formatting, local rename) may skip the reviews. Never for dependencies, workflows, Dockerfile, release or install scripts, configuration resolution, authentication, the token, or anything that sends data over the network: those always go through the security review.

**Sub-agents** (launched directly or by a review skill): pick the model explicitly, latest Sonnet or Haiku only (`model: sonnet` / `haiku`), never the main session's. Haiku for mechanical tasks (searching, listing, checking an explicit rule), Sonnet for reasoning (reviews, security, bug hunting, comparing code with a ticket). When in doubt, Sonnet.

## Commands

```sh
bun install
bun run errilo-cli --help
bun test
bun run lint          # Oxlint (code linting)
bun run format        # Biome (formatting only), writes fixes
bun run format:check  # Biome, fails on unformatted files
bun run typecheck   # tsc --noEmit
```
