# Claude Code — LoreHub project instructions

## Project governance
The project owner makes final decisions and approves merges. Claude Code implements, tests, debugs and maintains implementation-specific documentation; the independent reviewer and owner maintain the living plan.

## Session continuity
Every PR starts in a fresh implementation session. Do not assume that earlier conversations, local branch state, or previous approvals are available or current. Use this file for persistent workflow rules and the latest remote planning documents for project state.

Before beginning an implementation task, fetch current main and read the current planning branch without checking it out:
```sh
git fetch origin refs/heads/main:refs/remotes/origin/main refs/heads/planning:refs/remotes/origin/planning
git show origin/planning:planning/roadmap.md
git show origin/planning:planning/architecture.md
git show origin/planning:planning/decisions.md
git show origin/planning:planning/technical-debt.md
git show origin/planning:planning/reviews.md
```
Check relevant open PRs, their latest heads and outstanding review findings. For a revision of an existing PR, continue on its feature branch rather than starting duplicate work. If the plan cannot be retrieved or conflicts with the task, report that to the owner; do not invent approval or silently use a stale plan.

## Protected planning
- The permanent `planning` branch and everything under its `planning/` directory are read-only for Claude Code.
- Do not create, edit, delete, rename, commit or push planning documents; do not merge or rebase the planning branch into application branches or main.
- Do not modify these governance instructions without explicit owner approval.
- Proposed changes to scope, architecture or technical debt go in an implementation report for owner/reviewer consideration, not in the protected plan. Proposed stack choices are not approved decisions.

## Independent review responses
- After addressing a review, provide one consolidated response per revised PR head: finding IDs, fixes, commit SHA, test commands/results/skips, remaining limitations, and decisions requiring owner approval. Use the PR description or a single PR comment; avoid duplicate reports and unsolicited back-and-forth.
- Raise technical disagreements when supported by concrete evidence. Report unresolved findings explicitly; do not declare your own implementation independently approved or turn the review into an agent debate.
- The independent reviewer updates planning after substantive reviews and reconciles observed merges. Read the latest remote plan each session; report any discrepancy to the owner rather than editing planning yourself.
- Reviewer recommendations are not owner approval. Wait for the owner's next assignment or merge decision; do not begin another milestone without authorization.

## Implementation
- Work on scoped feature branches from current main; do not push directly to main or merge PRs without explicit owner approval.
- Preserve package boundaries; keep the asset differ independent of Lore and UI. Follow approved architecture and scope.
- Maintain relevant implementation docs and tests; do not weaken tests to hide defects. Distinguish implementation, local verification, deployment and unverified assumptions.
- Report commit/branch, changed behavior, test commands/results/skips, limitations, risks and decisions made without guidance.
- Never commit private game assets, credentials, machine-specific paths or private infrastructure/security details.
- The owner retains final authority; ask before deviating from approved requirements.

These instructions establish workflow, not a security boundary. Actual access controls are managed by the owner.
