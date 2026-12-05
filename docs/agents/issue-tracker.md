# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues of `geterrilo/cli`. Use the `gh` CLI for all operations. Issues are written in French.

Each issue belongs to lot 39, whose epic is [geterrilo/docs#109](https://github.com/geterrilo/docs/issues/109); the decisions are in ADR-0016 (`adr/0016-errilo-cli.md` of geterrilo/docs). Commits are pushed to `main` without pull requests.

## Conventions

- **Read an issue**: `gh issue view <number> --repo geterrilo/cli --json number,title,body,labels,comments`. An issue of another geterrilo repository is written `geterrilo/<repo>#<number>`: read it with `--repo geterrilo/<repo>`.
- **List issues**: `gh issue list --repo geterrilo/cli --state open --json number,title,labels`, with `--label` and `--state` filters.
- **Create an issue**: `gh issue create --repo geterrilo/cli --title "..." --body-file <file>`, with the sections of the existing issues: Contexte, À faire, Hors périmètre, Critères d'acceptation, Cas interdits, Dépendances. Propose the split first and create issues only once the user has approved it.
- **Blocking**: written in the issue body, under `## Dépendances`: `Bloqué par : #<n>` and `Bloque : #<n>`. An issue is unblocked when every issue it is blocked by is closed.
- **Comment on an issue**: `gh issue comment <number> --repo geterrilo/cli --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --repo geterrilo/cli --add-label "..."` / `--remove-label "..."`.
- **Close**: a commit with `Closes #<number>` closes the issue when it reaches the default branch. To close by hand, comment first, then `gh issue close <number> --repo geterrilo/cli`.

File issues only into geterrilo repositories. Never file into `mattpocock/skills` (the repo the `code-review` skill comes from).

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says "publish to the issue tracker"

Create a GitHub issue of `geterrilo/cli`, as above.

## When a skill says "fetch the relevant ticket"

Take the issue numbers from the commit messages (`Closes #<n>`) and read each issue as in **Read an issue**. The spec of a change is the whole issue: context, scope (À faire), out of scope (Hors périmètre), acceptance criteria (Critères d'acceptation) and forbidden cases (Cas interdits).
