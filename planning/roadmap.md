# LoreHub — Living roadmap
Last reviewed: 2026-11-30 · Code baseline: `7288b7b` on main.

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
- [x] Persistent test Lore server available; owner/implementation session reports live tests against it and a Lore-staged move (PR #3).
- [ ] Independently reproduce test results, including Linux runner compatibility. Existing test evidence is reported, not reviewer-executed.

## Current milestone — Read-only Lore repository browser
Owner approved product-first sequencing on 2026-11-30. Build a usable private sandbox application before a distributed processing system. Approve the minimal application design before implementation.
1. Verify official SDK capabilities for repository discovery, branches, directory listings, revision history and revision metadata. Extend lore-client with read-oriented operations; document gaps instead of inventing APIs.
2. Serve those operations through a minimal backend with server-side configured trusted targets. If instance-wide discovery is unavailable, use an explicitly configured repository list; label it accurately.
3. Build a minimal web interface: repository list, branch selector, revision-pinned directory browsing, history and revision detail with changed paths. Show loading, empty and error states.
4. Exercise the browser against the existing sandbox Lore server. Keep the existing CLI and differ tests passing.

Acceptance: navigate a real repository from list to branch to directory/history to revision detail, with actual metadata from Lore and explicit treatment of unsupported operations. No mock data as evidence of integration. Bound requests/results and avoid fetching unrelated file content. Keep the prototype private, restricted to trusted targets, and free of real project data until operational security is addressed.

## Subsequent milestones (in order; scope/design subject to owner approval)
- Render existing typed semantic diff reports on commit pages. Add basic text diffs. Use manually generated reports or an explicitly triggered, bounded local subprocess initially; never parse large binaries inline during a page request.
- Measure browsing and report processing latency, memory and metadata needs; add only the persistence/caching needed by observed usage.
- Durable report jobs and optional remote runner: revisit the existing report-pipeline design proposal, including leases, heartbeats, immutable revision/base and processor-version keys, idempotency, per-file and job resource limits, and interrupted-runner recovery.
- Automatic revision discovery, deduplication, backfill and reconciliation.
- Added/removed asset metadata and thumbnails; image/audio previews and a few lint rules.
- Basic accounts and authorization; public read-only demo with intentionally public test content.
- Single-host Docker Compose deployment with optional remote runner, documentation and recovery tests.
- Release v1 with documented supported formats, known limits and a reproducible example.

Do not implement a durable queue, database schema for jobs, runner registration, general CI/build orchestration, or automatic revision detection during the repository browser milestone. Database and framework choices are still proposals.

## Parallel infrastructure work
Private operational details stay outside the public repository. Before real projects or external exposure: verify backups and restore, harden access, validate authenticated Lore connections and TLS, check Linux SDK compatibility and bound runner resource use.

## Later / not in current milestone
Review comments, broader Unreal asset/property support, visual graph rendering, multi-engine support, arbitrary builds and general CI orchestration. Full GitHub parity and hosted multi-tenant service are not goals for v1. Keep the standalone differ usable outside Lore.
