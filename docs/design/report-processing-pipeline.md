# Proposal: durable report processing and optional remote runners

Status: **Proposed, not approved.** Design only: nothing here is implemented,
and no choice below is approved by being written down. Baseline: main
`2771a3b` (PR #14). Evidence: [report-processing-measurements.md](report-processing-measurements.md)
(cited as **M§n**). Decisions for the owner are **PD-n** (section 19).

This proposal takes over from the November 2026 draft of a report pipeline,
which was paused and never committed. Its lifecycle, lease and token rules are
carried over. Its assumptions that the API never loads the SDK (superseded by
D014) and that reports live in a database are dropped.

## 1. Goal and scope

Reports are made today only by an operator running `lorehub-lore report
--store` by hand (SD-1). The goal: a revision's report is made in the
background, durably, by a runner on the LoreHub host or on another machine,
and the revision page shows the result and what is happening.

In scope for this design:

- durable jobs: identity, lifecycle, claiming, leases, retries, cancellation,
  recovery, idempotency, stale-worker fencing;
- runners: process model, resource limits, cleanup, registration, credentials;
- publication into the existing report store;
- status and progress on the revision page;
- persistence choice; deployment shapes; trust boundaries;
- the later automatic discovery, backfill and reconciliation (outline only);
- a staged implementation plan (section 18).

Not in scope, now or in the first stages: arbitrary build execution, new file
handlers, accounts and user authorization (a separate roadmap milestone),
public exposure, Kubernetes or any hosted service, a message broker. The
first stages also leave out automatic discovery and remote runners: one
durable job end to end on one machine comes first (stage 4).

**Invariant.** No browser-facing request does heavy work. A request may insert
or read a job row and make the bounded Lore metadata calls the browser already
makes. Cloning for a report, downloading content and parsing assets happen
only in a runner's worker process.

## 2. What exists, and what is reused

| Component (main) | Reused how |
|---|---|
| `packages/core`: `buildCommitReport` with budgets, coded outcomes (SD-11) | As is. Stage 5 adds one optional progress callback (additive, like SD-11). |
| `packages/uasset-diff` and its handler | As is, only inside the worker. |
| `packages/lore-client`: `openRevision` (bare clone into a caller-owned directory, identity checks, `size()` pre-check, post-write check) | As is, plus the stage 1 cleanup fix (M§7). Stage P may reuse one revision tree per side for `size()` (M§4, finding 1). |
| `packages/lore-client`: `LoreBrowser` | The API keeps using it for browsing and, later, for discovery and for resolving a job's base at enqueue time. |
| `packages/report-store`: key, layout, trust checks, bounded read, `KeyLock`, `publishReport`, validation (section 7.3) | **The publication path, unchanged.** The API publishes runner results with the same functions the CLI uses. Layout and envelope stay `lorehub.stored-report/v1`. |
| `apps/cli/src/report/generate.ts` (parent: work directory, worker fork, tree kill, wait for exit, bounded read, validation, sanitization, forbidden strings, publication, cleanup) and `worker.ts` | **Split, not rewritten** (stage 1): "produce a sanitized envelope" becomes a function the runner calls; "publish" stays with whoever owns the store. The CLI composes both and behaves as today. |
| `apps/api`: report lookup, projection, budgets, loopback listener | As is. The lookup gains an optional processing status (additive, stage 5). |
| `apps/web`: report panel, reconciliation, per-visit refresh | As is; stage 5 shows processing status. |
| `scripts/measure/*` (this PR) | Repeatable evidence for later stages. |

New units, in later stages: `packages/jobs` (pure lifecycle rules),
a SQLite job store, a runner listener in `apps/api`, and `apps/runner`.

## 3. Requirements taken from the measurements

| # | Measured (M§) | Consequence for the design |
|---|---|---|
| W1 | A real 9-file job takes 0.55–0.9 s; a synthetic 894-file job with 204 compared assets takes 16–19 s; a trivial one about 0.5 s (M§4) | Jobs are seconds to minutes. A lease of 60 s with heartbeats is enough; a wall clock of 10 min (existing) bounds the rest. |
| W2 | A bare clone is 2.5 KB and 46–87 ms whatever the repository size; Lore keeps no fetched content in it (M§4, finding 2) | A fresh clone per job stays (no clone cache, no cross-job state). Clone reuse is not worth its risk. |
| W3 | 56% of a large job is the per-file `size()` pre-check (M§4, finding 1) | The first optimization is one revision tree per side (stage P), not caching clones or reports. |
| W4 | Worker JS heap ≤ 17 MiB everywhere; peak RSS 109–300 MiB (Windows), 221–234 MiB small job (Linux); grows with the compared file size (M§4, finding 3) | `--max-old-space-size` is not the memory bound. A hard bound needs an OS limit around the worker (section 11). One job per runner by default. |
| W5 | Deleting the clone inside the worker races Lore's index write on Windows: 9/12 trivial generations fail today; deleting after the worker's exit worked every time (M§7) | Clone deletion belongs to the runner parent after the worker exits. The worker's own close must never fail a finished report (stage 1). |
| W6 | On Windows an SDK-loading process with stderr on the null device exits 127 (M§8.2) | The runner gives the worker a drained pipe for stderr, never the null device (stage 1 for the CLI too). |
| W7 | Two light generations slowed browsing by 19–29% at the median, with no event-loop effect (M§6) | Generation never runs in the API process. The runner lowers its worker's CPU priority; heavy deployments move the runner to another machine. |
| W8 | Stored reports are 0.2–1.1 KB per changed file (M§5) | Reports stay files in the existing store. Job metadata is small. Retention matters only across processor versions. |
| W9 | SQLite: 4 processes, 2,000 claims, 0 duplicates, 0 busy errors, stale completion refused (M§8.1) | The store's throughput is irrelevant at this scale; its correctness rules are what matter (section 14). |
| W10 | Cold browsing in fresh processes: no 10 s first call in 21 processes (M§3) | Nothing in this design depends on T002. It stays open. |

## 4. Architecture

```text
                    (loopback only, unchanged)
  Browser ───────────────────────────────▶ API: browser listener ──▶ LoreBrowser ──▶ Lore
                                              │  report lookup (reads store)          ▲
                                              │  job status (reads job store)         │
                                              │  [later] request generation (CSRF-guarded)
                                              ▼                                      │
                                      job store (SQLite) ◀── API is its only writer   │
                                      report store (files) ◀── API publishes          │
                                              ▲                                      │
                         HTTPS or loopback;   │ claim / heartbeat / result / failure  │
                         bearer token per     │                                      │
                         runner               │                                      │
                                       API: runner listener                          │
                                              ▲                                      │
                                              │                                      │
                                     Runner (parent): never loads the SDK            │
                                              │ fork, one-way IPC, files in its      │
                                              ▼ work directory                       │
                                     Worker: openRevision + buildCommitReport ───────┘
                                              (the only process that reads asset bytes)
```

- **One writer.** The API process owns the job store and the report store.
  Runners never open either; they talk to the API's runner listener (the
  owner's requirement and D011's direction).
- **Two listeners in one API process.** The browser listener stays as merged:
  loopback bind, peer and Host checks, no authentication. The runner listener
  is a separate Fastify instance on its own port with only `/runner/v1/*`
  routes and mandatory bearer tokens. Neither listener serves the other's
  routes (PD-4).
- **The runner is always a separate process**, also on one machine (PD-3). On
  a single host the API can start and supervise one local runner, connected
  over loopback with an automatically created token; the remote case uses the
  same protocol and code. One protocol to test; a parent crash or a large
  report never pauses the API's event loop (the generator parent's JSON parse
  and validation of up to 16 MiB would, PR #13 measured a 214 ms pause for a
  13.5 MiB read).
- **Dependency direction** (unchanged rules: the differ knows no Lore; core
  knows no VCS; only lore-client calls the SDK):

| Unit | Depends on | Must not depend on |
|---|---|---|
| `packages/jobs` (new) | nothing at run time (types from report-store) | SDK, HTTP framework, DB driver, Node filesystem |
| Job store implementation (new, in `apps/api` or `packages/jobs-sqlite`) | `packages/jobs`, the SQLite driver | SDK, Fastify |
| `apps/api` | as today + `packages/jobs` + job store | `uasset-diff` at run time (SD-6), the CLI |
| `apps/runner` (new) | the split generator (`apps/cli` report module or a package extracted from it), `report-store` (validation, envelope), HTTP client (Node `fetch`) | the job store, `apps/api` internals |
| Runner worker | `core`, `lore-client`, `uasset-diff` (as today) | anything new |

## 5. Job identity

A job is identified by its **key**:

```text
(serverKey, repositoryId, revision, baseline, processorVersion)
```

| Part | Value | Notes |
|---|---|---|
| `serverKey` | 16 hex: SHA-256 of the canonical server URL | Same as the report store and the browser's clones. |
| `repositoryId` | Lore's 32-hex id | Never the name. The name is stored beside the key as a hint for cloning and refreshed when it changes. |
| `revision` | full 64-hex hash | Never a branch specifier (SD-2). Discovery resolves heads to hashes before enqueuing. |
| `baseline` | `first-parent:<64 hex>` or `root` | The base hash is resolved at enqueue time from the revision's parents. The runner's report must carry the same base (else `baseline_mismatch`, not retried). Only first-parent baselines exist (D006, T014). |
| `processorVersion` | the existing `PROCESSOR_VERSION` | A runner only gets jobs of its own version. |

- The **report store key stays** `(serverKey, repositoryId, revision,
  processorVersion)`. While only first-parent baselines exist the base is a
  function of the revision, so the store needs no change. A second baseline
  kind would need a store layout v2: out of scope.
- **Limits are a profile, not identity** (SD-8, unchanged). The job carries
  the API's configured limit profile; the envelope records what was used.
  Regenerating under other limits is an explicit replace request.
- Each **attempt** has its own lease token and its own **generation id**
  (32 hex, chosen by the API at claim time). The envelope must carry that
  generation id; it is checked at publication (section 10).

## 6. Lifecycle

### 6.1 States

| State | Meaning | Terminal |
|---|---|---|
| `queued` | Waiting. `availableAt` may be in the future (retry backoff). | no |
| `running` | Leased to one runner attempt until `leaseExpiresAt`. `cancelRequested` may be set. | no |
| `publishing` | The API accepted the attempt's result and is publishing it. Internal, short. | no |
| `succeeded` | A report is published for the key; `generation` names it. | yes, until a replace request |
| `failed` | No report: a non-retryable error, or attempts used up. | yes, until a retry request |
| `cancelled` | Stopped by a request. | yes, until a retry request |

### 6.2 Transitions

| From | Event | To | Rule |
|---|---|---|---|
| (none) | enqueue | `queued` | Unique key: an existing job is returned instead (section 9). |
| `queued` | claim (`availableAt` ≤ now) | `running` | New token, new generation, `attempt + 1`, lease = now + 60 s. |
| `running` | heartbeat (current token) | `running` | Lease = now + 60 s. Answer says whether a cancel was requested. |
| `running` | result accepted (current token) | `publishing` | In the same transaction as the token check. |
| `publishing` | published | `succeeded` | After the rename (section 10). |
| `publishing` | publication refused (store) | `queued` or `failed` | By code (section 8). |
| `running` | failure (current token) | `queued` (backoff) or `failed` | By code and attempts left (section 8). |
| `running` | lease expired | `queued` (backoff) or `failed` | Attempt recorded as `lost`; `failed` when attempts are used up. |
| `running` with `cancelRequested` | heartbeat, failure, or lease expiry | `cancelled` | The runner kills the worker on the heartbeat answer. |
| `queued` | cancel | `cancelled` | At once. |
| `failed`, `cancelled` | retry request | `queued` | Attempts reset. |
| `succeeded` | replace request | `queued` | The published report stays visible until the new one replaces it. |

Every transition writes a row to `job_events` (time, from, to, attempt,
runner, code). Attempts are rows of `job_attempts` (runner, claimed, ended,
outcome `succeeded | failed | lost | cancelled | stale`, code, report digest).
That history is what makes "an interrupted runner was recovered" checkable
after the fact.

## 7. Claiming, leases and heartbeats

- **Atomic claim.** One SQL statement in one write transaction selects the
  next claimable job and moves it to `running` (M§8.1: `UPDATE … WHERE id =
  (SELECT … LIMIT 1) RETURNING …`). Claimable: `queued` with `availableAt` ≤
  now, for a `processorVersion` and a `serverKey` the runner declared and is
  allowed. Order: priority (interactive > new head > backfill), then
  `availableAt`, then id.
- **Server time only.** Leases, backoff and expiry use the API's clock. Runner
  clocks are never compared.
- **Defaults** (PD-6): lease 60 s, heartbeat every 15 s (three may be lost),
  wall clock per attempt 10 min (the generator's existing default). A runner
  stops renewing once its wall clock is exceeded and kills the worker.
- **Heartbeats come from the runner parent**, whose event loop is free while
  the worker works (the worker is a separate process). The heartbeat carries
  the latest progress (section 16).
- **Expiry.** Claims treat an expired `running` job as lost first (to
  `queued` with backoff, or `failed`). A sweep every 15 s does the same so
  that status reads are right when no runner is claiming. Neither issues a
  token to anyone; only a claim does.
- **Idle runners long-poll**: a claim with nothing to do waits up to 25 s and
  returns 204; an enqueue wakes waiting claims in-process. No broker: the API
  process is the only place jobs are created.

### 7.1 Stale workers

1. Every runner call names the job and carries the attempt's token. The API
   compares its SHA-256 with the stored hash, and the runner id with the
   lease owner, inside the write transaction. A stale call gets **409** and
   changes nothing; the attempt is recorded `stale`.
2. A runner that gets 409 or 410 on a heartbeat kills its worker, discards the
   result and cleans up.
3. A result is accepted only if its envelope's generation equals the
   attempt's generation and its key equals the job's key.
4. Publication happens under the store's `KeyLock` and only from
   `publishing`, which no claim can take (section 10). A result that arrives
   after the lease expired but before anyone reclaimed the job is still
   current and accepted; after a reclaim it is stale.

## 8. Retries, cancellation and recovery

### 8.1 Failure codes

The runner reports a code; **the API decides** whether to retry.

| Code (source) | Retried? |
|---|---|
| `lore_unavailable`, `lore_error` (worker) | yes |
| `timeout` (wall clock), `worker_crashed` (signal, abort, heap limit, any exit but 0/1) | yes |
| `internal_error` (worker or runner) | yes |
| `lost` (lease expired) | yes |
| `store_locked` (the key's lock is held, for example by a manual CLI run) | yes, not counted as an attempt, up to 10 times |
| `identity_mismatch`, `repository_not_found`, `revision_not_found` | no: the repository changed; reconciliation (section 17) decides what next |
| `baseline_mismatch`, `report_too_large`, `invalid_report` (API validation), `forbidden_content` | no: deterministic for this input and code |
| `operator_required` (the worker did not die; the runner kept its lock and work directory) | yes, on another runner; this runner stops claiming until an operator clears it |

Defaults (PD-6): 3 attempts; backoff 30 s, then 2 min, then 10 min. A
heap-limit abort is deterministic and is retried anyway; three attempts bound
the waste.

### 8.2 Cancellation

`queued` → `cancelled` at once. A `running` job gets `cancelRequested`; the
next heartbeat answers 410; the runner kills the worker's process tree
(the existing kill and wait), reports `cancelled`, and cleans up. If the
runner is gone, the lease expiry ends the job as `cancelled`, not `queued`.

### 8.3 Recovery

| Crash | What happens |
|---|---|
| Worker dies | The runner parent sees the exit, reports `worker_crashed`, deletes the work directory (now safe, M§7). |
| Runner parent dies (worker may survive) | The lease expires, the job is retried elsewhere. On Windows the OS kills the worker with its parent (PR #12 finding); on POSIX the worker exits on IPC disconnect, or is killed by the runner's restart (below). |
| Runner restart | The runner holds an exclusive lock on its work root (like the browser's data directory lock: fail closed). Each work directory records the worker's pid and start time. On start, a leftover whose worker is gone is deleted; one whose worker still runs is reported and kept (fail closed, as `generate.ts` does today). |
| API dies during `publishing` | On start, for each `publishing` job: if the store holds a report with the attempt's generation, mark `succeeded`; otherwise back to `queued` (attempt `lost`). A key lock left by the dead API names that attempt's generation, which no other writer uses, so the API removes it. This is a narrow exception to the store's fail-closed lock rule (PD-7). |
| API dies otherwise | SQLite recovers its last committed state; leases keep running on the server clock and expire normally. Runners retry their calls with backoff until the API answers. |
| Report store and job store disagree (restore from backup, manual edits) | Reconciliation (section 17) requeues `succeeded` jobs whose report is missing and records manual reports as `succeeded (external)`. |

## 9. Idempotency and duplicates

- **Enqueue** is idempotent by key: a unique index on the key; an existing job
  is returned (200) instead of a new one (201), whatever its state.
- **Retry** and **replace** reuse the same job row; each request is a
  `job_events` row.
- **Result submission** is idempotent: the same token and the same report
  digest (SHA-256 of the envelope bytes) answer 200 again without
  republishing; the same token with a different digest gets 409.
- **At-least-once execution.** After a lease expires two runners may process
  the same key. Only the current attempt can publish, so a duplicate costs
  time, not correctness. Reports for the same key and limits are the same up
  to the generation id and timing fields.
- **Manual CLI runs** keep working. They publish under the same `KeyLock`; the
  API's publication waits for the lock (`store_locked`) instead of racing it.

## 10. Publication and the report store

```text
runner: produce envelope (stage 1 split): fork worker → bounded read → validateCommitReport
        → storedCommitReport (fixed messages, allow-list) → envelope with the attempt's
        generation → validateStoredReport → forbidden strings (the runner's own URL,
        work directory, home, temp) → ≤ 16 MiB
runner → API: POST result { token, digest } + envelope bytes
API, one transaction: token, owner, state running, generation, key → state publishing
API: validateStoredReport again (malformed output refused, as the generator does today)
     + forbidden strings for the API's own paths and configured server URLs
     + base equals the job's baseline
API: KeyLock.acquire(key, generation) → publishReport(replace = job.replace or
     no report exists) → release
API, one transaction: publishing → succeeded (generation, digest, file counts)
```

- **The runner's result is untrusted input.** The API re-validates everything
  the store requires, with the same shared functions, before publishing.
  A compromised runner can still publish false content for a job it really
  holds a lease on; per-runner scopes, the attempt history (runner id,
  digest) and revocation limit and expose that (section 13).
- **The rename is the point of no return** (unchanged from PR #12). Directory
  sync failure after it is logged and the job still succeeds, as the CLI's
  exit 4 does today.
- **Replacement.** Automatic jobs never replace an existing report for the key
  (`replace = false`): if one appeared (a manual run), the job ends
  `succeeded` with that report's generation. Only a replace request replaces.
  The page's existing replacement handling (PR #14) applies unchanged.
- **Compatibility.** Store layout, envelope schema and the API's read path are
  unchanged. Reports made by the CLI and by runners are indistinguishable to
  readers. No migration of existing reports.
- **Processor versions.** A bump creates new keys. Old versions stay in the
  store until a retention rule removes them (stage 7, PD-12).

## 11. Runner: process model, limits, cleanup

```text
runner parent (no SDK)                         worker (SDK, differ)
  claim → work dir .work/<generation>/ (owner.json: pid, start)
  fork worker: stdio [ignore, pipe, pipe, ipc], own process group (POSIX),
       lower CPU priority (os.setPriority), --max-old-space-size
  heartbeat every 15 s with progress.json  ◀── worker writes progress.json (bounded, replaced)
  wait: exit | wall clock | 409/410 | shutdown → tree kill → wait for exit (30 s)
  bounded read of report.json / failure.json
  produce envelope → POST result (retry while lease valid)
  delete work dir (only after the worker's exit) → release work dir
```

| Limit | Default | Enforced by | Notes |
|---|---|---|---|
| Jobs per runner | 1 | runner loop | More runners, not more jobs per runner (W4, W7). |
| Wall clock per attempt | 10 min | runner kills the worker's tree (existing) | Hard if the kill works; a surviving worker gives `operator_required`. |
| Worker memory | **OS limit** | Linux: a cgroup v2 memory limit on the runner (systemd `MemoryMax`, or the container's limit), proposed 1 GiB for one job at the default limits. Windows: none | M§4: up to ~300 MiB for one 60 MiB pair on Windows, 230 MiB for a small job on Linux. A Windows Job Object needs native code; Windows runners are documented as unbounded (PD-11). |
| JS heap | 1 GiB | `--max-old-space-size` (existing) | Kept, but not the meaningful bound (W4). |
| Files compared, file size | 500, 64 MiB | core pre-checks (existing) | |
| Download per job | **new: 2 GiB** | core: sum of `size()` results before each read (additive option) | Today bounded only by 500 × 2 × 64 MiB = 64 GiB. PD-10. |
| Disk | free-space pre-check 2 GiB (existing) | statfs | M§4: per job, the clone (KB) plus one content pair at a time. A quota on the work volume is a deployment option. |
| Report | 16 MiB | worker, runner, API (existing checks) | Upload body limit on the result route only. |
| Worker output | stderr piped and drained into a bounded log ring (64 KiB) | runner | Never the null device (W6). Log lines may contain paths: stay on the runner host. |
| CPU | below normal priority | `os.setPriority` on the worker | W7. |

**Cleanup rule.** Only the runner parent deletes a work directory, and only
after the worker has exited (W5). The worker's `close()` becomes best effort
(stage 1). Leftovers: section 8.3. The runner holds an exclusive lock on its
work root, so two runners never share one.

**Isolation.** One worker process per attempt, own process group, tree kill,
no state kept between jobs (fresh clone, W2). Run the runner as a dedicated
non-root user (verified for the generator as uid 65534, M§1). Asset bytes are
untrusted and parsed only in the worker. No repository content is executed.
Containers or VMs are deployment choices, not requirements.

## 12. Runner registration, authentication, credential scope

- **Registration** is an operator action on the API host: `lorehub runner add
  <name> [--servers <id,…>]` creates a runner record and prints a token once.
  `runner list`, `runner revoke`. Rotation: add a new token, then revoke the
  old one.
- **Token**: 256 random bits, sent as a bearer token; stored as SHA-256 (no
  slow hash is needed for random secrets). Valid only on `/runner/v1/*`.
- **Scope**: the servers (server keys) a runner may process; optionally the
  repositories. Claims never hand out other jobs. A revoked runner's calls get
  401, its leases expire normally.
- **Local runner**: on a single host, the API creates a token for its own
  runner on first start, stores it in its data directory (mode 0600, the
  same trust model as the stores), and passes it to the child it starts.
- **Lore credentials are never handed out by the API.** Each runner has its
  own configuration of the Lore servers it may reach (id → URL) and its own
  Lore identity when authenticated Lore is supported (T003), read-only. Jobs
  carry the server key, repository id, name hint and revision; the runner
  maps the server key to its own configured URL and refuses jobs for servers
  it doesn't know. So a compromised API can't point a runner at an arbitrary
  host, and a compromised runner learns no other credentials.
- **Protocol version** is part of every request; the API refuses unsupported
  runner versions (426) and runners of another processor version get no jobs.

### Runner protocol (sketch; endpoints are stage 4)

| Call | Body | Answers |
|---|---|---|
| `POST /runner/v1/claim` | `{ protocol, processorVersion, handlers, servers: [serverKey] }` | 200 `{ job: { id, key, repositoryName, baseline, limits, replace }, attempt, generation, leaseToken, leaseExpiresAt }`, 204 nothing to do (after up to 25 s) |
| `POST /runner/v1/jobs/{id}/heartbeat` | `{ leaseToken, progress? }` | 200 `{ leaseExpiresAt }`, 409 stale, 410 cancel requested |
| `POST /runner/v1/jobs/{id}/result` | header token and digest; body: the envelope bytes (≤ 16 MiB) | 200 published (or already), 409 stale or conflicting digest, 422 invalid (with a code) |
| `POST /runner/v1/jobs/{id}/failure` | `{ leaseToken, code }` | 200, 409 stale |

## 13. Trust boundaries

| Boundary | Authentication | What crosses | Controls |
|---|---|---|---|
| Browser → API browser listener | none (loopback only: bind, peer and Host checks, as merged) | page requests; later a "generate" request | No runner or admin routes. State-changing routes (stage 5) also require a custom header and a same-origin `Origin`: the loopback checks don't stop a hostile web page from sending a simple cross-site POST to `127.0.0.1`. |
| Operator → API (admin) | local only: CLI on the API host with an admin token from the data directory (0600) | enqueue, cancel, retry, replace, runner registration | Not on either network listener's public surface (PD-8). |
| Runner → API runner listener | per-runner bearer token; TLS when not loopback | claims, heartbeats, results, failures | Runner routes only; body limits; token, owner, state and generation checked in one transaction; the result re-validated. Non-loopback bind refused without TLS configuration (PD-4). |
| API → Lore | Lore's own (none on the sandbox; T003) | browsing and metadata for enqueue/discovery | Configured servers only (existing); lore-client is the only SDK caller. |
| Runner → Lore | the runner's own read-only Lore identity | clone metadata and the compared files' content | The runner's configured servers only; content parsed only in the worker. |
| Runner parent ↔ worker | process boundary | one job (IPC, one way); results as files in the parent's work directory | Bounded reads; the worker never sends messages (existing protocol). |
| API → persistence | OS file permissions | job store file, report store, tokens | Owned by the API's OS user, mode 0700; runners have no access. Trust model R4 unchanged (a local user who can write them is trusted). |

Asset bytes and runner results are untrusted everywhere. Reports keep the
existing diagnostic rules (fixed messages, allow-listed metadata, forbidden
strings), now checked on both the runner and the API.

## 14. Persistence

### 14.1 What has to be stored

Jobs, attempts, events, runner records (small rows; a few per revision) and
reports (files, 0.2–1.1 KB per changed file, up to 16 MiB each, already in a
reviewed store). Needed operations: an atomic claim with lease expiry,
uniqueness by key, token-fenced updates, indexed status reads per revision for
the page, due-retry and discovery queries, crash recovery, backup and restore.
One API process writes; volume is tens to thousands of jobs a day (W9).

### 14.2 Options

| Criterion | Filesystem only (extend the report store) | SQLite (job metadata) + existing report store | PostgreSQL/JSONB |
|---|---|---|---|
| Durability | Atomic rename per file; directory sync on POSIX only; a transition touching job, attempt and report is several files | Transactions with WAL; one file; crash-safe commit | Transactions, WAL, point-in-time recovery |
| Atomic claim and lease expiry | Needs lock files with expiry takeover: the race the PR #6 review rejected; or every transition serialized in the API's memory and persisted per file | One `UPDATE … RETURNING` in a write transaction (M§8.1: 0 duplicates, stale completion refused) | `SELECT … FOR UPDATE SKIP LOCKED` |
| Uniqueness / idempotency | By file name (`wx`), per key | Unique index | Unique index |
| Status and scheduling queries | Directory scans | Indexed queries | Indexed queries |
| Concurrency | One process | One writer at a time; ~2,600 claims/s measured with contention; enough by orders of magnitude | Many writers |
| Deployment | Nothing new | Nothing to install: a file in the data directory | A database server to install, configure, upgrade and secure; credentials; in practice Docker for Windows users |
| New runtime dependency | none | `node:sqlite` (built into Node; experimental; unflagged from Node 22.13) or `better-sqlite3` (native npm package) (PD-2) | `pg` driver (and an ORM, if any) |
| Schema migration | Hand-written file format versions | Forward-only SQL migrations with a `schema_version` row, run at start | Same, with a migration tool |
| Backup / restore | Copy the directory (consistent only when stopped) | Online `VACUUM INTO` (or the backup API) plus a copy of the report store; reconciliation repairs divergence | `pg_dump` or base backup plus the report store |
| Remote runners | Through the API | Through the API | Through the API (direct DB access is excluded anyway) |
| Main risks | Reimplementing transactions and recovery by hand | Must sit on a local disk, not a network share; `node:sqlite` API churn while experimental | Operational weight for students and small teams; buys concurrency nobody needs at this scale |

### 14.3 Recommendation (PD-1)

**SQLite for job metadata; reports stay in the existing filesystem store.**

- It gives the claim, lease and fencing rules transactions and constraints
  instead of hand-made lock files, with nothing to install: the default
  single-machine install stays one process and one data directory.
- Keeping reports as files reuses the merged, reviewed publication and read
  path (bounded descriptor reads, identity-aware cache, `KeyLock`, atomic
  rename) and keeps manual CLI reports working. Report bodies in SQLite would
  add 16 MiB blobs to the database and its backups for no reader benefit.
- The job rules live in `packages/jobs` behind a `JobStore` interface (with an
  in-memory implementation for tests), so a PostgreSQL store remains possible
  if LoreHub ever needs several API processes, which is not a v1 goal.
- No ORM: a handful of tables and hand-written SQL; Drizzle stays a proposal.
- No broker: claims are SQL; idle runners long-poll the API.

**Driver (PD-2).** `node:sqlite` adds no dependency but is experimental in
Node 22 (behind `--experimental-sqlite` on 22.12, which the measurements used)
and would raise the engine floor from 22.6 to 22.13. `better-sqlite3` is
stable and widely used but is a native npm dependency with prebuilt binaries
per platform. Recommendation: `node:sqlite` with the floor raised to 22.13
(the web build already needs 22.12), behind the `JobStore` interface so a
driver change touches one file. The owner decides.

## 15. Deployment

### 15.1 Single machine (default)

```text
one host:  Lore server (separate, as today)
           lorehub API process ── browser listener 127.0.0.1:4300
                               ── runner listener 127.0.0.1:4301 (token)
                               ── data dir: clones, job store, report store, tokens
           lorehub runner process (started and supervised by the API, or by a second
                                   command or service): work root, own Lore config
```

One command starts both; a student or small team installs nothing else. A
later Docker Compose file (roadmap) has two services, `api` and `runner`, and
one volume each; the runner listener is reachable only on the Compose network,
still with a token.

### 15.2 Primary host and a processing machine

```text
primary:    Lore server, lorehub API (+ job store, report store),
            runner listener bound to a LAN address with TLS (or behind a TLS proxy)
processing: lorehub runner: API URL + token, its Lore server config and read-only
            Lore identity, work root on local disk, memory limit (Linux)
```

The local runner can be disabled so the primary does no processing. Several
processing machines are several runners. Nothing requires Kubernetes, more
than one machine or any hosted service.

## 16. Status and progress on the revision page

- `ReportLookup` (api-types) gains an optional `processing` field, joined from
  the job store by key: `state`, `attempt`/`maxAttempts`, `retryAt`, a failure
  `code` (worded by code in the UI, never free text), and progress `phase`
  (`queued | cloning | listing | comparing | publishing`) with `filesDone` /
  `filesTotal`. Additive: the field is absent without a job.
- **Progress source**: the worker writes `progress.json` (bounded, replaced
  atomically) in its work directory; the runner reads it and sends it with
  each heartbeat; the API keeps only the latest. This keeps the worker's
  one-way protocol. It needs one optional callback in `buildCommitReport`
  (additive, as SD-11 was).
- **Polling.** While a job is queued or running, the page polls a light
  status endpoint (job store only, no Lore listing) every 3 s, stops when the
  state is terminal or the visit ends, then makes one normal report lookup,
  whose existing reconciliation and replacement messages apply. This is new
  behaviour beside the "no polling" rule for branch metadata (F011, PR #9),
  and limited to job status (PD-9).
- **Requesting a report** from the page (SD-9, deferred) comes only with the
  CSRF guards of section 13 (PD-8). Until then the page can show the command,
  as it does now.

## 17. Later: automatic discovery, backfill, reconciliation (outline)

- **Discovery** runs in the API process with the existing `LoreBrowser`
  limiter: for repositories marked for processing, every 60 s list branches
  (30–45 ms measured, M§3); for each moved head, walk history pages back to
  the last revision already known, bounded per pass; enqueue with priority
  "new head". Branch heads are mutable; only resolved hashes become jobs.
- **Backfill** enqueues older revisions at the lowest priority, bounded
  (for example the last 200 per branch), and pauses while interactive or
  new-head jobs wait.
- **Reconciliation**, periodic and at start: requeue `succeeded` jobs whose
  report is missing; record reports made by the CLI as `succeeded (external)`;
  when a repository id disappears or a name maps to a new id, stop its jobs
  (`repository_not_found`) and never reuse them for the new id (F020 rules).
- **Retention**: delete reports of old processor versions after a configured
  time, and job history older than a limit.

## 18. Implementation plan

Each stage is its own PR, reviewed and authorized before the next. Stages 1–4
deliver one durable job end to end on one machine; nothing automatic and no
remote runner before that.

### Stage 1: generator split and the two Windows defects

- **Scope.** (a) The worker's `openRevision` close becomes best effort when
  the parent owns the work directory (log, never fail a finished report);
  the parent keeps deleting after the worker's exit. (b) The worker's stderr
  becomes a pipe the parent drains to its own stderr: the parent never loads
  the SDK, so a null stderr no longer fails generation. The pipe is released
  on dispose like the IPC channel, so a surviving worker can't keep the
  parent alive (F026). (c) Split
  `generate.ts` into "produce a sanitized envelope in a work directory" and
  "publish under the lock", with `generateReport` composing both. No new
  dependency, no behaviour change except the two fixes.
- **Depends on.** Nothing.
- **Acceptance.** All existing tests pass unchanged. On Windows, 20
  consecutive generations of a text-only revision succeed (today 9/12 of the
  synthetic one fail); `report --store … 2>NUL` exits 0 and publishes; the
  work directory is still removed after the worker's exit, and the
  fail-closed paths (surviving worker, cleanup failure) still exit 4.
- **Regression tests.** A fake worker whose close throws after writing the
  report → published; a test that runs the CLI with stderr ignored (Windows
  live); existing F026 subprocess tests.
- **Security.** None changed; the stderr pipe must stay unbuffered-to-disk and
  bounded in memory (stream through).
- **Migration.** None.
- **Limitations.** `openRevision`'s default (print mode) close has the same
  race; fix it the same way or document it (it is the PR #13 `EBUSY` flake).
- **Decisions.** None beyond approving the stage.

### Stage P (independent, after stage 1): one revision tree per side

- **Scope.** `openRevision` opens one storage handle and tree per side
  (base, revision) for `size()` instead of one per file, closed at `close()`.
- **Acceptance.** Same reports; synthetic r2 worker time falls (target: the
  8.9 s of size pre-checks to under 1 s); the existing size-mismatch and
  `size_unknown` tests pass; handles closed on every path (existing
  `tree.test.ts` patterns).
- **Risks.** A long-lived handle per job; the suspect-handle rules of the
  browser do not apply (one job, one process, discarded at exit).
- **Decisions.** Whether this needs a processor version bump (it should not:
  outputs are identical).

### Stage 2: `packages/jobs`

- **Scope.** Key, states, transitions, failure classification, backoff,
  lease rules, `JobStore` interface, in-memory store, fake clock. No I/O.
- **Acceptance.** Table tests for every transition in section 6.2; property
  tests: random interleavings of claim, heartbeat, expiry, result, failure,
  cancel and retry never give two current leases, never publish from a stale
  token, never lose a job.
- **Failure scenarios.** Lease expiry during result; cancel during result;
  retry while running (refused); replace during running (queued after).
- **Security.** Tokens compared by hash in constant time.
- **Migration.** None. **Decisions.** PD-5, PD-6.

### Stage 3: SQLite job store

- **Scope.** The `JobStore` on SQLite (driver per PD-2), schema and
  forward-only migrations, `VACUUM INTO` backup command, the same test suite
  as the in-memory store, multi-process claim tests (from `claim-sqlite.ts`).
- **Acceptance.** The stage 2 suite passes on both stores; kill -9 of a
  process in the middle of claims and transitions loses no committed change
  and leaves no half state; Windows and Linux (non-root).
- **Security.** File mode 0700 directory, checked like the report store;
  no SQL built from strings.
- **Migration.** New file; nothing existing changes. Engine floor change if
  `node:sqlite` (PD-2).
- **Decisions.** PD-1, PD-2.

### Stage 4: one durable job end to end (single machine)

Possibly split into 4a (API side, tested with a scripted fake runner) and 4b
(`apps/runner`).

- **Scope.** Runner listener (loopback only in this stage), runner tokens and
  admin CLI (add, revoke, enqueue, cancel, retry, replace), the protocol of
  section 12, fenced publication (section 10), crash recovery (section 8.3),
  `apps/runner` with the stage 1 producer, local runner supervision.
- **Acceptance.** Enqueue → claim → published report visible through the
  existing lookup and page; enqueue twice → one job; kill the runner mid-job
  → lease expiry → another attempt publishes one report, attempts show `lost`
  then `succeeded`; a stale runner's result → 409 and nothing published;
  cancel a running job → worker killed, `cancelled`; kill the API during
  `publishing` → recovered on start; a manual CLI run holding the key's lock
  → `store_locked`, then success; non-retryable codes end `failed` after one
  attempt; Windows and Linux (non-root); live against the sandbox, read-only.
- **Failure tests.** Each row of sections 8.1 and 8.3 with a fake worker or a
  fake runner; result upload over the size limit; malformed envelope;
  envelope with another key or generation; forbidden strings.
- **Security.** Tokens never logged; runner routes absent from the browser
  listener and the reverse (tested); body limits per route; constant-time
  token comparison; the API never sends Lore credentials.
- **Migration.** Existing reports untouched; the CLI keeps working.
- **Limitations.** Loopback runner only; no page status yet; Windows runners
  without a memory bound.
- **Decisions.** PD-3, PD-4, PD-7, PD-8.

### Stage 5: status and progress on the revision page

- **Scope.** `processing` in `ReportLookup`, the light status endpoint,
  polling while active, progress from the worker (core callback), the
  wording by code. Optionally the "generate" action with CSRF guards (SD-9).
- **Acceptance.** Component tests for every state and transition, including
  replacement while polling, identity mismatch during polling (existing
  guards), and stopping on terminal states and on leaving the page; a
  cross-site POST without the custom header and same-origin `Origin` is
  refused.
- **Security.** No free-text errors; no runner names or paths in responses.
- **Migration.** Additive API field; older pages ignore it.
- **Decisions.** PD-8, PD-9.

### Stage 6: remote runners and deployment

- **Scope.** Non-loopback runner listener with TLS, per-runner server scopes,
  the runner's own Lore configuration, Linux service with a memory limit,
  Docker Compose for one host plus an optional runner host, documentation,
  recovery tests across two machines.
- **Acceptance.** A runner on another machine processes a job; network loss
  mid-job → lease expiry and retry; revoked token → 401; TLS required for a
  non-loopback bind; the memory limit kills a worker over it and the job
  fails as `worker_crashed`.
- **Security.** TLS certificate verification by the runner; token rotation;
  T003 (authenticated Lore) is a precondition for real repositories.
- **Decisions.** PD-4 (TLS details), PD-11.

### Stage 7: discovery, backfill, reconciliation, retention

- **Scope.** Section 17.
- **Acceptance.** A push to the scratch repository (owner-approved scratch
  pushes only) is processed without an operator; backfill bounded and
  interruptible; reconciliation fixes each divergence of section 8.3 in tests;
  a recreated repository never inherits old jobs.
- **Decisions.** PD-12 (retention), scratch-push authorization.

## 19. Decisions requested

| ID | Decision | Recommendation | Alternatives |
|---|---|---|---|
| PD-1 | Persistence | SQLite for job metadata; reports stay in the existing file store | Files only; PostgreSQL/JSONB (section 14.2) |
| PD-2 | SQLite driver and Node floor | `node:sqlite`, engines raised to Node ≥ 22.13 | `better-sqlite3` (native dependency), keep 22.6 |
| PD-3 | Runner process model | Always a separate process; the API may start and supervise a local one | Runner loop inside the API process (simpler; pauses the API on large results) |
| PD-4 | Runner listener | Separate listener, mandatory per-runner tokens; non-loopback only with TLS | One listener with routes split by path; allow plain HTTP on a "trusted network" flag |
| PD-5 | Job identity | `(serverKey, repositoryId, revision, baseline, processorVersion)`; limits a profile (SD-8); store key unchanged | Limits in the key; baseline left implicit |
| PD-6 | Lifecycle defaults | Lease 60 s, heartbeat 15 s, 3 attempts, backoff 30 s / 2 min / 10 min, the retry table of section 8.1 | Other values |
| PD-7 | Publication | The runner uploads the envelope; the API re-validates and is the only publisher, through `publishing` and `KeyLock`. On restart the API removes a key lock that names its own `publishing` attempt's generation (the only automatic lock removal) | Runners write a shared store directly (rejected: direct store access); never remove locks automatically (a crash during publication then needs the operator) |
| PD-8 | Admin and browser actions | Admin CLI on the API host first; a page "generate" action later, only with CSRF guards | Browser POST from stage 4 |
| PD-9 | Page polling | Poll a light status endpoint every 3 s while a job is active | No polling: manual refresh |
| PD-10 | Download budget per job | New additive core option, default 2 GiB | Keep today's implicit 64 GiB bound |
| PD-11 | Memory bound | OS limits: cgroup/container on Linux (1 GiB proposed); Windows runners documented as unbounded | Native Job Object helper on Windows; Linux-only runners |
| PD-12 | Retention | Old processor versions' reports deleted after a configured time (stage 7) | Keep everything |
| PD-13 | Measurement scripts | Keep `scripts/measure/` in the repository, outside CI | Remove after review |
| PD-14 | Stage order | 1 → (P) → 2 → 3 → 4 → 5 → 6 → 7 | Merge 2 and 3; postpone P |

## 20. Risks and open questions

| # | Risk or question | Handling |
|---|---|---|
| Q1 | T002 (rare ~10 s first calls) is unexplained | Not reproduced in 21 fresh processes (M§3); leases and heartbeats don't depend on Lore latency; the call observer stays in place. |
| Q2 | `node:sqlite` is experimental | Behind the `JobStore` interface; PD-2 alternative ready. |
| Q3 | Lore's index writes after calls return (M§7) may have other effects (for example on persistent browser clones) | Stage 1 fixes the generator; the browser's suspect-clone rules already handle failed closes; watch for `EBUSY` in long runs. |
| Q4 | Windows has no hard memory bound for runners | Documented (PD-11); Linux is the recommended runner platform. |
| Q5 | No real large repository or real large assets measured (M§8.3) | Ask the owner for an approved larger test repository (redistributable assets, T006) before stage 6. |
| Q6 | A compromised runner can publish false reports for jobs it leases | Scopes, attempt history with digests, revocation, replace requests; inherent to remote processing. |
| Q7 | Clock jumps on the API host | Leases are wall-clock times of the API host. A jump forward expires leases early (a retry, at-least-once); a jump back delays expiry. Keep the host clock synchronized. |
| Q8 | The SQLite file on a network share | Documented as unsupported; the data directory must be on a local disk. |
| Q9 | Authenticated Lore (T003); whether the SDK verifies Lore server certificates (unverified: self-signed sandbox certificates were accepted without configuration) | Preconditions for real repositories and for stage 6 beyond the sandbox. |
| Q10 | Criterion 28 | Remains unauthorized and unrun; nothing here depends on it. |
