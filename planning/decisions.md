# LoreHub — Decision log
Last reviewed: 2026-12-03.

Accepted entries describe existing owner-approved direction or implementation accepted into main. Proposed entries require owner approval; this file is not permission to expand scope.

| ID | Status | Decision | Rationale |
|---|---|---|---|
| D001 | Accepted | Unofficial, open-source, AGPL-3.0, self-hosted Lore web UI | Reviewable game commits; small-team and portfolio focus. |
| D002 | Accepted | Unreal first; editor-free deterministic semantic differ | Useful binary reviews without editor or LLM at runtime. |
| D003 | Accepted | Stable identities for matching; no speculative move/rename/replacement inference | Avoid confidently incorrect summaries. Flag incomplete or ambiguous data. |
| D004 | Accepted | Typed change events with separate text rendering | Stable machine-readable results for independent consumers. |
| D005 | Accepted | npm workspaces; separate core, uasset-diff, lore-client and CLI | VCS and file-format independence. |
| D006 | Accepted | Official Lore SDK pinned to 0.14.0; compare immutable revisions against first parent | Pre-1.0 compatibility; deterministic baseline, warn for merges. |
| D007 | Accepted | Lazy content retrieval; per-file processing outcomes and versioned reports | Avoid unnecessary downloads; isolate failures. |
| D008 | Accepted | Precompute reports in a background worker; optional separate host, single-host deployment remains supported | Responsive web UI and accessible self-hosting. |
| D009 | Accepted | Permanent planning branch; implementation branches never merge it; owner approves main merges | Independent review and clean main history. |
| D010 | Accepted (browser stack only) | Node.js, TypeScript, Fastify, React/Vite, Tailwind, TanStack Query, React Router, official Lore SDK | Owner approved browser stack on 2026-12-01; PostgreSQL/JSONB, Drizzle and durable processing stack remain deferred proposals. |
| D011 | Deferred proposal | Database-backed durable jobs and authenticated API polling/leases | Avoid extra broker and direct worker DB access; revisit after usable browser and measured needs. |
| D012 | Deferred | Blackboard key ordering and inferred function replacements | Document limitations; preserve accurate raw events first. |

| D013 | Accepted | Product-first milestone: read-only repository browser, history and commit pages before durable distributed jobs | Owner agreed on 2026-11-30. Validate actual user workflow and SDK/metadata needs before committing to infrastructure. |
| D014 | Accepted | Browser-facing API may use lore-client for read-only metadata; heavy semantic report processing stays separate | A runner-only SDK design would unnecessarily complicate browsing; preserve the existing SDK wrapper boundary. |

| D015 | Accepted into main | All HTTP responses no-store; return repository identity on data responses, including branch list and blob header | PR #8 resolves cache identity issue with name-based URLs. No durable response cache yet. |
| D016 | Accepted into main | Identity-keyed, server-owned bare clones; fail-closed directory locks; guarded deadlines, draining shutdown; loopback bind/peer/Host checks | PRs #6–8 implement the browser proposal; limits are provisional, native cancellation remains open. |
| D017 | Merged in PR #9; explicit individual owner confirmation not recorded | PR #9 choices: pinned tree route, plain-text README, reserved api/assets IDs, bounded custom static serving, combined small follow-ups, 5 s slow-call warning, Router 7 | Reviewer recommends acceptance; owner confirmation pending. |
| D018 | Owner-approved (reported in PR #11; merged in PR #11) | Frontend component tests with Vitest and React Testing Library | Vitest, React Testing Library, jsdom and DOM peer; reproducible real route/component tests. |
| D019 | Accepted | Reviewer pushes planning updates after each substantive PR review and reconciles after observed merges; record open PRs separately from merged/verified/deployed work | Owner directed ongoing maintenance on 2026-12-01. |

| D020 | Merged in PR #9; explicit individual owner confirmation not recorded | PR #9 second-round choices: visit-scoped metadata including back/forward; refetch repository lists on entry; retry superseded queries once; server-wide epoch for recovery | Reviewer recommends owner acceptance for current private browser. No new dependencies. |
| D021 | Owner-approved (reported in PR #11; merged in PR #11) | Preserve reproducible browser regression checks in repository (CDP script or equivalent committed component/browser tests) | Committed component suite; real browser/live testing remains separate. |

| D022 | Accepted into main | Fresh Claude session per PR; fetch latest main/planning and check relevant PRs; one consolidated evidence-based review response per revised head | Owner requested persistent CLAUDE.md instructions; PR #10 merged as `08bab8b`. Protected planning and owner authority unchanged. |

## Governance
Owner has final authority. Reviewer maintains planning, records evidence and proposals; implementation agent may propose changes but not edit planning. Public implementation docs live on main and evolve via normal feature/docs PRs. Do not publish private infrastructure data, credentials or private game assets. Record decisions explicitly before changing approved boundaries. At each review, refresh main and open PRs, record head/verdict/findings/evidence, update the five living documents as applicable, and push only to planning. After a merge is observed, reconcile the baseline and outstanding findings. Do not treat a reviewer recommendation as owner approval.

## PR #11 semantic report proposals (second review)
Revised `docs/design/semantic-diff-integration.md` at `c5b13e6`: recommend owner acceptance of SD-1–SD-8 and SD-10–SD-12; SD-9 remains deferred. New SD-11: additive VCS-independent core options, optional lazy size and coded processing outcomes in v1. New SD-12: expected repository ID required for stored generation; verifies clone identity and enables pre-work locking. Design merged as `82dbb35`; PR #12 reports owner approval of SD-1–SD-8 and SD-10–SD-12; SD-9 deferred. Risk R4/R6/R7/R9 acceptance in the proposal is not owner authorization. D018/D021 approval reported by implementer, not independently confirmed. Optional scratch repository recreation (criterion 28) requires separate owner authorization.

## PR #12 generator decisions (pending owner confirmation)
Recommend accepting retained lock/work when worker survives termination, explicit `size_unknown`, and shared `packages/report-store`. Also recommend low disk refusal exit 3, lock identity recheck, generator rejection of malformed output, Windows inode-only comparison under documented trust model. Flag ranges, allow-list wording, clone placement and test seams are disclosed implementation decisions. No authorization for the API or later milestones implied.

Second review at `655ba49`: recommend accepting exit 4 for operator-action-required (including post-publication sync failure; stdout/diagnostics distinguish outcomes) and stricter section 7.3 validation. Prior PR #12 decisions remain recommended, not confirmed by owner. No merge or API authorization implied.

## PR #12 merge reconciliation and PR #13 proposals
PR #12 merged as `784e424`; PR #13 reports the owner accepted PR #12 decisions and authorized step 2. This is reported approval, not a separately inspected owner message. Recommend accepting PR #13 graphIds identity list, single-flight by key + file identity, nanosecond mtime plus ctime, fixed read concurrency of one, exclusive coverage buckets (size_unknown as error), 1,000 summary/warning line cap, display truncation of op/kind/class, bounded other-version listing, fixed handler-error text, missing/untrusted store permitting browser startup, fatal UTF-8/BOM handling, duplicate name/invalid ID refusal, and optional service in tests. These are reviewer recommendations, not owner approvals. Correct F030/F031 before merge; no step 3 authorization or new scope.

## PR #13 second review decisions
PR comment 7399770430 reports owner acceptance of all nine original disclosed decisions and five design adjustments; independently inspected the corrective diff, not a separate owner approval message. Recommend accepting the new shared safe handler-summary helper and committed malformed-value sweep. These do not alter the contract, security boundary or scope. No step 3 authorization implied. Prior PR #12 acceptance as reported in PR #13 remains recorded.

## PR #14 web decisions (first review, pending owner confirmation)
PR #13 merged at `8a77088`; prior decisions' owner acceptance was reported in its PR discussion, not independently confirmed. PR #14 describes implementation of approved step 3; no separate owner authorization message inspected. Recommend accepting entry-scoped report cache keys, failed reload retaining clearly marked stale results, contradictory/duplicate path suppression, conservative extra outcome wording, graph-level events grouped separately when no id is provided, rewired/unknown markers, safe repository command placeholders, 3-event/warning previews, final-newline-aware matching, compact trace, pre-decode 2 MiB/50,000 lines and bounded output (4,000 rows/1,000,000 code units/2,000 per row, 500 initially), and visible invisible characters. Recommend retaining committed standalone browser smoke script; no new dependency or default CI run. These are reviewer recommendations, not owner approvals. Fix F032 before merge; no next milestone authorization or scope expansion.

## PR #14 second-review decisions
PR comment 7401652075 reports owner approval of the ten disclosed decisions and four design adjustments; no separate owner approval message inspected. Recommend accepting the revised unavailable wording, redundant repository-ID guard before reload announcements, exported pure hunkEnd test seam (and Block type), and clarification of time-budget wording in design/implementation docs. No scope or security boundary change. Reviewer recommendations are not owner approvals. Criterion 28 remains unauthorized, next milestone requires owner authorization.

## PR #14 merge reconciliation
PR #14 merged as `2771a3b`; disclosed original and corrective decisions are now merged behavior. Original ten decisions/four adjustments owner approval reported in PR comment 7401652075; separate explicit acceptance of four second-round decisions not inspected. Proposed PR #15 measurement/design scope is reviewer recommendation only; D011 persistence and worker protocol remain deferred proposals pending design approval. No new storage choice, runner implementation or external access authorized by merge.

## PR #15 first-review decisions (recommendations only)
Recommend PD-1 SQLite/file reports, PD-3 separate runner process, PD-5 immutable job identity, PD-10 additive 2 GiB pre-read budget (not a hard disk/network bound), PD-11 Linux OS limits as a provisional measured deployment profile, PD-12 retention principle (specific rule deferred), PD-14 staged sequence with fixes first. PD-2 built-in SQLite behind an adapter is reasonable, subject to owner approval, supported patched Node release and package/CI/type compatibility; test production WAL durability settings. Revise PD-4/6/7/8/9 per F033–F036/F038 before acceptance; PD-13 retain guarded scripts after F037. SD-9 page action remains deferred. Explicit owner approval required; no authority to implement, expose remote services, seed shared sandbox or run criterion 28 inferred.

## PR #15 second-review decisions (recommendations only)
Recommend revised PD-4 (TLS/shared namespace, browser access still a deployment gate), PD-8 (admin loopback/token), PD-9 (all active states with stop rules), PD-17 (isolation profiles; same user sandbox only), PD-18 (FULL SQLite durability, test on target). PD-15 atomic lock publication is reasonable conditional on hard-link support, temp cleanup and fail-closed behavior. PD-16 single publisher thread and admission limits reasonable in principle but revise spool ownership/cancellation/timeout accounting. PD-6/7/13 remain conditional on F033/F034/F037 corrections. No owner approval inferred for any PD; unchanged prior recommendations stand. Keep SD-9 deferred; no stage or deployment authorization.

## PR #15 third-review decisions (recommendations only)
Recommend owner accept revised PD-6 counter outcomes and 14-claim bound; PD-7 startup lease invalidation (cost: discarded running work; repeated interruptions terminal) and valid published report precedence; PD-16 attempt reservation/exclusive request spool and validation refusal T28, subject to narrow documented startup/cancellation, coded 409 and spool ownership clarifications. Accept revised PD-13 measurement cleanup source changes. PD-15 still conditional on target filesystem support and safe temp cleanup; PD-17/18 and earlier recommendations stand. Digest mismatch as terminal validation failure is an explicit proposed choice, reasonable under immutable result contract; owner decides. No PD decision approved by reviewer or merge alone; SD-9 deferred and stages separately authorized.

## PR #15 final decision recommendation
Recommend owner accept PD-1 through PD-18 as proposed at `6f2d833`, subject to documented stage acceptance criteria and prior conditions (supported patched Node/SQLite adapter, target filesystem hard-link support and fail-closed cleanup, measured OS limits, retention specifics deferred to stage 7). PD-7/16 final clarifications verified; synchronous commit assumption must hold in stage 3/4. A restored backup cannot preserve cancellation committed after that backup, disclosed. No owner approval inferred. SD-9 remains deferred; each implementation stage separately authorized.
