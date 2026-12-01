# Claude Code — LoreHub project instructions

## Project governance
The project owner makes final decisions and approves merges. Claude Code implements, tests, debugs and maintains implementation-specific documentation; the independent reviewer and owner maintain the living plan.

Before beginning an implementation task, fetch and read the current planning branch without checking it out:
```sh
git fetch origin refs/heads/planning:refs/remotes/origin/planning
git show origin/planning:planning/roadmap.md
git show origin/planning:planning/architecture.md
git show origin/planning:planning/decisions.md
git show origin/planning:planning/technical-debt.md
git show origin/planning:planning/reviews.md
```
If the plan cannot be retrieved or conflicts with the task, report that to the owner; do not invent approval or silently use a stale plan.

## Protected planning
- The permanent `planning` branch and everything under its `planning/` directory are read-only for Claude Code.
- Do not create, edit, delete, rename, commit or push planning documents; do not merge or rebase the planning branch into application branches or main.
- Do not modify these governance instructions without explicit owner approval.
- Proposed changes to scope, architecture or technical debt go in an implementation report for owner/reviewer consideration, not in the protected plan. Proposed stack choices are not approved decisions.

## Implementation
- Work on scoped feature branches from current main; do not push directly to main or merge PRs without explicit owner approval.
- Preserve package boundaries; keep the asset differ independent of Lore and UI. Follow approved architecture and scope.
- Maintain relevant implementation docs and tests; do not weaken tests to hide defects. Distinguish implementation, local verification, deployment and unverified assumptions.
- Report commit/branch, changed behavior, test commands/results/skips, limitations, risks and decisions made without guidance.
- Never commit private game assets, credentials, machine-specific paths or private infrastructure/security details.
- The owner retains final authority; ask before deviating from approved requirements.

These instructions establish workflow, not a security boundary. Actual access controls are managed by the owner.
