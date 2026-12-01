# LoreHub — Living roadmap
Last reviewed: 2026-11-30 · Code baseline: `bf56cf1` on main.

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

## Current milestone — One persisted report through a remote runner
Before implementation, approve the API, job lifecycle, storage and runner trust boundary (see architecture.md). Scope:
1. Register/configure a single trusted test repository.
2. Accept an explicit revision-processing request.
3. Persist a durable job; a runner claims it using an authenticated API.
4. Runner retrieves the specified revision and processes files with existing packages.
5. Persist the versioned commit report; expose it via a read endpoint.
6. Verify end to end on the test environment, including a failed asset and interrupted runner.

Acceptance: immutable revision identity, idempotent requests/results, bounded work, recoverable job leases, clear status, no repeated parsing on reads. No broad CI/build system or multi-tenant hosting. Database/framework choices are still proposals until approved.

## Subsequent milestones (order subject to owner approval)
- Minimal repository/history browser and commit page showing cached Blueprint events and file statuses.
- Automatic revision discovery, deduplication, backfill and reconciliation.
- Text diff handler; added/removed asset metadata and thumbnails; image/audio previews and a few lint rules.
- Basic accounts and authorization; public read-only demo with intentionally public test content.
- Single-host Docker Compose deployment with optional remote runner, documentation and recovery tests.
- Release v1 with documented supported formats, known limits and a reproducible example.

## Parallel infrastructure work
Private operational details stay outside the public repository. Before real projects or external exposure: verify backups and restore, harden access, validate authenticated Lore connections and TLS, check Linux SDK compatibility and bound runner resource use.

## Later / not in current milestone
Review comments, broader Unreal asset/property support, visual graph rendering, multi-engine support, arbitrary builds and general CI orchestration. Full GitHub parity and hosted multi-tenant service are not goals for v1. Keep the standalone differ usable outside Lore.
