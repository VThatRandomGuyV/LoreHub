# LoreHub — Review log
Maintained by the independent reviewer with owner approval. Date: 2026-12-01. Merged baseline: main `324420e` (PR #9). Open PR #11 second-reviewed at `c5b13e6`, merge recommended. Historical entries describe state at review time.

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
 
## PR #6 — Read-only LoreBrowser (2026-12-01)
- Initial review requested changes: unsafe stale-lock recovery, premature lock release, deadline and clone-creation ownership. Revised head `0af6739` addressed these: fail-closed manual lock recovery, shutdown drains running/queued work, deadline recheck, guarded clone use with completion ownership, validation before locking, repository identity on branches. Second review recommended merge. Merged as `f4c06de`.
- Implementation reports 124 offline passes/4 skipped; 143 live passes in 7 of 8 runs; one fresh-clone setup failure unconfirmed then. Owner-approved scratch freshness push passed. Native cancellation, Linux, authenticated Lore, large-tree cost, clone eviction and merge-history traversal remain open. Reported tests not reviewer-executed.

## PR #7 — Browser API (2026-12-01)
- Review of `c59af53`: changes requested. F001: unsafe immutable HTTP caching keyed by server/name rather than immutable identity; prefer no-store. F002: Fastify construction failure after lock acquisition could leave data directory locked. Non-blocking F003–F008 addressed in the subsequent follow-up (branch identity, cursor semantics, config null validation, RFC 8187 download filename encoding, stalled-test cleanup and related contract concerns; consult original review for exact mapping).
- Implementation reported 144 offline passes/4 skipped, 165 live passes; reviewer did not run tests. Merged as `a34d802` before blockers were addressed; corrected on main by #8. Owner approved browser stack, database deferred.

## PR #8 — API review corrections (2026-12-01)
- Review of `2a30de9`: recommend merge, F001/F002 resolved. All responses no-store; startup cleanup scope owns lock; branch list includes repository id; cursor limitation documented; explicit null refused; RFC 8187 encoding and stalled cleanup improved. Merged as `f554572`.
- Non-blockers F009 (design contract sync), F010 (unconditional test cleanup); request T002 call duration instrumentation, no timeout increase. Implementation reported 146 offline passes/4 skipped, 167 live passes in 3 of 4 runs; remaining run had 11 cancelled tests from fresh-clone branch resolve timeout. Not reviewer-executed.

## PR #9 — Repository browser UI and #8 follow-ups (2026-12-01)
- Open, reviewed at `2187fae`, based on current main `f554572`. Architecture/scope accepted; verdict **changes requested**, not a formal GitHub review submission. No merge performed.
- F011 (high, blocker): infinite cache on mutable branch metadata means deliberately entering latest branch view can reuse stale heads. Resolve fresh on deliberate branch entry; pin subsequent navigation, no polling.
- F012 (high, blocker): auxiliary branch query mismatch ignored in pinned files view; cached data can remain visible and recovery must fence stale in-flight identity updates. Surface repository-wide mismatch and clear affected caches safely.
- F013 (medium, fix before merge): download object URL can temporarily be for previous cached file after bytes/filename change. Bind URL to current bytes or remount; regression test. Potential lifecycle issue, not runtime-reproduced.
- F014 (medium, non-blocking): validate blob MIME and establish identity only after applicable response validation. F015 (low, non-blocking): add pinned tree route to design table.
- F009/F010 addressed in open PR source, not yet merged. T002 instrumentation implemented in open PR; one reported Windows session first list 9,596 ms vs 9–15 ms later; clone 10,723 ms vs 82 ms later. Hypothesis of first-call overhead, cause unconfirmed. Keep 30 s timeout; repeat measurements and compare platforms. T002 remains open.
- Seven implementation decisions recommended for owner approval (D017); component tests recommended (D018). Reported 177 offline passes/4 skipped, 198 live passes, clean typecheck/build and headless Chrome sandbox smoke checks. Scratch push skipped; interactive branch select, download clicks and live identity mismatch not exercised; Linux/auth/scale unverified. Source review only; no independent test run, full lockfile audit or runtime reproduction.

## PR #9 — Second review (2026-12-01)
- Head `96316dd`, base `f554572`; only open PR, mergeable. Reviewed changed query/identity/API code, route guard, home/files/blob wiring, download helper, recovery actions, tests and docs. Verdict: **recommend merge** for private browser milestone, subject to owner approval; no further blocking round. No formal GitHub review submission or merge.
- F011 resolved: per-visit query keys, unused mutable metadata dropped, pinned data cached separately. F012 resolved: latched repository conflict and route/list guards, server epochs, cancellation and cache removal. F013 resolved: byte/name-bound download links and keyed component. F014 addressed: validate shape/request/MIME before identity; minor epoch edge case below. F015 resolved: design includes pinned route and caching. F009/F010 still addressed in this open PR.
- F016 (low, non-blocking): API repositories() checks epoch only inside iteration; an empty list bypasses supersession check. Query cancellation/removal mitigates current use. Check epoch for entire response and test delayed empty list.
- F017 (medium, non-blocking): focus/reconnect regression test never mounts QueryClient subscriptions; mount/unmount in test so focus/online events actually exercise configured policy. Download lifecycle test models effects rather than rendering React; committed component/browser checks still needed. Preserve repeatable browser test script or equivalent, not only a comment with counts. Add coverage of both recovery actions, branch selector and rapid history navigation. D018/D021 pending owner approval.
- Evidence reported by implementer: 187 offline passes/4 skipped; 208 live passes; typecheck/build clean; 20 headless Chrome checks against mutable fake API, previous build failed 9; real sandbox smoke list/branch/pinned folder/move revision. Mutation checks reported. No independent execution, no head CI runs, no browser script in repo. Scratch push skipped; Linux/auth/large repo and identity across reloads remain unverified. Fake API evidence is not live Lore replacement or push evidence.
- D017 and D020 recommended; D018 and D021 recommended; owner must approve decisions. Accept one consolidated implementation response per revision; avoid repeated agent debate, but retain evidence, limitations and reasoned disagreements. This is reviewer advice, not a new owner-approved governance rule. Planning is current; Claude did not edit it.

## PR #10 — Persistent session continuity (2026-12-01)
- Owner requested immediate CLAUDE.md update for fresh Claude sessions per PR. Reviewer authored documentation-only PR at `76a77c4`, verified single-file diff and mergeability. Owner merged as `08bab8b`; remote main verified. No application changes or runtime tests required. D022 records accepted workflow; PR #9 is still open at `96316dd`, and D017/D018/D020/D021 still await owner confirmation.


## PR #11 — Browser follow-ups and semantic report design (2026-12-01)
- Remote verified PR #9 merged as `324420e`; PR #11 only open PR, mergeable, two commits (`371f507` browser follow-ups and `5e9ec7f` design). Reviewed production diff, regression tests, design and relevant core/lore-client/differ contracts. Browser source review passes; F016 response-level epoch check, F017 mounted control query, committed real-component tests (D018/D021 approval reported by implementer). Start-over redundant requests documented; fixed sleep in tests can be improved; no blocker. T016 substantially mitigated in open PR only.
- Verdict: changes requested for design before implementation; browser changes independently acceptable. Owner may split/merge browser-only commit or revise proposal in same PR. No formal GitHub review or merge.
- F018 (high, design gate): --replace conflicts with immutable frontend caching; define manual refresh/replacement and reliable file generation identity.
- F019 (high, design gate): handler wrapper runs after core hydrates both versions; enforce count before hydration with accurate error outcome; parent must own temp directory and wait for worker exit; post-fileWrite size cap is only a memory-read guard, not disk/network/native-memory cap. State residual limits explicitly.
- F020 (high, design gate): cached name-to-id map can serve old report after recreation inside TTL; fresh resolution or explicitly qualified identity contract plus reconciliation with authoritative revision detail; test inside TTL.
- F021 (high, design gate): lstat/read race, intermediate symlink policy, no actual aggregate response byte or cross-key concurrency bound; bounded descriptor read, trusted store ownership, response/cache/concurrency budgets; never truncate identity fields.
- F022 (medium): validate coherent file/handler statuses, duplicate paths, contentChanged, required move/copy source, original eventCount vs projected count; retain graph ID for grouping.
- F023 (medium): distinguish byte-identical, line-ending normalization, EOF newline and BOM differences; test and bound text diff time/trace memory.
- F024 (medium): free-form diagnostics may leak URLs/paths even after two directory substitutions; controlled safe diagnostic text, distinguish repo content and diagnostics.
- F025 (medium): generator lock key uses clone-resolved repository ID; specify lock acquisition before heavy work, identity recheck and cleanup. Define version vs configurable limit profiles and replacement policy so differing outcomes under same key are explicit.
- SD-1/2/4/6 recommended, SD-3/5/7/8/10 revise or clarify, SD-9 deferred. No DB/runner/parser expansion. Three PR implementation order recommended after design approval.
- Evidence reported by implementer: 192 node tests (188 pass, 4 skipped), 10/10 component tests, 209/209 live read-only tests, typecheck/build clean, headless Chrome sandbox smoke, mutation checks. No CI runs returned for head. No independent execution, full lockfile audit, Linux/authenticated Lore, scratch push or production verification. Source review only. No deployment implied.


## PR #11 — Second review (2026-12-01)
- Verified head `c5b13e6`, base/main `324420e`, only open PR and mergeable; compare against `5e9ec7f` shows one commit, only docs/design/semantic-diff-integration.md changed. Read the complete revised design and consolidated PR comment #7334622861. Browser source-review pass unchanged.
- Verdict: **recommend merge**, no further design-only round required; owner must approve SD-1–SD-8 and SD-10–SD-12 before implementation; SD-9 deferred. F018–F025 addressed at design level, not implemented or runtime-verified. No formal GitHub approval/merge performed.
- F018: replaceable generation IDs and per-visit/manual refresh; F019: pre-hydration file and size checks, parent-owned workdir, termination and residual native/disk risks; F020: fresh repository listing and explicit reconciliation; F021: bounded descriptor reads, trusted store, projection and cross-key concurrency; F022: coherent file validation, event counts and graph IDs; F023: BOM/EOL/final newline and bounded Myers; F024: coded safe diagnostics; F025: expected repository id before lock, clone verification, recorded limit profile. SD-11 additive core and SD-12 expected ID are reasonable.
- Implementation review checkpoints (non-blocking at design stage): (generator) preserve fail-closed behavior if worker cannot exit; do not call process termination a hard guarantee or depend on IPC callback during a blocked native call; check missing/error size metadata, bounded worker output/envelope, temp ownership, lock identity and shared processing codes; distinguish optional v1 codes vs required stored codes and safe diagnostics. (API) validate actual runtime shapes incl. boolean contentChanged, handler result status/identical, report metadata and before/after coherence; reconcile malformed output downgrade vs whole-report validation and diffed null/no code; verify atomic replacement identity, bounded directory version listing and read/parse queue/cache; shared storage contract not duplicated. (Web) restore explicit pre-normalization byte/line input caps and check time in inner loops/preparation/backtracking rather than every 32 edit depths only; preserve unmatched final-newline/BOM/line-ending cases; actual measurements and component tests. No further design round required; address in the respective implementation PRs.
- Native/external memory, temp disk usage, orphan handling, Linux and authenticated Lore remain open. Private trusted sandbox only, no production/public access; OS quotas later. Optional destructive scratch recreation test requires owner approval. Reported by implementer: 188 node pass/4 skips, 10 component passes, typecheck clean; no new live/smoke runs, prior 209 live passes unchanged code. Windows filesystem checks reported; no independent execution. All new behavior remains a proposal.

## Next review gate
Owner may merge PR #11 at reviewed head and approve SD decisions; then generator-only PR (criteria 1–13), followed by API and UI in separate reviewed PRs. Reconcile planning after merge. No DB, queue, HTTP generation or remote runner. No real project data or external exposure until operational gates.
