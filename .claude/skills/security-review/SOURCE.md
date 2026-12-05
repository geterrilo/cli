# Source

`security-review` command by Anthropic, from [anthropics/claude-code-security-review](https://github.com/anthropics/claude-code-security-review/blob/0c6a49f1fa56a1d472575da86a94dbc1edb78eda/.claude/commands/security-review.md) at commit `0c6a49f`, under the MIT license (see `LICENSE`). Kept in this repository so that every agent, not only Claude Code, runs the same security review.

**Changed here** (keep these changes when updating from upstream):

1. Turned into a skill (`name`, `description`).
2. "How to run this review": the commands for agents that do not fill the `!` blocks, `git add -N .`, an optional fixed point as argument, and the steps without sub-tasks.
3. "This repository": the threat model of errilo-cli (token, Errilo URL, files of the build, forbidden cases of the issue).
4. "Then" replaces the closing "Your final reply must contain the markdown report and nothing else": the report is an input of the next step of AGENTS.md, never the end of the task.

To update it, copy `.claude/commands/security-review.md` again from that repository, apply the changes above again, and update the commit.
