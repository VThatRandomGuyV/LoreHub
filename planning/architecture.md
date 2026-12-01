# LoreHub — Working architecture
Last reviewed: 2026-11-30 · Status: foundation accepted; product-first sequencing accepted; application design proposed.

## Existing code boundaries
- `packages/core`: VCS-independent file changes, handlers and versioned commit report orchestration.
- `packages/uasset-diff`: independent Unreal package decoding, normalized snapshots, typed semantic events, text formatting and handler adapter.
- `packages/lore-client`: only package that calls the official Lore SDK; classifies changes and lazily retrieves revision content.
- `apps/cli`: entry points for standalone asset diffs and Lore commit reports.

Keep the dependency direction intact. The differ must not require Lore, a database, an editor, or network access. Core must not import a specific VCS or asset parser. Lore remains authoritative for repositories and source content.

## Near-term architecture — private read-only browser

```text
Browser -> minimal LoreHub API -> lore-client -> configured Lore server
```

- Only server-side code uses the SDK; the browser never accesses Lore directly or handles Lore credentials. The lore-client package remains the sole SDK wrapper. The API may use that package for interactive browsing; a future processing runner also uses it. Do not impose a runner-only SDK restriction on browsing.
- Start with repository discovery/configuration, branch listing, revision-pinned directory browsing, history and changed paths. Validate SDK capabilities and pagination; avoid N+1 lookups, full hydration and arbitrary client-supplied server URLs or instance paths.
- Separate metadata queries from heavy report generation. Commit detail may consume existing manually generated reports or later explicitly triggered, bounded subprocess results. Page requests must not block on large binary parsing.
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

## Stack candidates (not approved)
Fastify + TypeScript API; PostgreSQL (JSONB reports and durable queue); Drizzle; Node.js runner; React + Vite UI; Docker Compose. Keep dependencies minimal; do not introduce an independent broker or orchestration platform without a concrete need. Choose stack with owner before implementation.

## Later API / persistence design questions
Repository identity across servers; canonical revision and base resolution; job lease/heartbeat contract; runner credential issuance and scope; report schema/version invalidation; discovery/reconciliation; file metadata and previews; data retention and migration. Produce a design and acceptance tests before broad implementation.

## Security and public demo
Enforce authentication and repository authorization, least privilege, verified TLS and tested backup/restore before using real data. Public mode should expose only explicitly designated content, never administrative APIs or private source data. Private deployment specifics are not part of this public planning branch.
