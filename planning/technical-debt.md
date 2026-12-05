# LoreHub — Technical debt
Last reviewed: 2026-12-03 · Merged baseline: `2771a3b` (PR #14). No open PRs at inspection.

| ID | Priority | Item | Exit criterion |
|---|---|---|---|
| T001 | High (partially mitigated) | Whole-file retrieval and multiple in-memory copies; browser blob size capped, CLI/report and browser cache budgets remain | Configurable size limits, bounded disk/memory, graceful oversized status and tests. |
| T002 | High (partially mitigated) | Browser deadlines/queue limits and draining shutdown merged; native calls still cannot be cancelled. Intermittent fresh-clone timeout; diagnostic observer merged in PR #9 | Bounded operations; terminate stuck native work and reclaim jobs; tests. |
| T003 | High | Auth-required Lore servers not verified | Dedicated least-privilege identity; authenticated read, denied operations and TLS verification tested. |
| T004 | High | Linux SDK/native dependency compatibility not independently demonstrated on target runner | Install and run CLI/live tests on Linux; record version and platform. |
| T005 | High | Operational readiness before real projects/exposure | Verified restore, access hardening and resource/thermal limits; private checklist outside repository. |
| T006 | Medium | No public real-asset regression fixtures | Redistributable throwaway Unreal fixtures and reproducible CI; no private game assets. |
| T007 | Medium | Unsupported files may coexist with overall report status ok | UI distinguishes job success, per-file semantic coverage, partial and unsupported. |
| T008 | Medium | Handler contract only compares two versions; additions/removals skipped | Extend for metadata, preview and lint when needed; preserve existing diff behavior. |
| T009 | Medium (partially mitigated) | Browser uses identity-keyed persistent bare clones; stale lock recovery manual, old clones not evicted; CLI still per run | Cache safely by server/repo/revision as runner needs; bound eviction and concurrency. |
| T010 | Medium | Parser coverage limited to supported editor-saved formats; malformed data risk | Fuzz/bound parser, validate offsets/counts and fail closed on unsupported cases; retain explicit warnings. |
| T011 | Low | Read and write/test seeding methods share LoreSession | Move seeding into test helper; enforce real credential privileges separately. |
| T012 | Low | Partial wording can misdescribe duplicate IDs | Use a generic qualified message and preserve specific warnings; update tests to match correctness. |
| T013 | Deferred | Blackboard key reordering not reported; broader formats unsupported | Revisit after end-to-end application milestone, with real fixtures. |
| T014 | Medium | First-parent-only merge report, first-revision content ID limitations | Expose baseline clearly; revisit alternative baselines only with use case. |

| T015 | Medium (proposed) | Frontend cache lifetime and aggregate memory budget | Distinguish mutable and immutable data; bound retained bytes and measure large workloads. |
| T016 | Medium (partially mitigated in merged PR #11) | Automated UI/browser regression coverage | Owner-approved test stack, lifecycle/navigation/identity/download regression tests and reproducible smoke checks. |
| T017 | Medium (proposed) | Repository identity across reloads and shared name-based URLs | Explicit durable identity and server binding before authorization/public access; do not confuse with current PR #9 mismatch blocker. |

## PR #9 and #11 follow-ups
F011–F015 addressed in merged PR #9. F016/F017 resolved at source level in merged PR #11; real route/component suite committed but merged but not independently executed. T016 remains open for broader real browser/live and CI evidence. F018–F025 addressed at design level in revised PR #11; not implemented or tested. See reviews.md.

## T002 evidence
PR #6 reported an intermittent fresh-clone setup failure; PR #8 captured branch resolve timeout after 30.2 s (11 tests cancelled). PR #9 reports first list 9,596 ms, later 9–15 ms; first clone 10,723 ms, later 82 ms in one Windows process. Cause unproven; no timeout increase. Repeat across fresh processes and Linux, capture slow calls and distinguish timeout response from native cancellation. No reviewer measurements.

## Resolved / verified by implementation session
- Variable rename noise, false Blackboard rename heuristic, duplicate identities, incomplete list handling, preservation of full references: addressed in PR #1; exact coverage remains limited by available fixtures.
- Explicit Lore-staged move (plain move and move with edit): reported tested against a persistent server in PR #3. No longer an untested move path; no reviewer execution.
- Do not conflate a live test from a Windows client to a Linux server with running the SDK/runner on Linux.

## Proposed report milestone debt boundaries
Native memory and disk quotas, hard termination and cleanup evidence (T001/T002), temporary-clone cost (T009), per-file coverage (T007), first-parent reconciliation (T014), cache budgets and durable identity (T015/T017) remain open. F018–F025 addressed in design; implementation checkpoints remain in reviews.md. Native/external memory and disk not hard-bounded. Do not mark technical debt resolved until implementation is reviewed and merged with evidence.

## PR #12 generator follow-ups
F026–F029 resolved at source level in merged PR #12 (see reviews.md). T001/T002 partly mitigated by pre-hydration limits and worker isolation; native memory/disk growth and orphan ownership remain open. Surviving worker can retain stderr; automate only with bounded process/pipe ownership. Windows directory-sync durability not verified; pre-rename temp cleanup failure not reported. T004 WSL2 root live SDK evidence and normal-user generator/store 54/54 (criterion 7 included) reported, not target Linux host. T003/T005 unchanged. No independent full suite or deployment verification. T016 mitigated in merged PR #11; broader live browser and CI still open.

## PR #13 report API follow-ups
PR #12 merged at `784e424`; F026–F029 resolved at source level. F030/F031 were first-review findings; resolved in PR #13, now merged. T001 partly mitigated in open PR #13 by stored/response limits, one read/parse and byte-accounted cache; synchronous filesystem/JSON work still pauses main thread (implementer reports 214 ms pause and 72 MiB growth near limit). Monitor latency and aggregate response/connection memory before broad exposure; cache accounting is not a hard process cap. T007 projection coverage implemented in open PR; UI remains deferred. T004 WSL2 normal-user report API/store/generator 115/115 reported; target Linux and authenticated Lore still unverified. R4 trusted writer model and Windows ACL limitations remain; no public access, real data or independently executed full suite. Mutation/stress scripts not committed. T003/T005/T015/T017 remain open.

## PR #13 second-review follow-ups
F030/F031 resolved at source level in revised open PR `c711aa7`; not merged. WSL2 normal-user report/store/generator 120/120 reported, not independent or target deployment verification. Existing Windows temporary-clone cleanup flake (T009/T002): first-revision live test reported EBUSY during deletion; default branch of openRevision close has no retry, caller-owned branch retries five times; cause unproven, 15 isolated repeats and two later full runs passed. Track for separate bounded cleanup/recovery test; no PR #13 code change to revision.ts. Main-thread pause, response/connection memory, trusted store, target Linux/auth/restore and CI evidence remain open. No scope expansion or public use.

## PR #14 web follow-ups
PR #13 merged as `8a77088`; F030/F031 resolved. Open PR #14 adds per-entry refresh, bounded text diffs and coverage/outcome UI (T001/T007/T014/T016 partly mitigated in open code, not marked resolved). F032 is a merge blocker for truthful reload feedback; baseline rejection itself works at source level. Cooperative timing: output hunk-coalescing loop does not charge the clock per iteration and there is no final deadline check; production edit cap bounds that loop. Do not claim every loop is checked or a hard 150 ms deadline. Browser response validation checks total coverage and some status/count relationships, not all per-bucket counts against entries; actual API computes buckets, so treat as optional defense-in-depth rather than a demonstrated server defect. T001/T015 aggregate blobs/open diffs/rendered rows and retained query memory remain unbounded at page level; per-diff caps do not bound whole tab. Implementer reports synthetic 2,000-file page pauses 80/245/178 ms, near-limit text diff median 33 ms / click-to-show 298 ms. Windows Chrome sandbox checks reported 23 real + 4 synthetic; not independently executed. Target Linux, normal-user step 3, authenticated Lore, public fixture graphs/moves, CI, backups and hard limits remain open. Criterion 28 unauthorized; no new deployment or exposure.

## PR #14 second-review follow-ups
F032 resolved in revised open PR `c0b4f47`, not merged. Hunk coalescing now counts work and completed diff output checks deadline; early terminal results still return directly, not a hard deadline. Whole-page memory and rendering limits explicitly documented; T001/T015 and operational gates remain open. Coverage-bucket cross-check stays optional defense-in-depth. WSL2 root offline 337/37 skipped and web 75/75 reported; target Linux/live normal-user step 3/authenticated Lore, independent CI/suite verification and real graph/move browser evidence remain open. Criterion 28 not authorized/run. Do not treat recommendation as deployment readiness.

## PR #14 merged follow-ups
PR #14 merged as `2771a3b`; F032 and output timing corrections now in merged source. T007 UI wording and T014 baseline disclosure mitigated, not general processing coverage or alternate baseline support. T001/T015 whole-page and process budgets, T002 native cancellation/ownership, T009 clone cost/cleanup, T003/T004/T005/T006/T016/T017 remain relevant. Proposed measurement/design PR should prioritize observed generation/clone/lookup costs, resource growth and missing Linux evidence; distinguish simulated and real workloads, do not claim hard resource limits or deployment readiness.

## PR #15 measurement/design findings (open; 2026-12-04)
- F033 high: lifecycle cancellation vs result, expiry before reclaim/sweep, 3 attempts vs 3 delays, store-lock deferral counters and result idempotency after terminal commit are underspecified.
- F034 high: recovery cannot identify a partially written lock; exclusive API startup/recovery, fail-closed unknown ownership, temp/rename/DB crash windows, external/manual reports and no-replace check under lock require explicit rules.
- F035 high: per-upload 16 MiB cap is not an aggregate budget; shared API event loop still validates/parses, needs auth/admission before expensive body processing, bounded uploads/queue bytes/publication and mixed load tests.
- F036 medium-high: process boundary is not OS permission isolation; supervised child inheritance, admin transport, Compose cross-container bind/TLS, scopes vs actual Lore credentials need resolution.
- F037 medium: measurement pipeline finally removes stores even when generator kept a surviving worker's lock/work; concurrency error path must stop/await generators before deleting stores.
- F038 medium: status polling omits nonterminal publishing; define failed/cancelled replacement with old report still usable.
- Existing main defects reported by implementer: Windows in-worker clone deletion race (9/12 trivial synthetic generations failed; after-exit deletion 12/12 Windows probe successes), SDK-loaded process with null stderr exits 127. Source mechanism checked; not independently reproduced. Stage 1 proposal; earlier EBUSY cause plausible not proven. Keep T002 open; no 10 s first call in 21 fresh processes. Synthetic random bytes test I/O not real asset parsing; worker heap/external peaks sampled, RSS measured per process. No target Linux, cgroup, heavy mixed load, authenticated Lore or certificate verification. New 2 GiB size budget is preflight accounting, not hard native disk or network cap.

## PR #15 second-review status
- F033 partially resolved: strict expiry and cancel/result precedence, cycles and duplicate replies defined; clarify retry allowances vs counted outcomes (T13/T14/T16/T17 and A33.2/A33.7).
- F034 partially resolved: under-lock compare-and-replace, crash table and unknown-lock fail-closed improved. Restore can resurrect a backed-up active token; invalidate leases before serving on explicit restore, and define precedence when report G exists but lock cannot safely be removed.
- F035 partially resolved: bounded admission and publisher thread proposed; a second upload after first finishes but before T6 may use same spool/<generation>; reserve attempt through commit or immutable exclusive spool ownership; account for active/queued/uploading bytes, disconnect and exact length, and test duplicate interleavings. Invalid validation outcome and receipt/retry semantics should be explicitly tied to lifecycle. Mixed-load test still unrun.
- F036/F038 resolved at design level: isolation profiles/admin/TLS and shared network namespace; browser exposure from Compose deferred; active polling includes publishing and old report retained on failed replacement. Browser remains unauthenticated; no external/real deployment.
- F037 mostly resolved: store kept on exit 4/exception/leftovers and concurrent generators awaited, but pipeline.ts:209–210 removes probe directory while surviving probe may write on exit. Preserve both and set ownership before parsing. publish-load thread should await exit and handle no-message exit; synthetic only. Implementer disclosed external Linux fault harness deleted a kept directory while worker alive; not script behavior, not independent verification.

## PR #15 third-review status
- F033 substantively resolved: limit-th outcome terminal, 14 claims bound; implementation gate: R0 must not revive committed cancellation, specify Rule E interaction and restart precedence.
- F034 substantively resolved: R0 invalidates restored active leases, valid report G takes precedence with unknown lock retained; R1 live-owner preflight must run before R0 database mutations. Preserve fail-closed and crash tests, actual recovery unimplemented.
- F035 substantively resolved: reservations, exclusive request spool, all-phase byte accounting, exact body length/disconnect and T28 validation outcomes; clarify 409 result_in_progress overrides generic discard; reserve downstream capacity before accepting body, after T6 publisher owns spool independent of client disconnect. Stage 4 tests for coded replies, bounded admission and disconnect on either side of T6. Mixed-load/timeout/containment tests remain future gates.
- F037 resolved in measurement source: keep both probe and store before output parsing on exit 4 or generator throw; benchmark settles on exit, rejects missing result/error. F036/F038 remain resolved at design level. No production code or new dependencies. Windows/WSL2 reports only; no independent execution.

## PR #15 final verification status
F033–F038 resolved at design/source level. Final tests specified A33.11, A34.14–A34.16, A35.12–A35.14 for startup ordering/cancellation, coded responses, admission capacity and disconnect ownership; not implemented/run. Synchronous store commit assumption, restore losing post-backup cancellation, and actual runtime recovery/admission remain stage gates. Existing Windows defects remain stage 1; target Linux, mixed load, real assets, authenticated Lore, TLS and criterion 28 remain unverified. No new blocker for design merge.
