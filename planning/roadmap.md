# LoreHub — Living roadmap
Last reviewed: 2026-12-01 · Merged code baseline: `08bab8b` on main (PR #10, governance only). Browser API baseline remains `f554572` (PR #8). Open PR #9 second-reviewed at `96316dd`; merge recommended, not merged.

This is a reviewer-maintained working plan, not release documentation. See architecture.md, decisions.md, technical-debt.md and reviews.md. The owner approves scope and decisions. Implementation agents read but do not edit this branch.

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
- [x] Official Lore SDK integration (0.14.0); revision changes and lazy content reads; versioned JSON commit reports.
- [x] Both spikes merged into main (PRs #1 and #2).
- [x] Fresh-session and review-response rules persisted in CLAUDE.md (PR #10, merged `08bab8b`).
- [x] Persistent test Lore server available; owner/implementation session reports live tests against it and a Lore-staged move (PR #3).
- [ ] Independently reproduce test results, including Linux runner compatibility. Existing test evidence is reported, not reviewer-executed.

## Current milestone — Read-only Lore repository browser
Owner approved product-first sequencing on 2026-11-30. Build a usable private sandbox application before a distributed processing system. Approve the minimal application design before implementation.
1. **Merged — PR #5:** SDK experiments and repository browser design (`docs/design/repository-browser.md`). Remote branch heads, hash-based inclusive history pagination and existing-clone freshness were demonstrated by the implementation session.
2. **Merged — PR #6 (`f4c06de`):** read-only lore-client browser, identity-keyed bare clones, checked storage/tree cleanup, operation/queue limits, deadline guards and draining shutdown. Native cancellation remains unresolved (T002).
3. **Merged — PRs #7 and #8 (`a34d802`, `f554572`):** shared API types and loopback-only Fastify read API. #8 corrected HTTP cache identity and startup ownership blockers from #7. All HTTP responses are no-store; repository IDs accompany data.
4. **Implemented, second-reviewed, merge recommended, not merged — PR #9 (`96316dd`):** React/Vite browser with repository discovery, branch selection, pinned folders, file view, history, revision details and static production serving. F011–F013 resolved; F014/F015 addressed. F016/F017 non-blocking follow-ups. Reported 187 offline passes/4 skipped, 208 live passes, 20 fake-API browser regression checks and real sandbox smoke; no reviewer execution.
5. **Pending — milestone acceptance:** owner merge and confirmation of proposed decisions, reconcile merged baseline, preserve reproducible UI tests and finish remaining sandbox checks. Fake-API regression evidence supports navigation/freshness/identity/downloads; no new live scratch push or repository replacement. Real sandbox smoke reported. No production deployment or public exposure implied.

Acceptance: navigate a real repository from list to branch to directory/history to revision detail, with actual metadata from Lore and explicit treatment of unsupported operations. No mock data as evidence of integration. Bound requests/results and avoid fetching unrelated file content. Keep the prototype private, restricted to trusted targets, and free of real project data until operational security is addressed.

## Subsequent milestones (in order; scope/design subject to owner approval)
- After browser acceptance, design and render existing typed semantic diff reports on commit pages. Add basic text diffs. Use manually generated reports or an explicitly triggered, bounded local subprocess initially; never parse large binaries inline during a page request.
- Measure browsing and report processing latency, memory and metadata needs; add only the persistence/caching needed by observed usage.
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
