# Contributing

Thanks for helping. Issues and pull requests are welcome, in English or in French.

**Using an AI coding agent?** It must follow [AGENTS.md](AGENTS.md): hard rules, tests, and the security and code reviews to run before every commit. Most agents read it on their own.

## Ground rules

- **No code from Sentry CLI.** Sentry CLI is licensed under the FSL, which forbids its use in a competing product. Do not copy, translate or even read its source code to write `errilo-cli`. Work from its public documentation and from the HTTP calls it makes. Command, option and environment variable names are part of its public interface and are reused as is.
- **One syntax: the latest Sentry CLI's** (v4 today). No aliases for older syntaxes: an old command gets an error that names the current one.
- **No telemetry.** `errilo-cli` only talks to the Errilo URL it is configured with.

## Workflow

1. Fork, then create a branch from `main`.
2. `bun install`, make your change with its tests.
3. `bun run lint` (Oxlint), `bun run format:check` (Biome), `bun run typecheck` and `bun test` must pass. `bun run format` fixes formatting.
4. Open a pull request. CI runs the same checks.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), in English. CI rejects any other format.

```
feat(sourcemap): add sourcemap upload
fix(release): keep the version when --finalize is passed
docs: document exit codes
chore(deps): bump typescript to 7.0.3
```

Use `feat!:` or a `BREAKING CHANGE:` footer for a change that breaks the command line interface.

## Releases

release-please opens and keeps up to date a release pull request from the commit messages. The maintainer merges it to publish: binaries on the GitHub Release, npm packages with provenance. Do not edit the version or `CHANGELOG.md` by hand.

A new platform package (one more `@errilo/cli-<platform>`, like the musl ones for Alpine) must exist on npm before the release that ships it: the maintainer publishes `0.0.0-stage` of it and declares its trusted publisher by hand, as for the existing packages. Otherwise the npm job of the release fails.

## Versions

[SemVer](https://semver.org/), starting at `0.1.0`. While in 0.x, a breaking change bumps the minor version. Version numbers and the changelog are generated from commit messages.
