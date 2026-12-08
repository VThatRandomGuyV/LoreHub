# LoreHub — Living roadmap
Last reviewed: 2026-12-07 local · Merged baseline: `39cee8a` (PR #32). Open PR #33 at inspection.

## Active roadmap — small-team MVP reset (2026-12-06)

This section supersedes conflicting historical sequence and verification gates below and in pipeline design §18. See decisions.md for the active policy. Preserve existing implementation and safety contracts. Target one small Unreal team, one primary host, one local runner by default, optional second host.

| Order | Work | Minimum acceptance | Estimated focused implementation sessions |
|---|---|---|---|
| 1 | Stage 5 / PR #24 — merged | F063–F065 resolved; merged edb7cbc. | Complete |
| 2 | Stage 7a: local automatic discovery — merged in #25 (cb78ebc) | Configured repo/branch scope, supported Lore SDK reads, bounded periodic discovery if no suitable event mechanism, immutable revision/baseline keys and existing deduplication; detect multiple pushes between scans within documented scope; no silent loss at scan limit; ordinary restart/retry and repository ID changes safe. Demonstrate owner-authorized scratch push -> queue -> runner -> readable report without manual generation; duplicate scan and ordinary failure/restart. No historical backfill, new broker or generic webhook service. | 2–3 |
| 3 | Private single-host sandbox pilot — merged #26; parser follow-up #29 merged | 5/5 jobs on target Linux; real partial Blueprint/Blackboard diffs, restart/retry and browsing under load demonstrated by implementer. Minor UI findings F066/F067. No real project data yet. | Complete; #29 merged 99d4540 |
| 4 (active, owner-reported) | Minimal operational readiness / first real team use | Existing PD-10, containment/resource bounds, authenticated Lore/TLS, backups/restore and target smoke; managed human identity and repository grants (see item 4 below). No public deployment. | Original 1–2 estimate; access-control follow-up may add scope |
| 3a (proposed, next) | Ref visibility and branch-head Commits | Explicit branch/pinned indicator and branch list; stale pinned banner + View latest; current branch head on Commits entry, stable pinned pagination and links; existing identity checks. See item 3a below. | 1 (owner estimate) |
| 5 | Stage 6: optional second-host runner | Existing protocol over authenticated TLS with scoped/revocable runner credential and runner-local Lore credentials. One remote job and ordinary disconnect/reconnect or lease retry; verify browsing remains usable. Document service setup. No new scheduler, HA or distributed DB. | 1–2 |
| 6 | Stage 7b and polish | Backfill, retention automation, advanced reconciliation, previews, packaging and wider parser support as actual use warrants. | Unscheduled |

Historical forecast after owner merges #24: local automatic workflow in 2–3 focused sessions; private sandbox pilot in 3–5; first real team use in 4–7; optional second host in 5–9 cumulative sessions. At one session per active development day, roughly 1–2 working weeks through the optional runner. D028's 30-minute routine test/debug stop rule now applies. This is a private proof of concept, not a commercial release; prioritize the demo workflow. Estimates depend on developer availability, SDK behavior and access to host/credentials, not commitments. No new milestone assigned automatically. Stage labels are historical identifiers, not a mandatory order. Stage 7a before Stage 6 replaces PD-14's remaining sequence. Local automatic processing is the first functional MVP; optional remote processing is not its prerequisite.

Use §17 discovery outline only as a starting point; verify upstream capabilities, do not invent webhooks. Prefer existing store, API and runner; bounded history traversal needs a continuation/checkpoint or equivalent to avoid silently missing revisions. No speculative redesign.

Owner must authorize each implementation assignment and merge. This policy alone does not authorize scratch pushes, criterion 28, persistent-server upgrade, real-data access, external exposure or deployment. Obtain authorization for scratch validation and report blockers; fake-only tests are not live integration evidence.

Current direction: #29 merged (F069–F072 resolved). Owner reports item 4 implementation underway; continue and reconcile the updated managed identity/repository access plan. If necessary split access work into a focused item 4 follow-up; no restart. Item 3a follows item 4, pending explicit next assignment. Operational readiness mandatory before real team use; optional remote runner later. Community preview conditional and separately authorized. No deployment authorization.

This is a reviewer-maintained working plan, not release documentation. See architecture.md, decisions.md, technical-debt.md and reviews.md. The owner approves scope and decisions. Implementation agents read but do not edit this branch.

## Item 4 — External identity and repository access (owner-directed, 2026-12-07)

The owner reports Claude Code is already implementing item 4 from the earlier operational-readiness assignment. Continue that work; do not restart or discard completed work. Refresh planning and reconcile the current branch. The new access-control direction supplements the existing operational gate. If it would materially enlarge the in-flight PR, finish its coherent existing scope and propose a focused authorization follow-up within item 4, with the unmet security gate explicit. No private real-data or community rollout until the relevant gates are actually met and separately authorized.

Preferred human ingress: Cloudflare Tunnel + Access with Google sign-in. Delegate login, MFA/account recovery and sessions to established providers; no custom passwords or registration. Verify signed Access JWTs using maintained libraries, trusted issuer/keys, expected audience, expiry and signature; do not trust raw identity headers. Stable principal = verified issuer + subject (Cloudflare subject for Access tokens; Google sub only for verified Google tokens). Email for display/invitation, not permanent identity. Block direct origin bypass, fail closed on missing/invalid identity in operational mode, retain explicitly isolated local/synthetic test mode. Tunnel is transport, not authentication. Confirm provider configuration, connectivity and applicable hosting terms before external access; no real provider credentials in repository.

Minimal authorization: reuse SQLite with principal and grant records keyed to existing stable server/repository identity, not mutable names alone. Private by default; explicit repository read grants; trusted administrator for grants/visibility and operations. Optional community visibility allows authenticated visitors read-only access to explicitly enabled sample repositories; default off. New identities get no private access or admin grants automatically. Minimal protected admin interface or documented admin operation; no groups, custom identity service or enterprise RBAC. Enforce in API before data retrieval, not merely UI: repository/server listing, resolution, branches, tree/blob/download, revision/history, reports and job status/actions; avoid private metadata leaks through errors, aggregate counts or caches. Deny by default, enforce revocation on subsequent requests, keep caches isolated or authorize every retrieval. Human read access is not runner or administrator authority; community users cannot initiate expensive jobs or change configuration. Preserve scoped/revocable runner credentials and least-privilege Lore credentials separately. Preserve original Lore read-only and API-owned queue/store and report publication.

Minimum acceptance for private operation: existing PD-10 2 GiB download budget, reasonable resource bounds, separate service user/systemd containment, authenticated least-privilege Lore, protected human/admin/runner access, verified TLS, backups/restore including grants, representative authorized Ubuntu smoke. For access control, demonstrate permitted and denied repository listing and direct URL/API access (including blob/report), invalid identity rejection, role separation and grant revocation using focused tests; no broad permission matrix or repeated suite runs. Verify configured ingress cannot be bypassed before operational use. Under D028 use targeted tests, one normal full-suite milestone run where applicable, 30-minute routine test/debug stop; no claims of deployed provider verification if only local fixtures run. D030 UI exception remains. No new architecture services beyond necessary managed ingress.

Community preview (future, separately authorized): read-only sample data with redistribution rights and precomputed reports, no visitor jobs/admin/runner access, rate/resource bounds and verified private-data separation. Shared instance with explicit grants reasonable for invited testers after private gates and targeted authorization checks; prefer separate isolated demo deployment for unrestricted public access. Confirm ISP/hosting terms and owner approval before external exposure. Community sharing is not a prerequisite for finishing the existing item 4 implementation PR and is not authorized by this plan.

## Item 3a — Revision visibility and branch-head Commits (proposed, owner request 2026-12-07)

Owner reports a basic usability defect on the deployed pilot at 99d4540: from r3 reached via main, Commits uses /history/:rev and lists only r1–r3 although main is at r5. The small grey revision/branch line does not make the historical snapshot unmistakable. This promotes the existing branch-head Commits technical debt into a scoped proposal.

Scope (web only, Primer, GitHub conventions):
- Ref indicator on Code and Commits: branch icon and branch name when following a branch; commit icon, short hash and revision number when pinned (e.g. 7efab1f · r3). Open a branch list for one-click return to a branch.
- On a pinned revision that is not the known branch head, show a conspicuous banner: “You're viewing r3 (7efab1f), not the latest on main”, with working View latest navigation.
- Branch-based Commits route resolves current branch head on each visit, like the existing Files branch route. From any page reached via a branch, the Commits tab follows that branch, even if the Code page is pinned to an older snapshot. Pagination remains pinned to the resolved immutable head and cursor, so pushes cannot shift pages. Deliberate /history/:rev links remain pinned and show the appropriate banner.
- Preserve existing revision, tree, blob and pinned history/cursor link meanings, repository/revision identity validation and explicit branch provenance. Reviewer clarification: do not guess a branch or assert stale/latest if branch context or head cannot be established; show the pinned identity regardless.

Minimum acceptance: every Code/Commits view indicates branch-following versus pinned state; branch-context Commits starts at current branch head; a known non-head pinned snapshot shows the banner and View latest works; existing pinned links and pagination remain stable. No API changes unless existing /resolve is demonstrably insufficient; report that blocker before expanding scope.

Validation under D028/D030: focused pure web src/lib route/ref-state tests (including stable pagination), typecheck and web build; short owner-authorized pilot manual check of branch → Commits, pinned r3 → banner → View latest, and paging. Component suite stays suspended under D030; preserve existing tests and identity checks. No full-suite rerun or platform matrix solely for this UI correction.

Out of scope: other UI redesign, dark mode, branch creation/management, tags, API/report changes. Estimate: one focused implementation session (owner proposal, not a commitment). Owner now prefers a separate PR after the in-flight item 4 work; this supersedes the prior reviewer suggestion to do it before item 4. Not authorized for implementation or deployment. Operational safety gates unchanged.

## Mission
Make a game commit as readable as a web-app commit. LoreHub is an unofficial, open-source, self-hosted web UI for Epic Games' Lore version control, with meaningful binary change summaries. Initial audience: small Unreal teams, students and indies. Prioritize readable changes over general GitHub parity.

## Status vocabulary
- Implemented: code exists on the integration branch or main (state which).
- Verified: behaviour tested; record who tested it and under what conditions.
- Deployed: actually running in the target environment.
- Proposed: not an approved design decision.
- Deferred: deliberately outside the current milestone.

## Completed foundation
- [x] Competitive research and Unreal parser feasibility.
- [x] Standalone TypeScript Blueprint/Blackboard semantic differ; properties, graphs, nodes, pins and links; typed events and separate text rendering.
- [x] Identity validation, partial/unsupported/error outcomes, regression tests.
- [x] npm workspace monorepo; independent differ, core, Lore client, CLI.
- [x] Official Lore SDK integration (0.14.0; 0.15.0 upgrade under PR #20 review); revision changes and lazy content reads; versioned JSON commit reports.
- [x] Both spikes merged into main (PRs #1 and #2).
- [x] Fresh-session and review-response rules persisted in CLAUDE.md (PR #10, merged `08bab8b`).
- [x] Persistent test Lore server available; owner/implementation session reports live tests against it and a Lore-staged move (PR #3).
- [ ] Independently reproduce test results, including Linux runner compatibility. Existing test evidence is reported, not reviewer-executed.

## Completed implementation milestone — Read-only Lore repository browser
Owner approved product-first sequencing on 2026-11-30. Build a usable private sandbox application before a distributed processing system. Approve the minimal application design before implementation.
1. **Merged — PR #5:** SDK experiments and repository browser design (`docs/design/repository-browser.md`). Remote branch heads, hash-based inclusive history pagination and existing-clone freshness were demonstrated by the implementation session.
2. **Merged — PR #6 (`f4c06de`):** read-only lore-client browser, identity-keyed bare clones, checked storage/tree cleanup, operation/queue limits, deadline guards and draining shutdown. Native cancellation remains unresolved (T002).
3. **Merged — PRs #7 and #8 (`a34d802`, `f554572`):** shared API types and loopback-only Fastify read API. #8 corrected HTTP cache identity and startup ownership blockers from #7. All HTTP responses are no-store; repository IDs accompany data.
4. **Merged — PR #9 (`324420e`):** React/Vite repository browser, branch selection, pinned folders, file view, history, revision details, static serving. F011–F015 addressed. Reported 187 offline passes/4 skipped, 208 live passes and sandbox smoke; no reviewer execution.
5. **Merged — PR #11 (`82dbb35`):** browser follow-ups F016/F017, component tests, revised semantic report design. SD approvals reported in PR #12; SD-9 deferred.

Acceptance: navigate a real repository from list to branch to directory/history to revision detail, with actual metadata from Lore and explicit treatment of unsupported operations. No mock data as evidence of integration. Bound requests/results and avoid fetching unrelated file content. Keep the prototype private, restricted to trusted targets, and free of real project data until operational security is addressed.

## Subsequent milestones (in order; scope/design subject to owner approval)
- Merged: PR #13 report API (`8a77088`), PR #14 revision-page report UI/text diff (`2771a3b`). Manual report integration complete at implementation/source-review level; no HTTP generation or distributed pipeline.
- Proposed next PR: targeted browsing/report-processing measurements and design proposal for durable jobs and optional remote runner. Add only persistence/caching justified by evidence; implementation follows separate approval.
- Durable report jobs and optional remote runner: revisit the existing report-pipeline design proposal, including leases, heartbeats, immutable revision/base and processor-version keys, idempotency, per-file and job resource limits, and interrupted-runner recovery.
- Automatic revision discovery, deduplication, backfill and reconciliation.
- Added/removed asset metadata and thumbnails; image/audio previews and a few lint rules.
- Basic accounts and authorization; public read-only demo with intentionally public test content.
- Single-host Docker Compose deployment with optional remote runner, documentation and recovery tests.
- Release v1 with documented supported formats, known limits and a reproducible example.

Do not implement a durable queue, database schema for jobs, runner registration, general CI/build orchestration, or automatic revision detection during the repository browser milestone. The browser stack is owner-approved (D010); database, ORM, and durable job choices remain proposals/deferred.

## Parallel infrastructure work
Private operational details stay outside the public repository. Before real projects or external exposure: verify backups and restore, harden access, validate authenticated Lore connections and TLS, check Linux SDK compatibility and bound runner resource use.

## Later / not in current milestone
Review comments, broader Unreal asset/property support, visual graph rendering, multi-engine support, arbitrary builds and general CI orchestration. Full GitHub parity and hosted multi-tenant service are not goals for v1. Keep the standalone differ usable outside Lore.

## Semantic report milestone status (PR #13 review)
- Merged — PR #12 generator (main `784e424`), F026–F029 resolved at source level; owner acceptance reported in PR #13.
- Open — PR #13 report API, head `66e697a`, criteria 14–20. First review requests fixes F030/F031, then re-review; not merged/independently runtime verified.
- Next after owner-approved merge/authorization: separate revision-page UI and text-diff PR, including report/authoritative revision identity, baseline and file reconciliation, visit-scoped refresh and bounded text diff. No DB, queue, runner or automatic discovery in this milestone.

## PR #13 second-review status
Open PR #13 `c711aa7`: F030/F031 resolved at source level; recommend owner merge. Step 3 remains separate: revision-page report panel, identity/baseline/file reconciliation, replacement/refresh and bounded text diff, criteria 21 onward. Start only after merge and owner authorization. No database/runner/automatic discovery added.

## PR #14 first-review status (2026-12-03)
PR #13 merged as `8a77088`; F030/F031 resolved in merged source. Step 3 PR #14 `e4cf5d0` is the only open PR; targets current main and is mergeable. Criteria 21–27 in scope; criterion 28 remains unauthorized and unrun. **Changes requested (F032):** reload feedback must use reconciled availability, not raw lookup availability; regress valid/missing/wrong-base transitions. Architecture and package scope pass. Do not merge or begin another milestone until re-review and owner decision. Runtime evidence remains implementer-reported. No durable jobs, automatic discovery, database, runner or external exposure authorized.

## PR #14 second-review status
Revised open PR #14 `c0b4f47`: F032 resolved at source level, timing corrections implemented with regression tests, no outstanding merge blockers. Recommend owner merge for the private sandbox. Criteria 21–27 source-reviewed with implementer-reported runtime evidence; optional criterion 28 not authorized/run. After observed owner merge, reconcile milestone status; next design/scope only with owner authorization. No distributed jobs, database, runner, automatic discovery or public deployment authorized.

## PR #14 merge reconciliation and proposed next PR
Verified PR #14 merged as `2771a3b`, current main; no open PRs at inspection. Read-only repository browser and manual semantic report integration are implemented/merged; criteria 21–27 have source review and implementer-reported runtime evidence. F032 resolved in merged source. Criterion 28 remains unauthorized/unrun; private sandbox only, no deployment verification. Proposed PR #15: targeted workload measurement and design-only durable report processing/optional remote runner proposal, not implementation. Reuse prior benchmark evidence; measure missing bottlenecks and compare alternatives with explicit decision gates before storage/protocol implementation. Owner authorization required for this PR and subsequent implementation separately.

## PR #15 review gate (2026-12-04)
- Open design/measurement PR #15 at `2c6d1d6`; changes requested F033–F038; no code milestone advanced. Current main `2771a3b` (PR #14).
- After revised design review and explicit owner authorization: stage 1 generator cleanup/stdio and producer split (existing Windows defects), optional independent tree reuse optimization, pure lifecycle, SQLite metadata store, local protocol and fenced publication, page status, remote runner, discovery/backfill/retention. Each stage separately reviewed and authorized.
- Before remote/real use: authenticated Lore and TLS verification, target Linux and containment tests, approved redistributable large assets and mixed browsing/publication benchmarks. Do not enable browser generation or scratch pushes without explicit authorization.

## PR #15 second review gate (2026-12-04 local)
Head `3f57013`, design and measurement scope only. Request narrow revision of F033/F034/F035/F037; F036/F038 resolved as design. No new milestone advanced. Stage 1 remains first after revised review and explicit owner authorization. No scope expansion, real data, scratch push or criterion 28 authorization.

## PR #15 third review gate
Open PR `53bb766`: conditional merge recommendation for design/measurements only after narrow documentation corrections (no further full review required if only these change). Stage 1 generator fixes and producer split remains first, following owner merge and explicit approval; stage 2/4 must test startup cancellation/expiry ordering, retryable 409 and spool admission/ownership. No remote exposure, real data, scratch push or criterion 28 authorization.

## PR #15 final review gate
PR #15 open at `6f2d833`, mergeable clean, main `2771a3b`. Final documentation corrections verified; recommend owner merge and accept design decisions. Stage 1 generator cleanup/stdio/environment allow-list and producer/publication split is next only after explicit authorization; no SQLite, scheduler, runner or API endpoint implementation in stage 1. Subsequent stages and their acceptance gates remain separate. No scratch push, real data, external deployment or criterion 28 authorization.

## PR #15 merge reconciliation and PR #16 first-review gate (2026-12-04 local)
PR #15 merged at main `332f4ae`; PR #16 reports owner acceptance of PD-1–18 and explicit authorization of Stage 1 only (not separately inspected). PR #16 is open, mergeable, head `fd0dfe9`, one commit ahead, no other open PR. Stage 1 scope appropriate; **changes requested** for F039/F040 (bounded output and exception-safe producer lifecycle); F041 small cleanup-contract correction. Do not advance to Stage P/2/4 or deployment on this review. A36.1 Windows exception requires owner acceptance; prior target-host, auth/TLS, real-data, scratch push and criterion 28 gates unchanged.

## PR #16 second-review gate
Main `332f4ae`, PR #16 only open/mergeable at `e06396f` (2 commits), planning `1b64591` at inspection. F040/F041 resolved for reviewed cases; F039 unbounded queue corrected but termination still depends on stderr pipe capacity. **Changes requested**, one narrow blocker. Do not advance Stage 1 or authorize Stage P/2/4 or deployment. Windows A36.1 exception and disclosed decisions require owner approval; prior gates unchanged.

## PR #16 third-review gate (2026-12-04 local)
Main `332f4ae`, PR #16 sole open PR at `83a088b` (3 commits), REST mergeable true/clean. Recommend owner merge Stage 1: F039–F041 resolved at source-review level. Windows A36.1 documented exception and D1–D8/N1–N7 decisions require owner acceptance; print-mode limitations remain. Stage P/2/4 or later implementation requires separate owner authorization. No target deployment, real data, scratch pushes or criterion 28 authorized.

## PR #17 Stage P review gate (2026-12-04 local)
PR #16 merged at `7b6ad78`; F039–F041 source-review resolutions now in main. Open PR #17 `c4b4243` is sole open PR, mergeable, Stage P only. Recommend owner merge subject to P1–P5 acceptance and explicit P4(a) Windows target exception (1.30 s vs under 1 s; WSL2 0.92 s); same-report and handle lifecycle evidence reported, no independently run suite. No blocking implementation findings. After owner merges, next proposed PR is Stage 2 pure job lifecycle/in-memory store/fake clock, no SQLite or runner/API, separately authorized under design section 18. Target host, resource limits, auth/TLS, real data, backup/restore, scratch pushes and criterion 28 gates remain unchanged.

## PR #17 merge reconciliation and PR #18 Stage 2 first review (2026-12-05 local)
PR #17 merged at main `b15de55`; P1–P5 including P4(a) and separate Stage 2 authorization reported in PR #18, not independently inspected. PR #18 sole open PR, mergeable, head `6f12205`, 22 files. Stage 2 scope appropriate; **changes requested F043/F044** (cancellation invariant and recovery ownership/commit ordering). F045 audit attribution follow-up. Resolve I3 admission write/read-only contract before Stage 3; remaining interpretations recommendations in decisions.md. No SQLite, HTTP, runner, discovery or UI expansion requested. Stage 3 only after re-review, owner merge and separate authorization; A33.9 and all actual filesystem recovery and protocol tests remain future gates. No real data, target deployment, scratch push or criterion 28 authorization.

## PR #18 Stage 2 second-review gate (2026-12-05 local)
Main `b15de55`, PR #18 sole open PR at `122f2d8`, 2 commits, 23 files, REST mergeable true/clean. **Recommend owner merge Stage 2**, F043–F045 and I3 resolved at source/contract level. No new blocking finding. Remaining interpretations require owner acceptance; I10/429 decision before Stage 4 protocol. Next Stage 3 SQLite store, migrations, FULL durability, backup and shared/multiprocess suite A33.9 only after owner merge and separate authorization. No filesystem recovery, HTTP, runner, UI, discovery or deployment expansion. Stage 4 must verify actual recovery crash/cleanup ownership, including durability across power loss and listener gating. No real data, scratch push, target deployment or criterion 28 authorization.

## PR #19 — Stage 3 review (2026-12-05)
PR #18 merged `8ee84de`; PR #19 sole open PR at `f6cd4b2`, Stage 3 scope passes. Changes requested F046–F048; F049 concurrent acceptance gap. Re-review after corrections, owner merge and separately authorized Stage 4 only. Actual filesystem recovery, spool/HTTP, publisher, status, remote runner, discovery, retention, target host, auth/TLS, real data and criterion 28 remain separate gates.

## PR #19 — Second review (2026-12-05)
PR #19 revised `5d40ca1`, main `8ee84de`. F046/F049 resolved; F047 normal paths resolved. Changes requested for narrow F048 schema filter and F050 verified backup publication. No additional scheduler feature or Stage 4 work requested. Owner merge and separate authorization only after review; previous deployment and recovery gates unchanged.

## PR #19 — Third review (2026-12-05)
PR #19 `d094d0c` sole open PR, main `8ee84de`. All F046–F050 resolved at source/test level; recommend owner merge and accept disclosed decisions. After observed merge and separate owner authorization, Stage 4 local protocol, actual filesystem recovery/reconciliation, bounded upload/spool and fenced publication according to approved design §18; settle I10/429 before protocol. Stage 5+ and target deployment remain separate. No real data, scratch push, external exposure or criterion 28 authorization.

## PR #19 merge reconciliation and PR #20 — Stage 3.5 review (2026-12-05)
PR #19 merged at `b4bfefe`; F046–F050 resolved at source/test level in merged Stage 3, D1–D10/N1–N5 merged behavior (owner acceptance not separately inspected). Owner explicitly assigned Stage 3.5 before Stage 4. PR #20 is sole open PR at `811cb05`, mergeable clean, nine files; SDK 0.15 pin and remote flag appropriate. **Changes requested F051:** default 0.15 shared branch-list results break existing immediate post-push freshness; choose and document supported configuration (recommend window 0), or preserve freshness end-to-end including Files page, or explicitly approve a weaker contract. Keep strict test until decision. Report build evidence and clarify version support. No mirror redesign, SQLite changes, Stage 4 or deployment. After owner decision, revision/re-review and merge, Stage 4 separately authorized; I10/429, real recovery/reconciliation, bounded spool and fenced publication remain gates. No persistent-server upgrade, real data, external exposure or criterion 28 authorization.

## PR #20 — Owner direction: follow Lore 0.15 (2026-12-05)
Owner prefers keeping current with Lore 0.15 unless a genuine downgrade is demonstrated and adapting our implementation to upstream direction. This supersedes the reviewer's window-0 recommendation; proceed with F051 option B in the existing Stage 3.5 PR, not a separate milestone. Use default 0.15 server settings, fresh single-branch resolution and end-to-end Files page changes; require strict sequential post-push freshness with default window and pinned/identity regressions. 0.14 compatibility is useful where incidental, not a reason to constrain new design or maintain a dual implementation; document tested support honestly. Preserve existing architecture outside this correction. No merge, Stage 4, persistent-server upgrade, real data or external exposure authorized by this direction.

## PR #20 — Second review (2026-12-05)
Main `b4bfefe`, PR #20 sole open PR, revised head `62dd2ee`, 29 changed files, REST mergeable true/clean. F051 resolved at source level with reported default-window live and UI evidence; **minor correction F052 before merge**: missing branch plus empty cached enumeration suppresses recovery actions and incorrectly implies no branches currently exist. Keep retry/default link and test recovery after branch creation with frozen empty list. No further architecture change requested. After narrow correction, owner acceptance of disclosed decisions and merge, Stage 4 separately authorized (I10/429, actual recovery/reconciliation, bounded spool and fenced publication). No persistent server upgrade, real data, external exposure or criterion 28 authorization.

## PR #20 — Third review (2026-12-05)
Main `b4bfefe`, PR #20 sole open at `5bad6ef`, REST mergeable true/clean; one corrective commit, three changed files since `62dd2ee`. F051/F052 resolved at source/test level; recommend owner merge Stage 3.5. Owner acceptance of graph resolve and branch_empty reported by implementation agent. After observed merge and separate authorization, Stage 4 local protocol, actual recovery/reconciliation, bounded spool/upload and fenced publication; settle I10/429 first. Reviewer proposes target-hardware performance validation after Stage 4 and before distributed runner implementation: controlled Linux-to-Linux 0.14/0.15 comparison, local/remote workload and resource/concurrency measurements as feasible; remote-runner-specific end-to-end validation necessarily after implementation. Proposed gate placement awaits owner acceptance; not a blocker for PR #20. No persistent-server migration, target deployment, real data, external exposure or criterion 28 authorization.

## PR #20 merge reconciliation and next assignment proposal (2026-12-05)
PR #20 merged into main `a63e925`; no open PRs at inspection. Stage 3.5 complete, F051/F052 merged resolutions; Lore 0.15 SDK/development baseline, upstream default branch-list window retained. Planning branch tip now documentation-only (five planning files, planning README, LICENSE); historical application snapshots remain in Git history; main untouched. Next recommended PR: Stage 4a (API side and scripted/fake runner), the optional split expressly provided in design §18 of `docs/design/report-processing-pipeline.md` on main. Stage 4b real local runner/supervision and runner-side acceptance remains a separate PR after 4a review and owner authorization; complete whole Stage 4 acceptance before later stages. I10: recommend treating HTTP 429 from runner rate limits as transient while lease remains valid, preserving same bytes/digest, respecting Retry-After and heartbeat/lease deadlines; unknown responses otherwise retain existing fail-closed contract. Implementation authorization and I10 acceptance to be conveyed by owner in next assignment, not inferred from this entry. Target Linux performance gate after Stage 4/before distributed processing remains proposed. No persistent server migration, real data, external exposure, or criterion 28 authorization.

## Owner scope clarification — automatic semantic diffs, optional second machine (2026-12-05)
Owner clarified the product goal: automatic diff generation with optional offloading to a second machine so the website remains responsive. Narrow v1 scope accordingly. Complete the single-host report pipeline (Stage 4), minimal status/visibility (Stage 5), optional secure single remote processing host (reduced Stage 6), and automatic discovery/queueing of new revisions (reduced Stage 7). Basic automatic discovery may be implemented before remote deployment if useful; exact ordering remains a reviewer proposal. Existing essential identity/recovery and safety requirements remain. Defer historical bulk backfill, automatic retention, sophisticated scheduling and multi-runner management unless a demonstrated need arises. No general-purpose CI/CD, arbitrary scripts, workflow language, marketplace or generalized action execution; optional predefined game-engine builds are a separate far-future possibility, not a v1 requirement. No new stage authorization or deployment inferred. Main `a63e925`, no open PR at inspection; Stage 4a may be in local development, unknown.

## Owner clarification — on-push processing is the final workflow (2026-12-05)
Owner clarified that manual triggering in earlier stages is acceptable for development and testing, but automatic processing of newly pushed revisions is the intended final behavior. Stage 4a/4b may use manual enqueue and scripted tests; Stage 5 may show status for manually enqueued jobs; Stage 6 may verify the same flow remotely. Reduced Stage 7 must demonstrate that a new push in a configured repository leads to automatic queueing, generation and report availability without a manual enqueue or a browser visit, in both supported local and optional remote configurations. Keep operator actions for diagnostics/retry/regeneration; they are not the normal workflow. No requirement for historical bulk backfill or general-purpose workflows. Use a verified upstream event mechanism if appropriate, otherwise bounded polling; on-push outcome is required, not a specific webhook or zero detection latency. No new implementation assignment or server changes authorized.

## PR #21 — Stage 4a first-review gate (2026-12-05)
PR #20 merged at main `a63e925`; PR #21 sole open, mergeable, head `65fb1b8`. Stage 4a scope passes; **changes requested F053–F057** (post-rename/cleanup ownership and durability, incomplete recovery observations, idle waiter retention, revoked long-poll claims, full-body disconnect/spool ownership). Re-review after narrow corrections, owner merge and separate 4b authorization. 4b still owns actual runner/supervision and remaining A35/A36, profile B and live sandbox E2E; whole Stage 4 not complete. Windows A35.4 exceptions and D1–D21 decisions pending owner acceptance; target hardware gate remains proposed. No remote deployment, UI/discovery work, persistent-server upgrade, real data or criterion 28 authorization.

## PR #21 — Second-review gate (2026-12-06)

Head `067edfa`, main `a63e925`. F054–F056 and reconciliation fence resolved at source/test level; F053 residual durability barrier blocking (fresh R2 plan omits already-unlinked files and may commit with no sync); F057 writer close and fully-counted gap corrected, parser-complete vs application-received backpressure boundary must be tested and clarified (owner decision if weaker contract needed). See reviews.md. Narrow re-review required; no merge recommendation or Stage 4b authorization. Reported Windows/WSL2 test failures disclosed; target hardware, actual runner, real Lore and deployment gates unchanged. Do not expand into other stages.

## PR #21 — Third-review gate (2026-12-06)

Head `679fe8c`, main `a63e925`. All F053–F057 technically resolved at source/test level; reconciliation fence resolved. Recommend owner accept application receipt contract (decision 30), other disclosed decisions and merge. No new blocking implementation changes requested. Canonical design §10.4/A35.13 should record accepted boundary; preserve rename warning exception. Stage 4a not merged at review; Stage 4b separately assigned after owner approval/merge. Real local runner/supervision, remaining A34/A35/A36 and profile B, live read-only sandbox E2E and mixed load still due. Target host gate remains proposed; no remote deployment, UI/discovery, server upgrade, real data or criterion 28 authorization.

## PR #21 merge reconciliation; PR #22/#23 gates (2026-12-06)

PR #21 merged as `55aa78f` (tree identical to reviewed head); Stage 4a merged. #22 `977e997` docs-only recommend merge first, then incorporate into #23. #23 `44dcc1b` Stage 4b **changes requested F058–F062**: attempt-abort/lease guards, hard attempt wall clock, supervised force-stop detached worker group, spawn error settlement, malformed owner fail-closed. See reviews.md. Actual runner/profile A/B and live sandbox reported, but full Stage 4 not accepted until corrected and owner accepts disclosed limitations. PD-10 budget missing requires explicit disposition before operational rollout; A35.4 Windows misses not waived. Stage 5/6/7 not authorized; target hardware gate, authenticated Lore, larger approved assets, no scratch push or production upgrade remain.

## PR #23 — Second-review gate (2026-12-06)

PR #22 merged as `fe15a9a`, tree verified; receipt/rename warning amendments preserved in sole open #23 `d8e3b8f`. F058/F059/F061/F062 resolved; F060 remains narrow blocker (forced-stop verification can treat unreadable/missing observations or failed taskkill as success). Require fail-closed uncertainty/identity handling and regression tests; do not require general process containment, retain Profile A sandbox and Profile B operational recommendation. See reviews.md. Stage 4b not accepted until re-review and owner decisions. No Stage 5 authorization. PD-10 explicit disposition, clean target-host performance, large approved assets/auth/TLS, no persistent upgrade or scratch push gates retained.

## PR #23 — Third-review gate (2026-12-06)

Head `905766d`, main `fe15a9a`. F058–F062 all technically resolved within Stage 4b sandbox scope; F057 receipt wording accepted. Recommend owner accept disclosed decisions/limitations and merge. No remaining implementation blocker, but Stage 4 not merged at review and Stage 5 not authorized. PD-10 2 GiB budget remains explicit owner deferral to before target-hardware/operational gate; clean target Linux/systemd/profile B performance validation, large approved assets/auth/TLS remain outstanding, Windows A35.4 miss retained. No scratch push or persistent upgrade. After owner approval and merge, separately assign minimal Stage 5 status/progress UI per existing roadmap; keep remote and automatic discovery separate.

## PR #29 — Current gate (2026-12-06)
Pilot #26 merged; #27 UI corrections and #28 Primer/tree merged. #29 parser/product follow-up open, changes requested F069–F071. Correct locally, targeted tests/typecheck under D028; no new feature assignment. After owner acceptance/merge, minimal operational readiness before real project use remains next recommendation; remote host optional later. No pilot report replacement, real-data use or deployment authorized.

## PR #29 — Second review gate (2026-12-07)
F069–F071 resolved at e0f1b93; only F072 remains: preserve root CDO decode-error guard. One focused test and typecheck, no repeated full-suite gate. After owner acceptance/merge, minimal operational readiness remains next proposed assignment. No new milestone authorized.

## PR #29 — Final gate (2026-12-07)
F069–F072 resolved at 7f6f2ff; recommend owner merge; no more tests/review required. Next proposed assignment after merge and explicit owner authorization: item 4 minimal operational readiness, including PD-10 per-job download budget, bounded resources, separate service/systemd containment, authenticated least-privilege Lore, protected UI/admin/runner access, TLS on network connections, backup/restore and representative target-host smoke. Keep current single-host default and private sandbox until actual gates met; optional second-host runner later. Do not infer deployment authorization.

## PR #30 — First review gate (2026-12-07)

Main 99d4540; sole open #30 head 470c9fc, planning 05d80f1. Item 4 operational foundation scope passes, **changes requested F073–F076** (credential diagnostics, secure token provisioning, guarded/staged restore, operational fault-injection guard). See reviews.md. PD-10, Lore auth/TLS, profile B systemd limits and Ubuntu pilot smoke implemented/reported, not merged or independently executed; no live download cutoff. Reuse milestone suite under D028, focused corrections and typecheck only as relevant. SSH-only interim access and focused D031 managed access follow-up are compatible with owner direction as reported. After correction, reviewer re-review and owner merge, remaining item 4 human/admin/runner separation and repository grants before real data; no public exposure, real team rollout or item 3a authorization. Item 3a remains after item 4, remote runner optional later.

## PR #30 — Second review gate (2026-12-07)
Main 99d4540 unchanged; sole open #30 at 0f37279, mergeable. F073, F074 and F076 resolved at source/test evidence level; F075 largely corrected, remaining incomplete-rollback failure path F077 blocks merge. Preserve staging/rollback and ownership lock if rollback cannot complete; document manual verification/recovery and add one focused regression. No new scope or full-suite rerun under D028. Item 4 managed identity/repository grants follow-up remains after owner merge and separate authorization; item 3a afterward. No deployment or real-data authorization.

## PR #30 — Final review gate (2026-12-07)
Main 99d4540 unchanged; sole open #30 at 9ee3dd991010a9298cb6628eb889ce6fa695a229, mergeable. F073–F077 resolved at source/test evidence level; recommend owner merge exact reviewed head, no additional testing or correction requested. Operational foundation is ready for merge, not deployed or whole item 4 complete. Next proposed assignment after confirmed merge and explicit owner authorization: focused item 4 access-control follow-up under D031 (Cloudflare Tunnel/Access with Google identity, verified JWT, stable principal, private default, SQLite repository grants, backend enforcement including caches and job routes, separate roles and revocation; see item 4 acceptance above). No public exposure, real team use, actual provider setup or persistent deployment inferred. Item 3a afterward, remote runner optional later.

## PR #31 — First review gate (2026-12-07)
Main 12b3f7e (#30 merged, tree matches reviewed head); sole open #31 1276487, planning a3e3bd7. Item 4 D031 scope passes but **changes requested F078–F079**: pre-read authorization on actual id including name remaps/retries/error paths, and remove instance-wide health metrics from authenticated browser clients. Focused corrections/tests and relevant typecheck only; reuse reported full milestone suite under D028. Real Cloudflare/Tunnel configuration, representative Ubuntu smoke of combined operational setup, bypass checks, original Lore backup/restore and separate authorization before real team use remain outstanding. No community rollout or deployment authorized. Item 3a after item 4, explicit owner assignment; remote runner optional later.

## PR #31 — Final review gate (2026-12-07)
Main 12b3f7e unchanged, sole open #31 4661dcd, mergeable. F078/F079 resolved; recommend owner merge, no further correction/testing cycle under D028/D030. Item 4 managed identity/grants implementation ready for merge, not operationally verified. Real provider configuration, authorized combined target Ubuntu smoke and ingress bypass checks, original Lore backup/restore and separate real-use authorization remain required. Community rollout separate, no exposure authorization. Item 3a remains next feature assignment after merge and explicit owner direction; operational verification separately authorized. Optional remote runner later.

## PR #32 — First review gate (2026-12-07)
Main b828eb9 (#31 merged, tree identical to reviewed head); sole open #32 f714093, mergeable. Item 3a web scope passes; **changes requested F080**: a hash-pinned route must remain visibly pinned even when its hash equals the resolved branch head. Correct ref-state test and docs; retain branch-context Commits, anchored pagination and identity checks. D028/D030 focused correction tests/typecheck/build; authorized short pilot check still pending, no full suite/component rerun. No deployment or real data authorized. F078/F079 closed on merge; remaining item 4 operational gates unchanged. No new feature assignment before correction/re-review/owner decision.

## PR #32 — Final review gate (2026-12-07)
Main b828eb9 unchanged, sole open #32 1a19dbd, mergeable. F080 resolved at source/test evidence level; recommend owner merge exact reviewed head. Item 3a implementation ready for merge, not deployed/pilot-verified. No further correction or test cycle under D028/D030. After confirmed merge and separate owner authorization, recommend outstanding operational verification of combined item 4 and item 3a (real Cloudflare/Tunnel, target Ubuntu smoke with short ref/navigation checks, ingress bypass, original Lore backup/restore) before real team use. No public exposure, persistent deployment or real-data authorization inferred. Remote runner remains optional later.

## PR #33 — Operational validation review (2026-12-07)
Main 39cee8a (#32 merged); F080 closed. Sole open #33 at 989252858a53d7d9f56fbe9458f7a2edef94d14d (operational validation, five files, no product code). Changes requested F081/F082: isolate the real snapshot behind latest and fail closed when taking/publishing backups. Reported live Cloudflare Access, role separation/grants/revocation, target Ubuntu service containment and TLS, automatic r6/r7 processing, concurrent browsing and item 3a UI smoke support the scoped pilot; multi-page paging not exercised. Original Lore backup gate remains open pending corrected independent-copy drill and failure-safe publication; clarify recovery when live server is unavailable. No full suite or new milestone requested. Owner decision remains necessary for actual real-team data, hosting terms and community exposure. Off-host backup still needed for host-loss recovery.
