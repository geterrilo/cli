# errilo-cli

The rules of this repository are in `AGENTS.md`, shared by every agent. Follow them:

@AGENTS.md

## Claude Code

### Skills

- **Issue tracker**: GitHub issues of `geterrilo/cli`, read with `gh`. See `docs/agents/issue-tracker.md`.
- **Security review** (step 2 of the reviews): `git add -N .` (new files show in the diff, nothing is staged), then `/security-review`. Use the repository's skill, `.claude/skills/security-review/` (Anthropic's MIT version, adapted: source in `SOURCE.md`), not the one built into Claude Code: if `/security-review` loads the built-in prompt, follow the repository's `SKILL.md` instead.
- **Code review** (step 3): `/code-review` from `origin/main`. It is Matt Pocock's skill, kept in `.claude/skills/code-review/` (source, license and local change in `SOURCE.md`); its Spec axis is the GitHub issue of `Closes #<n>`.

### The review flow never stops after a report

The `/security-review` built into Claude Code ends with "Your final reply must contain the markdown report and nothing else" (the repository's version no longer has it). In this repository, that instruction never ends the task: show the report, then in the same turn fix what it found, run `/security-review` again if something was fixed, then `/code-review`, the fixes, the full checks and the summary (`AGENTS.md`, Reviews before every commit). The same holds for the `/code-review` report. Stop only for a point that needs the user's decision, and say which one.

### Sub-agents

Launched directly or by a review skill: pick the model explicitly, latest Sonnet or Haiku only (`model: sonnet` / `haiku`), never the main session's. Haiku for mechanical tasks (searching, listing, checking an explicit rule), Sonnet for reasoning (reviews, security, bug hunting, comparing code with a ticket). When in doubt, Sonnet.
