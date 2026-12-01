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

## Repository browser SDK probe — implementation-session report
- Reported live read-only probe on a small sandbox with a Windows SDK client: repositoryList returns IDs/names (118 ms); branchList returns name/latest revision/creation time (28 ms); revisionHistory returns messages/timestamps (25 ms for small history); storage tree resolution/listing returns entry names, types, sizes and hashes (0–7 ms per step). These timings are not reviewer-measured and do not establish scalability.
- fileHistory reportedly works for directories (8–37 ms per entry); defer the optional last-change column rather than make N+1 calls on initial navigation. A content hash alone cannot establish last-change identity across paths, branches or revisions.
- Author is empty and branch creator unknown on the unauthenticated test server; authenticated author attribution remains untested. Visibility is not supplied by Lore in the probe; avoid invented authors or privacy badges.
- Storage handle lifecycle is a design requirement: close in finally with the correct SDK argument; investigate safe concurrency and cleanup on failure. Probe reported a Windows file lock when closing incorrectly. Move-history continuity was inferred, not confirmed.
- Reviewer recommendation (not a new approved decision): minimal read-only API and UI first; use server-side configured targets and revision-pinned reads. Preserve sanitized probe code/results and test real repository browsing; do not start caching, distributed jobs or accounts solely to fill optional UI fields.
- Evidence: owner-shared implementation-session screenshot; raw probe script and logs not independently inspected. No new application changes reviewed.

## PR #5 — Repository browser proposal (2026-12-01)
- Reviewed all three changed files at head `9b20327`: browser design, SDK findings and probe. Design only; no application implementation. General stack and package boundaries recommended for owner approval.
- Changes requested before implementation: pin history pagination and navigation to an immutable revision; verify cursor and branch semantics live; bind bare clones to server/repository identity and serialize first-use creation; prove freshness after pushes; bound queued work and ensure timed-out native operations retain ownership of resources until cleanup. Enforce loopback-only unauthenticated development access rather than merely warning on external bind. Do not assume a raw path/name is safe as a filesystem key.
- Probe caveats: tree-close results are ignored; parallel test resolves a root node ID on one tree and reuses it for other handles; timed-out storage opens can leave a late handle untracked. Correct or qualify these before relying on them as general production guarantees.
- Recommend allowing owner-approved scratch-only pushes for freshness and pagination tests. No writes to real repositories. Default limits are provisional, not benchmarks.
- Evidence: source and PR docs inspected, no tests executed by reviewer. No PR approval or merge performed. Product-first roadmap and deferred runner milestone unchanged.
 
## PR #5 — Second review (2026-12-01)
- Reviewed revised proposal, findings and probe at `b4cb0bf`. All six prior review points addressed at design/probe level. Reported live evidence supports inclusive hash-based history pagination, remote branch heads and new hash reads from an existing bare clone. Revision numbers repeat across branches. Revised probe resolves roots per tree, checks closes and tracks late opens; no late operation was observed.
- Verdict: recommend merging proposal and starting lore-client browsing after owner approval. No further design-only round required. Stack recommended for owner approval, not independently finalized here.
- Implementation review checks: verify actual cloned repository ID against expected ID before marking complete; handle stale name-to-ID mapping and same-name recreation (including cache URLs); keep directory navigation pinned to a revision; bind continuation cursors to anchor or accurately document semantics; stop launching new SDK work after timeout and keep resources until cleanup; recover stale lock files and suspect mirrors safely; enforce loopback on API and dev server. Test these at the relevant implementation stage rather than expand scope.
- Probe limitations: late cleanup has not been exercised; scratch-push guard is opt-in plus name suffix, not authorization. Use only explicitly approved scratch targets. PR description still describes older read-only probe and should be refreshed.
- Unreachable-server mapping, merge history traversal, cross-process ordinary calls and Linux client remain unverified. Reviewer inspected the three files but did not execute tests, formally approve the PR or merge it.
 
## Next review gate
Approve a minimal browser design covering actual Lore SDK read APIs, repository/branch/path/revision identity, pagination, trusted target configuration, API/UI boundaries and acceptance tests against the real sandbox server. Keep durable queues and runner registration out of scope. Review the code and evidence before merge.
