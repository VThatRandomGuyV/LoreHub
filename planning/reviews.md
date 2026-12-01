# LoreHub — Review log
Maintained by the independent reviewer with owner approval. Date: 2026-11-30. Code baseline: main `7288b7b`.

## PR #1 — Blueprint/Blackboard differ
- Source review: initial spike separated binary parsing, snapshots and comparison. Extended vendored MIT parser with property and graph pin decoding. Identified false rename risk, loss of pin identity, incomplete decode misleading results, missing structured events and sample fixture gaps.
- Implementation reports: fixed rename side effects and Blackboard fallback; added typed events, duplicate validation, partial/unsupported/error handling, preserved references, tested editor operations. 52 tests reported.
- Outcome: merged experimental foundation. Reviewer did not execute tests or inspect private binary fixtures; later revisions were reported rather than exhaustively independently audited.

## PR #2 — Lore integration
- Source review: inspected core report builder, SDK wrapper, revision retrieval, classification, CLI and handler adapter. Boundaries, lazy reads, sequential processing and schema versioning appropriate for spike.
- Findings: unbounded memory and no operation timeout (high); unsupported coverage/status distinction, compare-only handlers (medium); seeding writes in shared session (low). Authentication, native Linux support and caching remain open.
- Implementation reports: 73 tests pass with live server, 69 pass/4 skipped without server. Reviewer did not run them. Bare clone avoids unrelated asset downloads per implementation documentation.
- Conflict resolved by preserving integration tree while joining squash-merged history (merge commit `2cf8ba8`); no source edits. Owner merged PR #2 into main.

## PR #3 — Remote verification
- Main commit `bf56cf1` records live tests against a persistent Lore 0.14.0+2389 server and Lore-staged moves, including move with edit.
- Evidence: merged documentation and implementation/owner report. Not independently executed by reviewer. Login-required server and Linux SDK client still need verification.
- Outcome: proceed to application design; do not expand Unreal parser scope for now.

## PR #4 — Planning governance
- Owner merged CLAUDE.md workflow instructions into main (7288b7b). Planning remains independent.

## 2026-11-30 — Priority review
- Implementation session reported a local, uncommitted design/report-pipeline.md proposal for durable jobs, leases, retries, token auth and resource limits. Reviewer assessed the supplied summary only, not the full design.
- Owner agreed to defer the distributed report pipeline and prioritize a minimal read-only Lore-backed browser and commit detail. Preserve the proposal for later; do not implement or merge it as the current architecture.
- No change to the long-term optional remote-runner direction or existing technical debt. Stack choices remain unapproved.

## Next review gate
Approve a minimal browser design covering actual Lore SDK read APIs, repository/branch/path/revision identity, pagination, trusted target configuration, API/UI boundaries and acceptance tests against the real sandbox server. Keep durable queues and runner registration out of scope. Review the code and evidence before merge.
