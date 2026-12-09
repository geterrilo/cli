# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues of `geterrilo/cli`. Use the `gh` CLI for all operations. Issues, issue comments and pull requests are written in English (the repository is public).

The rules of the repository are in `AGENTS.md`. Commits are pushed to `main` without pull requests.

## Conventions

- **Read an issue**: `gh issue view <number> --repo geterrilo/cli --json number,title,body,labels,comments`. An issue of another geterrilo repository is written `geterrilo/<repo>#<number>`: read it with `--repo geterrilo/<repo>`.
- **List issues**: `gh issue list --repo geterrilo/cli --state open --json number,title,labels`, with `--label` and `--state` filters.
- **Create an issue**: `gh issue create --repo geterrilo/cli --title "..." --body-file <file>`, with the sections of the existing issues: Context, To do, Out of scope, Acceptance criteria, Forbidden cases (must never happen), Dependencies. Propose the split first and create issues only once the user has approved it.
- **Blocking**: written in the issue body, under `## Dependencies`: `Blocked by: #<n>` and `Blocks: #<n>`. An issue is unblocked when every issue it is blocked by is closed.
- **Comment on an issue**: `gh issue comment <number> --repo geterrilo/cli --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --repo geterrilo/cli --add-label "..."` / `--remove-label "..."`.
- **Close**: a commit with `Closes #<number>` closes the issue when it reaches the default branch. To close by hand, comment first, then `gh issue close <number> --repo geterrilo/cli`.

File issues only into geterrilo repositories. Never file into `mattpocock/skills` (the repo the `code-review` skill comes from).

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says "publish to the issue tracker"

Create a GitHub issue of `geterrilo/cli`, as above.

## When a skill says "fetch the relevant ticket"

Take the issue numbers from the commit messages (`Closes #<n>`) and read each issue as in **Read an issue**. The spec of a change is the whole issue: context, scope (To do), out of scope (Out of scope), acceptance criteria (Acceptance criteria) and forbidden cases (Forbidden cases).
