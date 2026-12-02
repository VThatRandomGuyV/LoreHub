# LoreHub — Working architecture
Last reviewed: 2026-12-01 · Merged baseline: `08bab8b` (PR #10, governance only); application baseline `f554572`; browser UI second-reviewed at PR #9 `96316dd`, merge recommended; still open. Product-first sequencing and browser stack accepted; later report pipeline deferred.

## Existing code boundaries
- `packages/core`: VCS-independent file changes, handlers and versioned commit report orchestration.
- `packages/uasset-diff`: independent Unreal package decoding, normalized snapshots, typed semantic events, text formatting and handler adapter.
- `packages/lore-client`: only package that calls the official Lore SDK; classifies changes and lazily retrieves revision content.
- `apps/cli`: entry points for standalone asset diffs and Lore commit reports.
- `packages/api-types` (merged): shared type-only browser API contract.
- `apps/api` (merged): Fastify read-only API, configured Lore targets, input checks, client-safe errors, repository identities, no-store responses, loopback bind/peer/Host enforcement.
- `apps/web` (PR #9, not merged): React/Vite UI over same-origin API; no direct SDK access. PR also adds bounded static build serving to the API.

Keep the dependency direction intact. The differ must not require Lore, a database, an editor, or network access. Core must not import a specific VCS or asset parser. Lore remains authoritative for repositories and source content.

## Current architecture — private read-only browser

```text
Browser -> minimal LoreHub API -> lore-client -> configured Lore server
```

- Only server-side code uses the SDK; the browser never accesses Lore directly or handles Lore credentials. The lore-client package remains the sole SDK wrapper. The API may use that package for interactive browsing; a future processing runner also uses it. Do not impose a runner-only SDK restriction on browsing.
- Start with repository discovery/configuration, branch listing, revision-pinned directory browsing, history and changed paths. Validate SDK capabilities and pagination; avoid N+1 lookups, full hydration and arbitrary client-supplied server URLs or instance paths.
- Separate metadata queries from heavy report generation. Commit detail may consume existing manually generated reports or later explicitly triggered, bounded subprocess results. Page requests must not block on large binary parsing.
- Current LoreBrowser uses server/repository-identity-keyed bare clones, serialized creation and a fail-closed directory lock; stale locks require manual recovery. Limits are provisional (8 running, 32 queued, 30 s deadline, 5 MiB blob, 5,000 tree entries). Timed-out native work retains resources until completion; shutdown drains it. Hard cancellation and Linux/authenticated operation remain open.
- HTTP is no-store. UI caching must distinguish mutable branch heads from pinned revision data; on identity mismatch, prevent mixed cached content and stale in-flight recovery. PR #9 revised head implements visit-scoped mutable metadata, pinned revision caching, conflict registry/route guards, epoch-fenced recovery and byte/name-bound download URLs. Reviewer considers F011–F013 resolved; not merged. Identity across reloads and bounded aggregate cache memory remain deferred.
- Do not add a database or distributed job protocol merely to support this read-only prototype. Measure actual access patterns first. Keep interfaces narrow and test against the real sandbox server.
- Keep deployment private and trusted; no public access or real project data before security gates.

## Proposed later application topology
```text
Browser -> LoreHub API -> persistent metadata, jobs and reports
                 ^
                 | authenticated claim / heartbeat / result
                 |
            Remote runner -> Lore server (read-oriented access)
                 |
             file handlers
```
One primary host serves Lore and the web/API/database; an optional separate worker host executes bounded background processing. Default installation should also work on one host with Docker Compose. Do not require a separate worker machine. No private host details are recorded here.

## Deferred report pipeline design
- API owns repository configuration, immutable job identity, leases, report persistence and authorization.
- Worker polls/claims through the API, not by direct database access; downloads only required content and submits a result.
- Cache reports by server/repository identity, immutable revision/base and processing configuration/version. Resolve mutable revision specifiers before using them as durable cache keys.
- Distinguish job execution status from report status and per-file semantic coverage. Unsupported does not mean unchanged; partial is not equivalent to failure.
- At-least-once execution with idempotent completion; lease ownership token prevents a stale runner overwriting a newer result. Define retry limits, expiry, cancellation and recovery before implementation.
- Store versioned reports as JSON initially, with relational metadata for lookup and lifecycle if a relational DB is selected.
- Keep credentials, local paths and raw diagnostic secrets out of public reports. Restrict repository targets to configured/authorized servers; never let untrusted clients request arbitrary network addresses or local instances.
- Limit asset size, temp storage, memory, duration and concurrency. Enforce hard limits in a terminable process/container; don't rely on a Promise timeout to stop native calls.
- No arbitrary build execution in the initial runner; treat asset bytes as untrusted input.

## Stack
Owner-approved browser stack (D010): Node.js, TypeScript, Fastify, React/Vite, Tailwind, TanStack Query, React Router, official Lore SDK. The PR #9 choice of Router 7 and web build Node >=22.12 is recommended, pending owner confirmation. Later persistence candidates (not approved): PostgreSQL/JSONB, Drizzle; Node runner and single-host Docker Compose remain later milestones. Keep dependencies minimal; do not introduce an independent broker or orchestration platform without a concrete need.

## Later API / persistence design questions
Repository identity across servers; canonical revision and base resolution; job lease/heartbeat contract; runner credential issuance and scope; report schema/version invalidation; discovery/reconciliation; file metadata and previews; data retention and migration. Produce a design and acceptance tests before broad implementation.

## Security and public demo
Enforce authentication and repository authorization, least privilege, verified TLS and tested backup/restore before using real data. Public mode should expose only explicitly designated content, never administrative APIs or private source data. Private deployment specifics are not part of this public planning branch.
