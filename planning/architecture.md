# LoreHub — Working architecture
Last reviewed: 2026-12-07 local · Merged baseline: `99d4540` (PR #29). No open PRs at inspection.

## Active architecture and scope — 2026-12-06

Preserve the current working topology, not every implementation detail:

```text
Browser -> LoreHub API -> SQLite jobs + filesystem reports
                  | -> Lore client -> Lore server (read-only browsing/discovery)
                  |
           claim / heartbeat / result
                  |
           local runner (default) OR optional second host -> Lore client
                  |
           isolated worker -> independent semantic differ
```

Main cb78ebc includes Stage 5 (#24) and checkpointed local automatic discovery (#25). PR #26 is UI-only with target Ubuntu pilot evidence: 5/5 jobs, 253 changed assets processed in 13–15 s, API browse latency 4–17 ms during the job, +550 MB worker RSS. Keep single-host default; no evidence-driven need for second host yet. Polling, checkpoint and queue remain API-owned; #25 report/merge inspected, not retrospectively source-reviewed. Ubuntu is the intended deployment platform; Windows is a development environment, not a promised deployment target. No enterprise availability or recovery SLA; ordinary retry and safe manual intervention are acceptable. One primary host, one runner; optional second machine without changing storage ownership. SQLite/file reports remain sufficient until real use demonstrates otherwise. No rewrite just because previous testing was excessive.

Preserve original Lore read-only access, correct immutable identities/baselines, explicit unsupported/partial results, durable API-owned jobs and fenced publication, safe replacement, bounded heavy work outside interactive requests, ordinary restart/retry, scoped credentials and private listeners. Before real use retain least privilege, authenticated Lore, protected UI/admin access, verified TLS on network-facing connections, host resource limits and backup/restore. Profile A remains sandbox-only; use separate service user/OS containment for operation.

Local automatic discovery is merged and pilot-tested as reported; optional remote processing comes after operational readiness. Reuse existing API, SDK and store. No HA, distributed DB/broker, generic CI, autoscaling, huge concurrency targets, speculative containment frameworks or exhaustive recovery for every theoretical failure. Tune using real workloads. Active roadmap/decisions supersede conflicting historical sequencing and validation gates, not safety contracts.

## Existing code boundaries
- `packages/core`: VCS-independent file changes, handlers and versioned commit report orchestration.
- `packages/uasset-diff`: independent Unreal package decoding, normalized snapshots, typed semantic events, text formatting and handler adapter.
- `packages/lore-client`: only package that calls the official Lore SDK; classifies changes and lazily retrieves revision content.
- `apps/cli`: entry points for standalone asset diffs and Lore commit reports.
- `packages/api-types` (merged): shared type-only browser API contract.
- `apps/api` (merged): Fastify read-only API, configured Lore targets, input checks, client-safe errors, repository identities, no-store responses, loopback bind/peer/Host enforcement.
- `apps/web` (merged PR #9): React/Vite UI over same-origin API; no direct SDK access. PR also adds bounded static build serving to the API.

Keep the dependency direction intact. The differ must not require Lore, a database, an editor, or network access. Core must not import a specific VCS or asset parser. Lore remains authoritative for repositories and source content.

## Current architecture — private read-only browser

```text
Browser -> minimal LoreHub API -> lore-client -> configured Lore server
```

- Only server-side code uses the SDK; the browser never accesses Lore directly or handles Lore credentials. The lore-client package remains the sole SDK wrapper. The API may use that package for interactive browsing; a future processing runner also uses it. Do not impose a runner-only SDK restriction on browsing.
- Start with repository discovery/configuration, branch listing, revision-pinned directory browsing, history and changed paths. Validate SDK capabilities and pagination; avoid N+1 lookups, full hydration and arbitrary client-supplied server URLs or instance paths.
- Separate metadata queries from heavy report generation. Commit detail may consume existing manually generated reports or later explicitly triggered, bounded subprocess results. Page requests must not block on large binary parsing.
- Current LoreBrowser uses server/repository-identity-keyed bare clones, serialized creation and a fail-closed directory lock; stale locks require manual recovery. Limits are provisional (8 running, 32 queued, 30 s deadline, 5 MiB blob, 5,000 tree entries). Timed-out native work retains resources until completion; shutdown drains it. Hard cancellation and Linux/authenticated operation remain open.
- HTTP is no-store. UI caching must distinguish mutable branch heads from pinned revision data; on identity mismatch, prevent mixed cached content and stale in-flight recovery. Merged PR #9 implements visit-scoped mutable metadata, pinned revision caching, conflict registry/route guards, epoch-fenced recovery and byte/name-bound download URLs. F011–F015 addressed in merged browser. F016/F017 resolved in merged PR #11; component tests committed there. Identity across reloads and bounded aggregate cache memory remain deferred.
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
Owner-approved browser stack (D010): Node.js, TypeScript, Fastify, React/Vite, Tailwind, TanStack Query, React Router, official Lore SDK. The PR #9 choice of Router 7 and web build Node >=22.12 was merged; specific owner confirmation of D017/D020 not independently recorded. Later persistence candidates (not approved): PostgreSQL/JSONB, Drizzle; Node runner and single-host Docker Compose remain later milestones. Keep dependencies minimal; do not introduce an independent broker or orchestration platform without a concrete need.

## Later API / persistence design questions
Repository identity across servers; canonical revision and base resolution; job lease/heartbeat contract; runner credential issuance and scope; report schema/version invalidation; discovery/reconciliation; file metadata and previews; data retention and migration. Produce a design and acceptance tests before broad implementation.

## Security and public demo
Enforce authentication and repository authorization, least privilege, verified TLS and tested backup/restore before using real data. Public mode should expose only explicitly designated content, never administrative APIs or private source data. Private deployment specifics are not part of this public planning branch.

## Semantic report milestone (PR #11 design and PR #12 generator merged; API open)
Manual CLI worker -> filesystem report envelope -> read-only API projection -> revision page. No database, queue, runner, automatic discovery, auth, or new parser. Text diffs on demand via existing blob endpoint. Revised design addresses F018–F025; SD-1–SD-8 and SD-10–SD-12 owner approval reported in PR #12 (SD-9 deferred). Reports are replaceable and use per-visit lookups; fresh repository ID resolution, pre-hydration limits, parent-owned worker directories, bounded reads and projection, coded diagnostics, and graph IDs are proposed. Implementation review gates remain. See reviews.md. Native memory and disk limits remain open, not solved by JS heap or post-write file checks.

Merged PR #12 implements generator only: parent-owned work directories, per-key locks, isolated worker, pre-read budgets, coded diagnostics and shared `packages/report-store` (owner acceptance reported in PR #13). F026–F029 resolved at source level in merged PR #12. Worker handles are unreferenced after failed termination, keys/segments checked at storage boundary, report metadata validated, and rename is the publication boundary. API in open PR #13; UI not implemented; native memory/disk, OS termination edge cases and target deployment gates remain open.

API review gate: use checked store paths, bounded descriptor reads and aggregate resource budgets; validate/project consumed fields, downgrade malformed outputs as designed, reconcile fresh repository identity and revision detail, avoid diagnostics/raw report exposure. Exit 4 now denotes operator intervention (publication may have occurred), owner acceptance reported in PR #13. Automated process/pipe ownership and crash durability remain operational follow-ups.

## PR #13 report API (open, first review)
PR #12 merged into main at `784e424`; owner acceptance of its decisions and authorization of step 2 reported in PR #13. PR #13 `66e697a` implements criteria 14–20: fresh repository identity, checked shared report store, descriptor reads, identity-aware single-flight and bounded cache, field-by-field projection and read/parse queue. API only, no parser at runtime or generation endpoint. Changes requested (F030/F031): untrusted status coercion and inherited handler-summary properties can throw instead of returning the defined response. Fix both and test the HTTP boundary. UI reconciliation of report repository ID, baseline and changed paths with revision detail remains step 3; no UI authorization implied. Measured event-loop pause and memory are implementer reports, not hard memory or latency guarantees. Private trusted sandbox only.

## PR #13 report API (second review)
Revised head `c711aa7`: F030/F031 resolved at source level; recommend merge for private sandbox. Shared handlerErrorSummary uses own-property lookup in both API and generator; invalid status diagnostics no longer coerce stored values. No architectural change. Step 3 remains separate and owner-authorized only; report identity/baseline/path reconciliation, visit-scoped refresh and bounded text diffs remain review gates. No public exposure or real data before operational gates.

## PR #14 revision page (open, first review)
PR #13 merged into main at `8a77088`; F030/F031 resolved. PR #14 `e4cf5d0` implements step 3: visit-entry report queries, independent authoritative revision paths, repository-ID and first-parent reconciliation, per-file outcome labels, lazy semantic events and on-demand text diffs via the existing two blob queries. No new dependencies or API/core/generator/SDK boundary changes. F032: reload announcement currently derives generation from raw available lookups even when reconciled state is invalid (wrong base); make it use reconciled usable generations and test transitions. No merge recommendation until correction. Cooperative time/size limits are not hard process or page-wide resource limits; browser main-thread/rendering and aggregate retained data remain follow-ups. Private sandbox only.

## PR #14 revision page (second review)
Revised head `c0b4f47`: reload compares reconciled usable generations, suppresses messaging for wrong-repository response, keeps existing conflict and stale-result behavior. F032 resolved at source level. Hunk coalescing counts budget work and completed diff output checks deadline before return; early identical/binary/oversize paths still return directly. Time remains cooperative and rendering/aggregate page memory are not bounded. No API/core/SDK or dependency change. Recommend merge for private sandbox only; no next milestone authorization.

## PR #14 merged; next architecture proposal
PR #14 merged as `2771a3b`; manual CLI → filesystem report → read-only API → revision page pipeline is in main. No database, automated generation, discovery or runner protocol implemented. Proposed next PR: measure missing workload/resource evidence, then document minimal durable job lifecycle, worker/API trust boundary, artifact publication and failure recovery, single-host default and optional remote worker. Compare persistence choices and migration from existing report store; no new runtime dependency, schema or endpoint authorized by this record. Keep native work off browser request path and SDK inside lore-client.

## PR #15 — durable processing proposal (first review)
Main remains `2771a3b`; open PR #15 head `2c6d1d6` is measurement/design only. Recommend SQLite job metadata + existing filesystem report store, API-mediated remote workers, independent worker processes and optional single-host runner. Changes requested before design acceptance: F033 deterministic state/lease/cancel/retry/idempotency semantics; F034 crash-safe fenced publication/recovery and CLI coexistence; F035 bounded aggregate upload/publication work in the API; F036 real local/remote credential, OS identity, admin transport and Compose TLS boundaries; F037 preserve measurement workdir ownership on failures; F038 polling through publishing and failed replacement semantics. No implementation or PD decisions approved. Stage 1 Windows cleanup and null-stderr defects should be corrected first after owner authorization; retain source-level fail-closed guarantees. Target Linux, authentication, TLS and real large assets remain unverified.

## PR #15 second review
Revised head `3f57013`; main unchanged `2771a3b`. Design direction retained, F036/F038 resolved at design level; F033/F034/F035/F037 partially resolved. Remaining gates: define counters as retry allowances vs outcomes; invalidate restored active leases and resolve published-report/blocked-lock precedence; reserve per-attempt upload through validation/commit or use immutable exclusive spool ownership and account for all bytes; preserve the worker probe directory on uncertain termination. No production implementation, approval or deployment. New publisher thread and admission limits, atomic locks and isolation profiles remain proposals.

## PR #15 third review
Head `53bb766`, main unchanged `2771a3b`. Recommend merge of design/measurement PR after narrow documentation corrections, no further full design review required for those corrections. F033–F038 substantively addressed at design/source level. Counters count outcomes (14 claims maximum); startup invalidates old running leases, valid report takes precedence over unsafe lock removal; attempt reservations and exclusive per-request spool, byte accounting and T28; both measurement directories kept and benchmark waits for thread exit. Remaining contract clarifications: R1 preflight before R0 mutations, cancellation/expiry precedence on startup; specific retryable result_in_progress 409 exception to generic discard; reserve downstream capacity at admission and API owns spool after T6 regardless of disconnect. Carry into stage 2/4 tests. No implementation approval or deployment implied.

## PR #15 final verification
Head `6f2d833`, main `2771a3b`. Final documentation-only correction verified: read-only R1 precedes R0; R0 preserves committed cancellation, then applies expiry, then interrupts still-valid running attempts; coded retryable 409; atomic admission reservation of receiving/downstream slots and bytes; spool ownership transferred at T6 with no await, disconnect independent after complete body. F033–F038 resolved at design/source level. Recommend merge design/measurement PR; no runtime implementation or deployment authorization.

## PR #15 merged; PR #16 Stage 1 (open)
Main `332f4ae` contains the approved-design proposal and measurement sources. Open PR #16 `fd0dfe9` extracts `produceEnvelope` (worker lifecycle, validation, sanitization, bytes and worker ownership result) from CLI `generateReport` (store, lock, publish and cleanup), adds worker allow-list and stdio pipes, makes clone removal best effort. No scheduler, SQLite, runner or API implementation. Retain split; F039 output forwarding must remain bounded even under slow/blocked stderr, F040 asynchronous callback errors must not escape lifecycle/timeout, F041 best-effort removal must not let diagnostic callback replace the original error. Same-OS-user worker remains sandbox only; Windows env exception and print-mode caveats disclosed. Existing deployment and later stage gates remain separate.

## PR #16 second review
Head `e06396f` retains split and ownership. Adds 32 KiB cap, skips pending async stderr writes, tracks dropped bytes, disables forwarding on dispose, catches sink errors, races startup hook against outcome, guards Lore diagnostic logger. F040/F041 resolved for intended callback cases. F039 partial: cap bounds output volume but does not guarantee parent liveness when stderr has less free capacity; synchronous Windows writes can block and queued POSIX writes can keep parent alive. Prefer simple safe default (e.g. drain/drop worker output when external sink cannot be safely written), or bounded independent logging; keep future runner log-ring design separate. Existing limitations and gates unchanged.

## PR #16 third review
Head `83a088b` implements fd classification using isatty/fstat without initializing process.stderr, defaults to drain/drop for pipes, sockets, nonterminal devices and unknown destinations, retains capped forwarding for terminal/file or trusted caller sink. First-wins outcome and late sink failure diagnostics documented. No minimum pipe size assumed. F039 resolved in scoped default worker-output policy; F040/F041 remain resolved. Parent operator output and blocking terminal/file I/O remain limitations, Windows shared-pipe spawn/console stall disclosed. Runner's future bounded log ring and nonblocking lifecycle remain separate. Recommend merge Stage 1; no schema, store, lock or later-stage expansion.

## PR #16 merged; PR #17 Stage P (open, 2026-12-04 local)
Main `7b6ad78` contains Stage 1 and F039–F041 corrections. PR #17 `c4b4243` introduces lazy per-revision storage/tree reuse for size metadata only, within lore-client; browsing retains withRevisionTree. Failed initialization is retried; resolve/node-info failures retire the entry and the last user releases it; missing paths and file/hash validation errors do not retire it. Awaited idempotent close drains in-flight lookups, attempts tree then storage release, then removes the clone. Both CLI callers await it. Core's existing sequential size and content processing, report schema, producer/publication boundary and trust model are unchanged. Under concurrent failures a retired in-use tree can coexist with a replacement: one cached active entry per revision, not a global hard handle bound; native concurrent behavior is not established by fake-session tests. No new dependencies or scheduler/SQLite/API/runner work. Recommend merge conditional on owner acceptance of P1–P5 and Windows performance exception; no later implementation authorization.

## PR #17 merged; PR #18 Stage 2 first review (2026-12-05 local)
Main `b15de55` contains Stage P. PR #18 `6f12205` adds pure jobs package with key, lifecycle, counters, expiry, token hashing, receipt classification, recovery decisions and synchronous in-memory JobStore. No application callers or external runtime dependencies; node:crypto is a built-in. Preserve one transition implementation and synchronous commit. F043: running interruption belongs exclusively to R0, or must honor committed cancellation; current generic apply(interrupted) bypasses it. F044: current startup commits R0 and R2 before returning disk actions; durable adapter would lose generation ownership if killed before cleanup. Keep R1 read-only, R0 separate, and R2 plan/actions/commit fenced per publishing generation; actual I/O remains Stage 4. On restart after cleanup but before outcome commit, rerun from disk while job remains publishing. No removal of unknown owners; fail closed on cleanup failure and preserve valid report precedence. Clarify read-only result admission (I3) separately from T6/T28 commit; keep reservation on main thread. Stage 3 should parameterize in-memory tests over both stores; do not implement SQLite until owner authorization.

## PR #18 second review — recovery and admission contracts
Head `122f2d8`: direct interrupted event restricted to publishing; R0 alone interrupts running and respects cancel/expiry. Result admission separated into read-only admitResult, projecting expiry and cancellation without committing history/state; T6/T28 and heartbeat/failure retain their transactional guards. History separates callerRunnerId from affected attempt/runner. Recovery beginStartup runs R1 before R0, commits only R0 and returns per-job R2 plans; remove owned temporary before lock when both present, then completeRecovery verifies job/attempt/generation and exact ordered actions before committing. The trusted Stage 4 caller must serialize recovery with publisher completion, enforce ownership at actual removal, stop on noncommitted completion, keep listeners closed until recovery/reconciliation complete. Real filesystem deletion durability (directory metadata sync or equivalent fail-closed protocol on unsupported filesystems), concurrent CLI changes/reconciliation and PD-15 lock staging-file cleanup remain Stage 4 work; mock convergence assumes no unrelated filesystem changes. Preserve pure lifecycle and synchronous SQLite contract; no schema or later-stage work in this revision.

## PR #19 — Stage 3 review (2026-12-05)
Stage 2 is merged at main `8ee84de`. PR #19 `f6cd4b2` is Stage 3 only: separate synchronous SQLite adapter, BEGIN IMMEDIATE, shared lifecycle and claim logic, CAS, STRICT schema, WAL/FULL, migrations and backup CLI. Keep architecture; resolve F046–F049. No API/runner/web integration or Stage 4 authorization.

## PR #19 — Second review (2026-12-05)
PR #19 revised head `5d40ca1`; main remains `8ee84de`. Scope and synchronous shared lifecycle boundary unchanged. Backup now exclusively creates private 0600 temporary file, uses hard-link commit point, reports post-publication problems and durability; F046 and normal F047 paths resolved. F050: publish must bind to verified file in a trusted directory/private staging boundary. F048 preflight exact schema comparison still has SQL LIKE wildcard bypass. F049 controlled paired races accepted. No Stage 4 authorization.

## PR #19 — Third review (2026-12-05)
PR #19 revised head `d094d0c`; main still `8ee84de`. Recommend merge Stage 3, all F046–F050 resolved at source/test level within explicit trust boundary. Exact statistics-table allowlist, exclusive private staging 0700/file 0600, held file descriptor, pre/post-link inode checks, no-overwrite and published-with-problems semantics retained. Backup destination and ancestor path resolution must be trusted; local stable-inode hard-link filesystem, Windows ACL inherited. Trusted principal can still swap during path-based link; detected, exit 1, leave names for operator. No hostile filesystem sandbox. No API/runner integration yet; actual recovery, reconciliation, admission, publisher and listeners remain Stage 4.

## PR #19 merge reconciliation and PR #20 — Stage 3.5 review (2026-12-05)
Stage 3 SQLite adapter merged (`b4bfefe`); prior trust/durability and Stage 4 requirements unchanged. Stage 3.5 PR #20 changes only pinned official SDK, remote branch-list flag, tests and docs. F051: `browse.ts` uses branchList for list and resolve; `Files.tsx` consumes `/branches` latestRevision directly, not resolve endpoint. Default 0.15 server window makes both potentially stale. Preserve current visit-scoped hash pinning; recommend owner-approved `[feature] branch_list_share_window_millis = 0` support boundary for 0.15, not changing only resolveBranch or claiming all default servers meet freshness. Zero still shares in-flight reads; sequential test is not proof of linearizable concurrent pushes. Instance-free graph/tree/content reads reported on 0.14/0.15 servers, but history/parents, diff/moves, and repository info still require instances in tested paths. Keep mirrors, per-job clone, process ownership, tree reuse, SQLite and report keys; no architecture rewrite. Native fragment budgets/noBlock/server cancellation are not hard process limits or cancellation. Keep process-exit-based worker cleanup. Future optimization separately justified and approved; no Stage 4 authorization.

## PR #20 — Owner direction: follow Lore 0.15 (2026-12-05)
F051 revised direction: separate branch enumeration (potentially cached upstream, for selector/discovery) from resolving the selected branch to a current immutable hash. Implement fresh single-branch remote lookup through the centralized SDK adapter, evaluating branchInfo(remote/latestRemote) vs revisionGraphBranchResolve for exact semantics, ownership and error mapping. Reuse existing /resolve endpoint and identity-aware visit-scoped client query; Files page derives requested/default branch name then resolves independently of the branch list, never uses list latestRevision as authoritative current head. Explicit refresh must re-resolve; pinned routes stay pinned. A stale/empty list alone must not prove selected branch absent; handle new/missing/archived/empty branches deliberately and preserve documented behavior and repository ID/epoch guards across all requests. No N+1 lookup of every listed branch, no sleeps/TTL workaround, no mirror rewrite. Preserve branch list API shape where practical, document its freshness semantics; no claim of linearizability under concurrent writes.

## PR #20 — Second review (2026-12-05)
F051 option B implemented at `62dd2ee`: SDK revisionGraphBranchResolve(remote) on storage handle of existing identity-keyed mirror; close in finally, mark suspect on close error, code 87 rechecks repository mapping and retries only changed id. API /resolve returns canonical name/hash/repository id; branch_empty 404 for zero head. Files branch view uses visit-keyed resolve query, list only selector, refresh resolves selected branch and refreshes list, pinned links/identity registry retained. No per-branch enumeration resolution or mirror rewrite. F052: remove authoritative inference from empty cached list and preserve missing-branch retry/default navigation. Keep graph API and existing clone approach; no new infrastructure.

## PR #20 — Third review (2026-12-05)
F052 correction at `5bad6ef`: branch_not_found UI no longer reads cached enumeration to infer repository emptiness; always offers explicit retry and offers default navigation if a branch was explicitly named. Frozen-empty-list regression verifies recovery and pinned file link without re-fetching enumeration. Existing graph resolve/identity/visit/query/mirror boundaries unchanged from `62dd2ee`. Recommend merge; no additional architecture change. Target Linux measurements and resource boundaries remain necessary before operational rollout. Stage 4 and later implementation separately authorized.

## PR #20 merge reconciliation and next assignment proposal (2026-12-05)
Stage 3.5 merged at `a63e925`. Planning branch is docs-only at its tip; source of implementation design/code remains main and feature PRs, planning paths unchanged. Next recommended 4a scope: separate loopback runner/admin listeners and authenticated admin CLI, synchronous job store lifecycle, bounded admission/streaming spool, single publisher thread, generation-fenced publication, atomic KeyLock, actual filesystem startup recovery/reconciliation and scripted fake runner. Retain existing report envelope/key/lookup and CLI coexistence. Stage 4b owns real apps/runner, profile A supervision and remaining runner-side/profile B verification. R1 before R0, ordered owned cleanup then fenced R2, no listeners before recovery/reconciliation; do not treat mock/DB tests as filesystem proof. No remote listeners/deployment, UI status, discovery or production upgrade.

## Owner scope clarification — automatic semantic diffs, optional second machine (2026-12-05)
Owner target: one default self-hosted LoreHub installation with a bounded local semantic-diff worker; optional separate processing host using the same fixed-purpose report protocol. Recommend explicit local/remote configuration; do not silently start expensive local work when the remote runner is unavailable. Queue safely while unavailable, resume on reconnection; no automatic local failover required. Discover new revisions automatically, using supported upstream notification if verified appropriate or a simple bounded polling mechanism; deduplicate by existing report/job identity, preserve repository ID checks. Avoid arbitrary code execution or generic task abstraction. One API owns persistence and publication. Remote transport authentication/TLS, resource bounds, network interruption recovery and responsive browsing remain necessary; optional packaging/Compose conveniences can be deferred. Measure mixed load, including remaining API validation/reads and shared Lore/network load; offloading is not proof of zero website impact.

## PR #21 — Stage 4a architecture review
Retain separate loopback browser/runner/admin listeners, API-only synchronous SQLite transitions, bounded result spool, single publisher thread, shared report store/CLI and actual startup reconciliation. F053–F057 are implementation corrections within this design; do not move to remote or actual runner until 4a re-reviewed and owner authorizes 4b. Publication cleanup must not downgrade a completed rename or lose recovery ownership; R1/R2 require complete generation-specific observations. Bound idle waiters, recheck revocation before long-poll claim, serialize spool lifecycle with stream completion. Preserve I10 same-bytes transient resend and prior target-hardware/secure deployment gates.

## PR #21 — Second architecture review (2026-12-06)

No architecture expansion. Outcome/cleanup separation, exact path observation, waiter disposal, revocation recheck and captured reconciliation fence are appropriate. R2 must gate transition on successful relevant directory durability barrier independently of presence-based removal action list; failure leaves job publishing (even when list empty), retaining generation ownership, without touching foreign files. Retain report-rename warning and Windows fail-closed contract. Upload receipt boundary must distinguish HTTP parser completion from application-counted bytes and digest under backpressure; preserve writer-close ownership and bounded streaming, do not buffer whole envelopes to address ambiguity. Owner acceptance required if receipt contract is narrowed. No merge or later-stage authorization.

## PR #21 — Third architecture review (2026-12-06)

Accept R2 mandatory barrier and exact synced evidence in both job stores; key then locks for nonpublished plans, locks only for valid G, preserving report-rename warning. No new infrastructure. Accept proposed application receipt boundary for bounded streaming subject to owner decision: stream ended or all declared bytes counted, then exact length/digest/validation; parser-complete unread data lost on disconnect remains an uncommitted incomplete upload, safe same-bytes I10 resend. No whole-envelope buffering, undocumented Node stream reads or automatic stuck recovery required. Existing single API lifecycle owner, local/optional remote design and stage boundaries unchanged.

## PR #22/#23 — Decision recommendations (2026-12-06)

PR #21 merged, reviewed tree identical; implementer reports owner acceptance of decision 30/4b assignment. Recommend #22 docs-only merge first, retain canonical design header general proposed status (specific amendments explicit). For #23 recommend producer reuse, persistent scoped supervised token, standalone profile B and private API directories, one-job runner, backoff/held exits, no progress until Stage5, no release protocol yet; other decisions subject to owner acceptance and F058–F062 corrections. Do not silently narrow §7 hard attempt wall clock or claim forced process-tree termination without evidence. PD-10 2 GiB per-job download budget unimplemented (decision 16) requires explicit deferral if owner accepts; recommend before target performance/remote gate. A35.4 Windows three-runner +25% p50 measured, no threshold change; development-only exception is a recommendation, not approval. No later stage authorized.

## PR #23 — Second architecture review (2026-12-06)

Accept attempt-scoped signals, conservative non-revivable lease, claim-send monotonic deadline with only bounded failure receipt after deadline, strict work-owner records, spawn settlement and bounded output. Preserve API ownership and application receipt (a fully received upload may finish even if runner stops). Forced stop must distinguish known exit from unknown evidence and retain previously observed owned identities; do not signal unrelated/reused identities. Explicit held/unverified fallback is acceptable when tree cannot be verified, no automatic work-root removal. Profile A remains sandbox-only, not robust containment; systemd cgroup Profile B recommended on target Linux. No architecture expansion, generic workloads or later stage authorization.

## PR #23 — Third architecture review (2026-12-06)

Accept F060 best-effort forced-stop verification for Profile A private sandbox: retained observed identities, three-way observations, stopped-state confirmation and bounded iterative discovery, signal error accounting, held on uncertainty, Windows successful taskkill plus runner exit, parent pipe closure on held, no automatic lock removal. Not atomic process containment: prior escaped children and read-to-signal races remain disclosed; use Profile B separate user/systemd cgroup for operational Linux. No generalized containment framework or new services required. F057 application receipt/definitive rejection clarification preserves API ownership and conservative lease. All prior Stage 4b architecture corrections accepted; no later-stage authorization.

## PR #29 — Semantic differ follow-up (2026-12-06)
Main 6dcd66b includes merged pilot #26 (2295905), UI fixes #27 (1e8d675) and Primer/tree #28 (6dcd66b). #29 head 980aca0 is confined to differ and docs; no topology, API ownership or runner change. FText custom-version gate and unsupported status fit existing boundaries. Preserve GUID identity and explicit uncertainty in class defaults; F069–F071 require local corrections. No new infrastructure or operational authorization.

## PR #29 — Second review (2026-12-07)
Head e0f1b93 resolves GUID-based own default identity, array lifecycle wording and unknown boolean inference (F069–F071). No topology or protocol change. F072: direct diffEntries call bypasses root failed-object guard for CDO defaults; restore existing fail-closed behavior locally. No architecture expansion.

## PR #29 — Final review (2026-12-07)
Head 7f6f2ff restores the root failed-CDO guard before direct diffEntries invocation. F069–F072 resolved at source/test level; recommend owner merge. No architecture or protocol changes. Next proposed work is item 4 minimal operational readiness on existing single-host topology; optional remote host remains later. Preserve API ownership, read-only Lore and safe publication; no operational authorization inferred.

## Branch/ref navigation proposal (2026-12-07)
PR #29 merged as 99d4540; tree identical to reviewed 7f6f2ff. Proposed item 3a is web-only: explicit branch versus pinned ref, known non-head banner, branch-head Commits entry, immutable head/cursor pagination. Preserve deliberate pinned routes and repository/revision validation. Branch provenance is context, not a license to silently change snapshot identity; do not invent branch context or head. Reuse /resolve and existing branch Files behavior; report insufficiency before API scope expansion. No topology/store/runner/report change. See roadmap item 3a.

## Item 4 — Managed identity and repository authorization (2026-12-07)
Owner approves preferred Cloudflare Tunnel/Access + Google login and repository-level authorization direction; see roadmap item 4 for exact scope and minimum acceptance. Browser -> managed ingress -> API verified principal -> repository authorization -> existing Lore read-only client/store. Keep private origin, verify signed issuer/audience/expiry/signature, fail closed in operational mode. SQLite principal/grants keyed by verified issuer+subject and stable repository identity; private default, explicit read grants, separate trusted administrator, optional authenticated community read-only sample visibility default off. Enforce every API access including cached/blob/report/job paths, filter listings, avoid metadata leaks; separate runner/Lore credentials. No custom identity/password system, new database, generic multi-tenant platform, or public exposure authorization. Preserve existing containment, TLS, backup/restore and PD-10 gates. In-flight item 4 work should be reconciled, not restarted; split access-control follow-up if necessary. Item 3a follows item 4.

## PR #30 operational foundation — open, reviewed 2026-12-07

At 470c9fc, existing API-owned SQLite queue, filesystem report store, fenced publication and read-only Lore source remain unchanged. Adds PD-10 metadata-based pre-read 2GiB budget per report/job, read-only service JWT over lores:// (or local sandbox loopback), separate runner OS user/systemd cgroups, temporary loopback public-key issuer and online backup/offline restore. Scheme is part of server identity, pilot migration regenerates reports under new key. Single host/profile B remains default; all LoreHub listeners loopback, SSH forwarding interim only; no per-person authorization. Review F073–F076 open (credential diagnostic secrecy, initial credential file mode, restore ownership/staging, test-fault operational guard). These are not merged or reviewer-runtime-verified. Managed ingress and API-side identity/grants follow-up under D031 remains mandatory before real team use; no new broker, remote runner, public exposure or architecture change authorized.
