# Source

`code-review` skill by Matt Pocock, copied from [mattpocock/skills](https://github.com/mattpocock/skills/tree/4536c43/skills/engineering/code-review) at commit `4536c43` (2026-12-05), under the MIT license (see `LICENSE`).

**Changed here**: the spec is always the GitHub issue of the change (step 2 and the Spec sub-agent prompt of `SKILL.md`). The issue is found from an argument, the `Closes #<n>` of the commits or the branch name, and is read whole: acceptance criteria, forbidden cases, out of scope, and the epic or ADR it names. Keep this change when updating from upstream.

To update it, copy `skills/engineering/code-review/` again from that repository, apply the change above again, and update the commit.

The skill reads the issue tracker from `docs/agents/issue-tracker.md` at the root of this repository.
