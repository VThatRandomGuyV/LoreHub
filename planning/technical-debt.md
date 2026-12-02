# LoreHub — Technical debt
Last reviewed: 2026-12-01. Merged baseline `08bab8b` (PR #10, governance only; application baseline `f554572`); PR #9 second review at `96316dd`: merge recommended; fixes and instrumentation are not merged. Open unless explicitly marked resolved. Priorities are reviewer recommendations, not a claim that defects were reproduced.

| ID | Priority | Item | Exit criterion |
|---|---|---|---|
| T001 | High (partially mitigated) | Whole-file retrieval and multiple in-memory copies; browser blob size capped, CLI/report and browser cache budgets remain | Configurable size limits, bounded disk/memory, graceful oversized status and tests. |
| T002 | High (partially mitigated) | Browser deadlines/queue limits and draining shutdown merged; native calls still cannot be cancelled. Intermittent fresh-clone timeout; diagnostic observer in open PR #9 | Bounded operations; terminate stuck native work and reclaim jobs; tests. |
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
| T016 | Medium (proposed) | Automated UI/browser regression coverage | Owner-approved test stack, lifecycle/navigation/identity/download regression tests and reproducible smoke checks. |
| T017 | Medium (proposed) | Repository identity across reloads and shared name-based URLs | Explicit durable identity and server binding before authorization/public access; do not confuse with current PR #9 mismatch blocker. |

## PR #9 review follow-ups (unmerged)
F011–F013 resolved in revised head; F014/F015 addressed. No current blocking findings. F016 (low): empty repository list skips epoch validation. F017 (medium): mount QueryClient in focus/reconnect regression, preserve reproducible real component/browser test coverage (T016). Track as follow-ups, not merge blockers. See reviews.md.

## T002 evidence
PR #6 reported an intermittent fresh-clone setup failure; PR #8 captured branch resolve timeout after 30.2 s (11 tests cancelled). PR #9 reports first list 9,596 ms, later 9–15 ms; first clone 10,723 ms, later 82 ms in one Windows process. Cause unproven; no timeout increase. Repeat across fresh processes and Linux, capture slow calls and distinguish timeout response from native cancellation. No reviewer measurements.

## Resolved / verified by implementation session
- Variable rename noise, false Blackboard rename heuristic, duplicate identities, incomplete list handling, preservation of full references: addressed in PR #1; exact coverage remains limited by available fixtures.
- Explicit Lore-staged move (plain move and move with edit): reported tested against a persistent server in PR #3. No longer an untested move path; no reviewer execution.
- Do not conflate a live test from a Windows client to a Linux server with running the SDK/runner on Linux.
