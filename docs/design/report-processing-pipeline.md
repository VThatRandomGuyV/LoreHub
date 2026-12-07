# Proposal: durable report processing and optional remote runners

Status: **Proposed, not approved. Revision 3, with the third review's
documentation corrections.** Design only: nothing here is
implemented, and no choice below is approved by being written down. Baseline:
main `2771a3b` (PR #14). Evidence: [report-processing-measurements.md](report-processing-measurements.md)
(cited as **M§n**). Decisions for the owner are **PD-n** (section 19).

Revision 2 answered the first review's findings F033–F038. Revision 3 closes
the gates the second review left open in F033 (counter semantics), F034
(restored leases; a published report beside an unsafe lock), F035 (per-attempt
upload reservation, spool ownership, byte accounting, validation outcomes)
and F037 (the probe directory). The rules are in the body (sections 6–16),
and section 21 gives, per finding, the correction, the rationale, the failure
scenarios and the acceptance criteria; "Revision 3" paragraphs there say what
changed. The third review's three corrections (start-up order and
cancellation, the retryable `409 result_in_progress`, downstream capacity and
spool ownership) are marked "third review" where they apply. The direction is
unchanged: SQLite job metadata, the existing file report store, separate
runner processes that reach only the API, one host by default, remote runners
optional. Nothing new is added: no PostgreSQL, Redis, ORM, broker or other
service.

**Amendment after stage 4a (PR #21, owner-accepted decision 30).** Section
10.4 and A35.13 define when an upload is connection-independent by the
application's receipt of the body (request stream ended, or every declared
byte counted), not by the HTTP parser's completion; section 10.1 states the
report-rename directory-sync warning as the one exception to fail-closed
directory durability. Nothing else in the design changes.

**Evidence labels.** In this document:

| Label | Meaning |
|---|---|
| **[M]** | Measured on the sandbox or the synthetic Lore server (M§3–M§8.2, M§9) |
| **[S]** | Synthetic experiment of LoreHub code with made-up input, no Lore (M§8.3) |
| **[Model]** | Experiment of a pattern outside LoreHub (M§8.1) |
| **[Main]** | Behaviour of code on main, read in the source (file named) |
| **[A]** | Assumption, not checked |
| **[U]** | A guarantee this design needs that nothing has verified yet; an acceptance criterion must verify it |

This proposal takes over from the November 2026 draft of a report pipeline,
which was paused and never committed. Its lifecycle, lease and token ideas are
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
- runners: process model, resource limits, cleanup, isolation, registration,
  credentials;
- publication into the existing report store, crash-safe, beside manual CLI
  runs;
- bounded work in the API process that also serves the browser;
- status and progress on the revision page;
- persistence choice; deployment shapes; trust boundaries;
- the later automatic discovery, backfill and reconciliation (outline only);
- a staged implementation plan (section 18).

Not in scope, now or in the first stages: arbitrary build execution, new file
handlers, accounts and user authorization (a separate roadmap milestone),
public exposure, Kubernetes or any hosted service, a message broker. The
first stages also leave out automatic discovery and remote runners: one
durable job end to end on one machine comes first (stage 4).

**Invariants.**

1. No browser-facing request does heavy work. A request may read or write a
   job row and make the bounded Lore metadata calls the browser already
   makes. Cloning for a report, downloading content and parsing assets happen
   only in a runner's worker process.
2. No request of any listener blocks the API's event loop for more than a
   bounded, small amount of work. Uploads stream to disk; parsing,
   validation and publication of runner results run in a publisher thread
   (section 10.4; M§8.3 [S]).
3. Nothing removes a lock, a temporary file or a report it cannot prove it
   owns (fail closed, as PR #12 and D016 decided). Section 10.3 lists the only
   automatic removals.

## 2. What exists, and what is reused

| Component (main) | Facts that constrain this design [Main] | Reused how |
|---|---|---|
| `packages/core`: `buildCommitReport` with budgets, coded outcomes (SD-11) | | As is. Stage 5 adds one optional progress callback (additive, like SD-11). |
| `packages/uasset-diff` and its handler | | As is, only inside the worker. |
| `packages/lore-client`: `openRevision` | Bare clone in a caller-owned directory, identity checks, `size()` pre-check, post-write check. Its `close()` races Lore's index write on Windows (M§7). | As is, plus the stage 1 cleanup fix. Stage P may reuse one revision tree per side (M§4). |
| `packages/lore-client`: `LoreBrowser`, `DataDirLock` | The API's data directory is owned through `lorehub.lock` (`O_EXCL`), **never taken over automatically**: after a crash an operator deletes it once the old process is gone (`mirrors.ts`). | The API keeps using it for browsing, discovery and resolving a job's base. The lock is also what makes the job store and recovery exclusive (section 10.3). |
| `packages/report-store`: `KeyLock` (`lock.ts`) | Opens `.locks/<key>.lock` with `wx`, **then** writes the record: a crash between the two leaves an empty or partial file, which `readLock` reports as `unreadable`. An existing lock is never taken over. `release()` removes the file only if it still names its generation. | Unchanged contract; stage 4 proposes an atomic create (PD-15, section 10.3). |
| `packages/report-store`: `publishReport` (`store.ts`) | Writes `<version>.json.tmp-<generation>` (`wx`, fsync), checks "no report yet" unless `replace` **under the caller's key lock**, renames (10 retries on `EPERM`/`EBUSY`), syncs the directory on POSIX only. Throws only before the rename; removes its temporary file when it throws. All synchronous I/O. | **The publication path.** The API publishes runner results with the same functions the CLI uses, in a publisher thread. Layout and envelope stay `lorehub.stored-report/v1`. |
| `packages/report-store`: trust model | The store is written by one OS user; it refuses group- or world-writable directories (R4). | The API, and any CLI run on the API host, must run as that user. Runners never touch the store. |
| `apps/cli/src/report/generate.ts` and `worker.ts` | The worker is forked with the parent's **whole environment** (no `env` option). A worker that survives the kill keeps the lock and work directory, exit 4. Without `--replace` an existing report is refused early and again under the lock; with it, the last writer wins. | **Split, not rewritten** (stage 1): "produce a sanitized envelope" becomes a function the runner calls; "publish" stays with whoever owns the store. The CLI composes both and behaves as today. |
| `apps/api` (`server.ts`, `main.ts`, `config.ts`) | Fastify 5, loopback bind with peer and Host checks, `bodyLimit` 1024, `trustProxy` false. **No connection, request or header timeouts are set**: Fastify 5's defaults are `connectionTimeout` 0, `requestTimeout` 0 (none), `keepAliveTimeout` 72 s. `reportsDir` is configured separately from `dataDir`, so the data-directory lock does not cover the report store. | As is for browsing. Stage 4 adds two listeners (runner, admin) and timeouts (section 10.4). The lookup gains an optional processing status (additive, stage 5). |
| `apps/web`: report panel, reconciliation, per-visit refresh, replacement messages (PR #14) | | As is; stage 5 shows processing status (section 16). |
| `scripts/measure/*` (this PR) | | Repeatable evidence for later stages; they keep what a surviving process may own (M§9). |

New units, in later stages: `packages/jobs` (pure lifecycle rules), a SQLite
job store, the runner and admin listeners and a publisher thread in
`apps/api`, and `apps/runner`.

## 3. Requirements taken from the measurements

| # | Evidence | Consequence for the design |
|---|---|---|
| W1 | A real 9-file job takes 0.55–0.9 s; a synthetic 894-file job with 204 compared assets 16–19 s; a trivial one about 0.5 s [M] (M§4) | Jobs are seconds to minutes. A lease of 60 s with heartbeats is enough; a wall clock of 10 min (existing) bounds the rest. A requeued job costs little to redo. |
| W2 | A bare clone is 2.5 KB and 46–87 ms whatever the repository size; Lore keeps no fetched content in it [M] (M§4) | A fresh clone per job stays (no clone cache, no cross-job state). |
| W3 | 56% of a large job is the per-file `size()` pre-check [M] (M§4) | The first optimization is one revision tree per side (stage P). |
| W4 | Worker JS heap ≤ 17 MiB everywhere; peak RSS 109–300 MiB (Windows), 221–234 MiB small job (Linux) [M] (M§4) | `--max-old-space-size` is not the memory bound. A hard bound needs an OS limit (section 11). One job per runner by default. |
| W5 | Deleting the clone inside the worker races Lore's index write on Windows: 9/12 trivial generations fail today; deleting after the worker's exit worked every time [M] (M§7) | Clone deletion belongs to the runner parent after the worker exits (stage 1). |
| W6 | On Windows an SDK-loading process with stderr on the null device exits 127 [M] (M§8.2) | The runner gives the worker a drained pipe for stderr (stage 1 for the CLI too). |
| W7 | Two light generations in other processes slowed browsing by 19–29% at the median, with no event-loop effect [M] (M§6) | Generation never runs in the API process; lower CPU priority; heavy deployments move the runner to another machine. |
| W8 | Stored reports are 0.2–1.1 KB per changed file [M] (M§5) | Reports stay files in the existing store. |
| W9 | SQLite: 4 processes, 2,000 claims, 0 duplicates, stale completion refused [Model] (M§8.1) | Throughput is irrelevant at this scale; the correctness rules matter (sections 6, 7). The model proves nothing about the real lifecycle, publication or power loss. |
| W10 | Cold browsing in fresh processes: no 10 s first call in 21 processes [M] (M§3) | Nothing here depends on T002. |
| W11 | Parsing, validating and publishing one 15 MiB result on the main thread blocked it for 150–240 ms; in a worker thread the main thread paused 1–3 ms (Linux) [S] (M§8.3) | Upload results stream to disk; parse, validation and publication run in a publisher thread, one at a time (section 10.4). |

## 4. Architecture

```text
                    (loopback only, unchanged)
  Browser ──────────────────────────────▶ API: browser listener ──▶ LoreBrowser ──▶ Lore
                                             │  report lookup, job status            ▲
  Operator: lorehub admin … ─────(loopback, admin token)──▶ API: admin listener       │
                                             │                                      │
                                    job store (SQLite, in the data directory)        │
                                    report store (files) ◀── publisher thread        │
                                             ▲              (parse, validate, lock,  │
                         loopback, or TLS;   │               publish; one at a time) │
                         bearer token per    │ claim / heartbeat / result / failure  │
                         runner              │                                      │
                                      API: runner listener                          │
                                             ▲                                      │
                                     Runner (parent): never loads the SDK           │
                                             │ fork, one-way IPC, files in its      │
                                             ▼ work directory                       │
                                     Worker: openRevision + buildCommitReport ──────┘
                                             (the only process that reads asset bytes)
```

- **One writer.** The API process owns the job store and is the only
  automatic publisher into the report store. Runners never open either; they
  talk to the runner listener (the owner's requirement and D011's direction).
  Manual CLI runs on the API host keep publishing beside it (section 10.5).
- **Three listeners in one API process**, each a separate Fastify instance
  with only its own routes (PD-4, PD-8):
  - *browser*: as merged (loopback, peer and Host checks, no authentication);
  - *runner*: `/runner/v1/*`, mandatory per-runner bearer tokens, loopback or
    TLS (section 13.5);
  - *admin*: `/admin/v1/*`, always loopback, admin token (section 13.4).
- **The runner is always a separate process**, also on one machine (PD-3).
  How separate (same OS user or not) is a deployment profile (section 13.2).
- **Dependency direction** (unchanged rules: the differ knows no Lore; core
  knows no VCS; only lore-client calls the SDK):

| Unit | Depends on | Must not depend on |
|---|---|---|
| `packages/jobs` (new) | nothing at run time (types from report-store) | SDK, HTTP framework, DB driver, Node filesystem |
| Job store implementation (new, in `apps/api` or `packages/jobs-sqlite`) | `packages/jobs`, the SQLite driver | SDK, Fastify |
| `apps/api` | as today + `packages/jobs` + job store + `node:worker_threads` | `uasset-diff` at run time (SD-6), the CLI |
| `apps/runner` (new) | the split generator, `report-store` (validation, envelope), `node:http`/`node:https` | the job store, `apps/api` internals |
| Runner worker | `core`, `lore-client`, `uasset-diff` (as today) | anything new |

## 5. Job identity

A job is identified by its **key**:

```text
(serverKey, repositoryId, revision, baseline, processorVersion)
```

| Part | Value | Notes |
|---|---|---|
| `serverKey` | 16 hex: SHA-256 of the canonical server URL | Same as the report store and the browser's clones. |
| `repositoryId` | Lore's 32-hex id | Never the name. The name is stored beside the key as a hint for cloning. |
| `revision` | full 64-hex hash | Never a branch specifier (SD-2). |
| `baseline` | `first-parent:<64 hex>` or `root` | Resolved at enqueue time. The runner's report must carry the same base (else `baseline_mismatch`, not retried). Only first-parent baselines exist (D006, T014). |
| `processorVersion` | the existing `PROCESSOR_VERSION` | A runner only gets jobs of its own version. |

- The **report store key stays** `(serverKey, repositoryId, revision,
  processorVersion)`: while only first-parent baselines exist, the base is a
  function of the revision.
- **Limits are a profile, not identity** (SD-8, unchanged).
- A job has **cycles** (section 6.4). Each **attempt** has its own lease token
  and its own **generation id** (32 hex, random, chosen by the API at claim
  time and recorded before the token is handed out). The envelope must carry
  it; publication checks it, and recovery recognizes the API's own files by it.

## 6. Lifecycle

### 6.1 States

| State | Meaning | Terminal |
|---|---|---|
| `queued` | Waiting until `availableAt`. | no |
| `running` | Leased to one attempt until `leaseExpiresAt`. `cancelRequested` may be set. | no |
| `publishing` | The API accepted the attempt's result and its publisher thread is publishing it. No lease; the API owns it. | no |
| `succeeded` | A report exists for the key; `publishedGeneration` names it; `external` says another writer made it. | yes, until a replace request |
| `failed` | No new report; `code` says why. | yes, until a retry request |
| `cancelled` | Stopped by a request. | yes, until a retry request |

`ACTIVE = {queued, running, publishing}` and `TERMINAL = {succeeded, failed,
cancelled}` are defined once in `packages/jobs` and exported to the API and
the page; an exhaustiveness test fails if a state is added to neither
(section 16, F038).

### 6.2 Job fields (logical; the schema is stage 3)

`key`, `state`, `cycle`, `replace` and `replaceGeneration` (for this cycle),
`availableAt`, `claims`, `failures`, `deferrals`, `interruptions`, the current
attempt (`attemptId`, `runnerId`, `generation`, `tokenHash`,
`leaseExpiresAt`, `cancelRequested`, `resultDigest`), and the outcome
(`publishedGeneration`, `external`, `code`). Attempts and events are kept as
history (section 6.7).

### 6.3 Time and lease validity

- `now` is read **once per transaction** from the API host's clock. Runner
  clocks are never used.
- A lease is valid **if and only if `now < leaseExpiresAt`**. Validity does
  not depend on whether anything has noticed the expiry.
- **Rule E (expiry first).** Every write transaction that touches a job first
  applies `expire(job, now)`: a `running` job whose lease is no longer valid
  ends its attempt there, as the transition table's "lease expired" row says.
  Every read (status, page) applies the same function to its copy without
  writing. So the outcome is the same whether a sweep ran or not, and a call
  arriving after the expiry can never act on the expired attempt.
- The **sweep** (every 15 s) and every **claim** apply rule E to all running
  jobs, so the stored state and history catch up; correctness does not
  depend on them.

### 6.4 Counters and cycles

A **cycle** starts at enqueue and at each accepted retry or replace request.
A new cycle sets `cycle + 1`, `claims = failures = deferrals = interruptions
= 0`, and makes every older token stale.

**What a counter means (revision 3).** Each counter counts **outcomes** of
its kind in the cycle, including the one being recorded. Its **limit is the
number of such outcomes that ends the cycle**: outcome n < limit requeues;
outcome n = limit is terminal. So a limit of L allows L − 1 requeues. The
same rule holds for all three counters, and the transition guards (T7,
T13/T14, T16/T17) are written as `counter + 1 < limit` (requeue) and
`counter + 1 = limit` (terminal).

| Counter | Counts (outcomes) | Limit | Requeues allowed | The limit-th outcome |
|---|---|---|---|---|
| `failures` | attempts that ended with a retryable failure code or `lost` (section 8.1) | 3 (`maxAttempts`) | 2 | `failed` with that code |
| `deferrals` | publications that could not take the key's lock (`store_locked`) or rename over a busy report (`store_busy`), and claims skipped because the key's lock file exists (T15, no claim made) | 10 | 9 | `failed` with `store_locked` or `store_busy` |
| `interruptions` | attempts the API ended without a verdict on the job: a publication it could not finish (it stopped, or its publisher thread died; section 10.3), and a running attempt invalidated at API start (rule R0, section 10.3) | 3 | 2 | `failed` with `publication_interrupted` |
| `claims` | every claim (shown as "attempt n") | none of its own | — | — |

- **Claims per cycle are bounded by the others**: every claim ends in a
  terminal outcome or in exactly one requeueing outcome (failure, deferral at
  publication, interruption). Stale calls, cancel requests and heartbeats end
  nothing. So claims ≤ 2 + 9 + 2 + 1 = **14** per cycle, fewer when claim-time
  deferrals (which make no claim) use part of the deferral allowance.
  Revision 2 said 16 and its guards allowed a 10th deferral and a 3rd
  interruption to requeue; that is corrected here.
- **Backoff** after the n-th failure: n = 1 → 30 s, n = 2 → 2 min; the third
  failure is final. That is 3 attempts and 2 delays (revision 1 listed a third
  delay that could never be used).
- A **deferral** requeues with `availableAt = now + 30 s`; an **interruption**
  requeues with `availableAt = now`. Neither counts as a failure: neither says
  anything about the job's input.
- Non-retryable codes end the cycle at once, whatever the counters.

### 6.5 Transitions

Each row is one transaction in the API's single writer. Rule E has been
applied first. "Current" means: the request's token hashes to `tokenHash`,
its runner is `runnerId`, and the job is in the stated state.

| # | From | Event | Guard (checked in this order) | To | Answer |
|---|---|---|---|---|---|
| T1 | (none) | enqueue | — | `queued` (cycle 1) | 201 |
| T2 | any | enqueue | job exists for the key | unchanged | 200, current state |
| T3 | `queued` | claim | `availableAt ≤ now`; runner's scope and processor version match; key lock file absent (else deferral, T15) | `running`: `claims + 1`, new attempt, generation, token, `leaseExpiresAt = now + 60 s` | 200 with the job |
| T4 | `running` | heartbeat | current; `cancelRequested` false | `running`, `leaseExpiresAt = now + 60 s` | 200 |
| T5 | `running` | heartbeat, result or failure | current; `cancelRequested` true | `cancelled` (attempt `cancelled`) | 410 |
| T6 | `running` | result committed (after upload and checks, section 10) | current; not cancel-requested; envelope's key, generation, base and digest match | `publishing`, `resultDigest` recorded | 202, then section 9 |
| T7 | `running` | failure (code) | current; not cancel-requested | retryable and `failures + 1 < 3`: `queued` with backoff; retryable and `failures + 1 = 3`, or not retryable: `failed` (code) | 200 |
| T8 | `running` | lease expired (rule E) | `cancelRequested` | `cancelled` | — |
| T9 | `running` | lease expired (rule E) | otherwise | as T7 with code `lost` | — |
| T10 | `running` | any runner call | not current (other token, other runner, older cycle) | unchanged; event `stale_call` | 409 |
| T10b | any state but `running` with this attempt | heartbeat or failure with a finished attempt's token | the attempt ended `cancelled` (T5, T8, R0) → 410; otherwise → 409 `stale` (results: section 9) | unchanged | 410 or 409 |
| T11 | `publishing` | published (rename done) | — | `succeeded` (`publishedGeneration`, `external` false) | — |
| T12 | `publishing` | report exists and must not be replaced (section 10.2) | — | `succeeded` (`publishedGeneration` = the existing one, `external` true) | — |
| T13 | `publishing` | lock held or rename busy | `deferrals + 1 < 10` | `queued`, `deferrals + 1`, +30 s; the result is discarded | — |
| T14 | `publishing` | lock held or rename busy | `deferrals + 1 = 10` | `failed` (`store_locked` / `store_busy`), `deferrals` = 10 | — |
| T15 | `queued` | claim finds the key's lock file | as T13/T14 | `queued` +30 s or `failed` | the claim moves on to the next job |
| T16 | `publishing` or `running` | interrupted: a publication the API could not finish (section 10.3 found no report of this generation), or a running attempt at API start (rule R0) | `interruptions + 1 < 3` | `queued` now, `interruptions + 1`; attempt `interrupted` | — |
| T17 | `publishing` or `running` | interrupted | `interruptions + 1 = 3` | `failed` (`publication_interrupted`), `interruptions` = 3 | — |
| T18 | `publishing` | publication refused (store error, existing report unreadable, recovery blocked) | — | `failed` (`store_error`, `store_conflict`, `recovery_blocked`) | — |
| T19 | `queued` | cancel | — | `cancelled` | 200 |
| T20 | `running` | cancel | — | `running`, `cancelRequested` true | 202 |
| T21 | `publishing` | cancel | — | unchanged | 409 `publication_in_progress` |
| T22 | terminal | cancel | — | unchanged | 200, current state |
| T23 | `failed`, `cancelled` | retry | — | `queued`, new cycle (keeps `replace`, `replaceGeneration`) | 200 |
| T24 | `succeeded` | replace | — | `queued`, new cycle, `replace` true, `replaceGeneration` = the store's current generation for the key (null if none) | 200 |
| T25 | `queued`, `running`, `publishing` | retry or replace | — | unchanged | 409 `job_active` |
| T26 | `succeeded` | retry | — | unchanged | 409 (use replace) |
| T27 | `failed`, `cancelled` | replace | — | as T24 | 200 |
| T28 | `running` | result refused by the API's validation (section 10.4) | current; not cancel-requested | `failed` with the validation code (final, section 8.1) | 422 with the code |

### 6.6 Precedence

Two events on one job are always ordered by the commit order of their
transactions in the single writer; the rules above make every order
deterministic:

- **Cancel against result.** Whichever commits first wins. A cancel
  committed first makes the result's transaction answer 410 (T5) and nothing
  is published. A result committed first (T6) is published; the later cancel
  gets 409 `publication_in_progress` (T21): the rename can't be stopped
  safely, and publishing takes well under a second (M§8.3 [S]).
- **Expiry against result, heartbeat or failure.** Expiry is a function of
  time (rule E), not of the sweep: a result whose commit transaction runs at
  or after `leaseExpiresAt` is refused (409), even if nobody reclaimed the job.
  Revision 1 accepted it until a reclaim, which made the outcome depend on
  sweep timing.
- **Expiry against cancel.** A cancel-requested job whose lease expires ends
  `cancelled` (T8), never `queued`.
- **Admission is not commitment.** The result route checks the guards before
  reading the body (section 10.4) to avoid useless uploads, but only the
  commit transaction (T6) decides. The runner keeps heartbeating while it
  uploads.

### 6.7 History

Every transition writes a `job_events` row (time, cycle, from, to, attempt,
runner, code). Attempts are rows of `job_attempts` (runner, claimed, ended,
outcome `succeeded | failed | lost | cancelled | deferred | interrupted |
stale`, code, digest). That history is what makes recovery checkable after
the fact.

## 7. Claiming, leases and heartbeats

- **Atomic claim.** One write transaction: rule E for all running jobs, then
  one `UPDATE … WHERE id = (SELECT … LIMIT 1) RETURNING …` (M§8.1 [Model])
  over `queued` jobs with `availableAt ≤ now` in the runner's scope and
  processor version. Order: priority (interactive > new head > backfill),
  then `availableAt`, then id. The generation and token hash are written in
  the same statement, before the answer leaves.
- **Defaults** (PD-6): lease 60 s, heartbeat every 15 s (three may be lost),
  wall clock per attempt 10 min (the generator's existing default). A runner
  stops renewing once its wall clock is exceeded and kills the worker.
- **Heartbeats come from the runner parent**, whose event loop is free while
  the worker works. They carry the latest progress (section 16).
- **Idle runners long-poll**: a claim with nothing to do waits up to 25 s and
  returns 204; an enqueue wakes waiting claims in-process. One waiting claim
  per runner (a second gets 429).

### 7.1 Stale workers

1. Every runner call names the job and carries the attempt's token. The API
   compares its SHA-256 with the stored hash, and the runner id with the
   lease owner, inside the write transaction, after rule E (T10).
2. A runner acts on the **code** in a 409 answer, never on the status alone
   (third review). 410, and 409 `stale` or `digest_conflict`, on any call:
   it kills its worker if one still runs, discards the result and cleans up.
   The one exception is **409 `result_in_progress`**, which only the
   `result` call returns: the attempt is still current, and an earlier
   request of the same runner holds its reservation. The runner keeps the
   result, keeps heartbeating and resends after `Retry-After`, as the receipt
   rules of section 10.4 say. A 409 with any other or no code is treated as
   `stale` (discarding is always safe: the lease expires and the job is
   retried).
3. A result is accepted only if its envelope's generation equals the
   attempt's generation and its key and base equal the job's (T6).
4. Publication happens only from `publishing`, which no claim can take, under
   the store's `KeyLock` held for that generation (section 10).

## 8. Failure codes, cancellation, runner-side recovery

### 8.1 Failure codes

The runner reports a code; **the API decides** what it means.

| Code (source) | Effect |
|---|---|
| `lore_unavailable`, `lore_error` (worker) | failure, retried |
| `timeout` (wall clock), `worker_crashed` (signal, abort, heap limit, any exit but 0/1) | failure, retried |
| `internal_error` (worker or runner) | failure, retried |
| `lost` (lease expired, rule E) | failure, retried |
| `operator_required` (the worker did not die; the runner kept its lock and work directory) | failure, retried on another runner; this runner stops claiming until an operator clears it |
| `store_locked`, `store_busy` (API, at claim or publication) | deferral, not a failure (section 6.4) |
| `publication_interrupted` (API) | interruption, not a failure |
| `identity_mismatch`, `repository_not_found`, `revision_not_found` | final: the repository changed; reconciliation decides (section 17) |
| `baseline_mismatch`, `report_too_large`, `invalid_report` (API validation), `forbidden_content`, `digest_mismatch` | final: deterministic for this input |
| `store_error`, `store_conflict`, `recovery_blocked` (API) | final: an operator must look (section 10) |

A heap-limit abort is deterministic and is retried anyway; three attempts
bound the waste.

### 8.2 Cancellation

`queued` → `cancelled` at once (T19). A `running` job gets `cancelRequested`
(T20); its next runner call answers 410 and ends it `cancelled` (T5); the
runner kills the worker's process tree (the existing kill and wait) and
cleans up. If the runner is gone, the lease expiry ends it `cancelled` (T8).
A `publishing` job can't be cancelled (T21).

### 8.3 Runner-side recovery

| Crash | What happens |
|---|---|
| Worker dies | The runner parent sees the exit, reports `worker_crashed`, deletes the work directory (now safe, M§7). |
| Runner parent dies (worker may survive) | The lease expires; the job is retried. On Windows the OS kills the worker with its parent (PR #12 finding); on POSIX the worker exits on IPC disconnect, or is found at the runner's restart. |
| Runner restart | The runner holds an exclusive lock on its work root (fail closed, like the data directory). Each work directory records the worker's pid and start time. On start, a leftover whose worker is gone is deleted; one whose worker still runs is reported and kept, and the runner refuses to claim (fail closed, as `generate.ts` does today). |
| Runner loses the API | It keeps heartbeating with backoff while its lease can still be valid; once 60 s have passed since the last successful heartbeat it kills the worker and discards the attempt (the API has expired it by then). If the API restarted, its first answer to the runner is 409 `stale`, or 410 if the job's cancel had been committed: every running attempt was ended at start (R0, section 10.3). |

API-side recovery (publication, store divergence) is section 10.3.

## 9. Idempotency and duplicates

- **Enqueue** is idempotent by key (T1/T2): a unique index; an existing job
  is returned (200), whatever its state.
- **Retry** and **replace** reuse the job row and start a new cycle.
- **Result submission** is idempotent per attempt. The runner sends the
  token and the envelope's digest (SHA-256 of the bytes) in headers; the API
  answers from those **before reading the body** where it can:

| Job state for this token | Same digest | Different digest |
|---|---|---|
| `running`, current, lease valid, no reservation for this attempt | upload admitted (section 10.4), then T6 or T28 | — |
| `running`, a request for this attempt already reserved (receiving, validating or waiting for T6) | 409 `result_in_progress`, `Retry-After: 2`; body not read; the runner resends later | same |
| `publishing` with this attempt | 202 `publishing`, `Retry-After: 2`; body not read | 409 `digest_conflict`; nothing changes |
| `succeeded` from this attempt | 200 `{ published, generation }` | 409 `digest_conflict` |
| `succeeded` external during this attempt | 200 `{ published: external, generation }` | 409 `digest_conflict` |
| anything else (requeued after deferral, interruption or expiry; failed; cancelled; other attempt; older cycle) | 409 `stale` (or 410 if it ended `cancelled` by this attempt's cancel) | same |

- The token hash and digest of a finished attempt are kept for these answers
  until the next cycle.
- **At-least-once execution.** After a lease expires two runners may process
  the same key. Only the current attempt can publish, so a duplicate costs
  time, not correctness.
- **Manual CLI runs** keep working (section 10.5).

## 10. Publication and the report store

### 10.1 Sequence

```text
runner: produce envelope (stage 1 split) with the attempt's generation, sanitized,
        validated, forbidden strings checked, ≤ 16 MiB
runner → API: POST result; headers: token, digest, Content-Length; body: envelope bytes
API (main thread):  authenticate, admit and reserve the attempt (section 10.4),
                    stream body → spool/<attempt>-<request>.part (exclusive), hash
API (publisher thread): parse, validateStoredReport, key/generation/base checks,
                        forbidden strings for the API's own paths and server URLs
API (main thread):  transaction T6: running → publishing, spool path recorded     [P1]
                    (or T28 if validation refused; reservation released either way)
API (publisher thread):
        KeyLock.acquire(key, generation)                                          [P2]
        decide (10.2) → publishReport: temp, fsync, rename, dir sync              [P3]
        release (only if the lock still names the generation)                     [P4]
API (main thread):  transaction T11/T12/T13/T14/T18; delete the spool file        [P5]
```

- **The runner's result is untrusted input.** The API re-validates
  everything the store requires, with the same shared functions, before
  publishing. A compromised runner can still publish false content for a job
  it really holds; scopes, attempt history and revocation limit and expose
  that (section 13).
- **The rename is the point of no return** (unchanged from PR #12). A failed
  directory sync after it is logged; the job still succeeds. This
  report-rename warning is the **one exception** to fail-closed directory
  durability: a failed sync after removing a lock, a lock staging file or a
  temporary file, or in recovery's durability barrier (stage 4a, F053),
  stops the completion from being committed. Recovery's barrier for a
  published report therefore covers the lock directory only and leaves the
  key's directory to the rename's own (warning-only) sync.
- **Compatibility.** Store layout, envelope schema and the read path are
  unchanged. CLI and runner reports are indistinguishable to readers.

### 10.2 Decisions inside publication (under the key lock)

| Situation at P2/P3 | Outcome |
|---|---|
| `KeyLock.acquire` throws `LockHeldError` (a CLI run, or a lock left by one) | deferral `store_locked` (T13/T14); the result is discarded |
| No report for the key | publish (T11) |
| A report exists, `replace` false | not replaced: read it (bounded read, `validateStoredReport`); valid → T12 with its generation; unreadable or invalid → `store_conflict` (T18), left untouched |
| A report exists, `replace` true, its generation = `replaceGeneration` | replace (T11) |
| A report exists, `replace` true, another generation (someone published after the replace request) | not replaced: T12 with that generation. A replace replaces exactly the report it was asked to replace. |
| `replace` true, no report any more | publish (T11) |
| Rename still `EPERM`/`EBUSY` after its retries (Windows: a reader holds the old report) | deferral `store_busy`; `publishReport` has removed its temporary file; the old report is intact |
| Any other error before the rename (disk full, permissions, untrusted store) | `store_error` (T18); `publishReport` has removed its temporary file |

The read of an existing report and the rename happen under the same key lock,
so no other writer that respects the lock can change the outcome between
them [Main: `publishReport` relies on the same rule].

### 10.3 Crash windows and recovery

**Exclusive ownership.** The job store lives in the API's data directory,
which `DataDirLock` makes exclusive to one process and **never takes over
automatically** [Main]. After a crash the API can start only once an
operator has deleted `lorehub.lock`, having checked the old process is gone
(existing behaviour, D016). Recovery runs at start, after taking that lock
and before any listener opens or the publisher thread starts; and in process,
for one job, after the publisher thread has exited (section 10.4). So
recovery never runs beside another publisher of the same job store.

The report store is configured separately (`reportsDir`) and is also written
by CLI runs, so the data-directory lock does not make it exclusive. Recovery
therefore acts only on files that name **a generation of a job this job store
has in `publishing`**: generation ids are 128 random bits, chosen and
recorded by this API before use (section 5), and nothing else writes them.
Everything else has an **unknown owner** and is never touched. Stage 4 also
records the API in `.locks/api-publisher.json` (created with `wx`; start
refused while it names another data directory), so that two APIs on one
report store, which is unsupported, are refused rather than tolerated.

**Start-up order.** At every start, after taking the data-directory lock and
before any listener opens, in this order (third review: R1 now runs first,
and R0 is defined against rule E and cancellation):

1. **R1, live-publisher preflight (read-only).** Recovery reads the key lock
   of every job in `publishing`, and **changes nothing** while doing so. If
   one parses, names that job's generation, names this host, and its pid is
   alive and is not this process, an older API (or another process with
   that pid) may still be writing this job store and the report store,
   although its data-directory lock was deleted. The API refuses to start;
   no job row, lock, temporary file or spool file has been changed (R0 has
   not run yet). The message names the lock and the pid; the operator checks
   and deletes the lock. (Pid reuse can cause a false refusal; that fails
   closed.)
2. **R0, no lease survives a start.** One transaction, with `now` read once,
   ends every `running` attempt. For each `running` job, in this precedence:
   1. `cancelRequested` set → `cancelled` (as T8), whatever the lease: a
      committed cancel is never turned into a requeue, a failure or an
      interruption;
   2. otherwise lease no longer valid (`now ≥ leaseExpiresAt`) → rule E as
      usual: `lost`, a failure (T9, with its backoff or `failed`);
   3. otherwise (lease still valid) → `interrupted` (T16/T17: requeued at
      once, or failed at the third interruption).

   R0 changes only `running` jobs. `queued` jobs keep `availableAt`; jobs
   already `cancelled` stay `cancelled` (terminal; never requeued by a
   start); `publishing` jobs go to R2 (a `publishing` job cannot carry a
   cancel, T21). After R0, a call with a token of an attempt that R0 ended
   `cancelled` gets 410, any other gets 409 `stale`; either way the runner
   kills its worker (section 7.1).

   Why R0: the API cannot tell a restart from a restore of an older job
   store. A backup taken while a lease was valid, restored before
   `leaseExpiresAt`, would otherwise make a token current again, possibly
   for an attempt whose work another attempt has since published. R0 makes
   that impossible whatever was restored, by any means. The cost is the
   in-flight work of each running attempt (seconds to minutes, W1).
   Cancellation survives a restart because it is committed state that R0
   reads first. A restore can only bring back what the backup holds: a
   cancel committed after the backup was taken is lost with the restore and
   must be issued again. Restoring is supported only while the API is
   stopped (the data-directory lock).
3. **R2**, the recovery rule below, for each job in `publishing`; then the
   reconciliation of the two stores; then all spool files are removed (no
   job is left in `publishing` and no request is in progress).

**Recovery rule for each job in `publishing`** (generation G). The published
report decides first; the lock never overrides it:

1. Read the key's report (bounded read, validation).
   - **Valid with generation G** → the rename happened and readers already
     see it: `succeeded` (T11), whatever state the lock is in. Then the lock:
     parses and names G → removed; missing → nothing; names another
     generation → left (not ours); **unreadable → left in place**, and the
     job records `lockLeft` with its path: `admin status` lists it, later
     publications of the key defer on it (`store_locked`) and a CLI run
     refuses on it, as today, until the operator removes it.
   - **Unreadable or invalid** → left untouched; the job ends
     `recovery_blocked` (T18); the lock and temporary files are left too.
   - **Missing or another valid generation** → the rename of G did not
     happen; continue.
2. Key lock file:
   - missing → nothing to do;
   - parses and names G → remove it (R1 has excluded a live owner);
   - parses and names another generation → not ours: leave it;
   - **unreadable (empty or partial: a crash between `open wx` and the
     write)** → it can't be attributed: leave it; `recovery_blocked` (T18).
     The operator sees the lock path through `lorehub admin status` and
     `LockHeldError`'s existing message, removes it after checking, then
     retries the job.
3. Temporary file `<version>.json.tmp-G` → ours: remove it. Temporary files
   of other generations → leave them (a CLI run's, maybe running); listed by
   `admin status`.
4. Then, unless `recovery_blocked`: interruption (T16/T17).

The same rule runs in process for one job after the publisher thread has
exited (section 10.4); R1 is then not needed (this process is the only
publisher).

| Crash point (section 10.1) | On disk afterwards | Recovery outcome |
|---|---|---|
| before P1 commits | spool file only; job `running` | R0: attempt interrupted, requeued; spool removed |
| after P1, before P2 | no lock, no temp | interruption, requeued |
| inside P2 (lock opened, record not written) | empty or partial lock | `recovery_blocked` until an operator acts |
| after P2, before P3 | lock naming G | lock removed, interruption |
| inside P3, before the rename | lock naming G, temp G (partial or complete) | both removed, interruption; the old report (if any) intact |
| after the rename, before P4/P5 | report G, lock naming G | `succeeded`, lock removed |
| after the rename, lock made unreadable (only possible if something else damaged it) | report G, unreadable lock | `succeeded`, lock left and listed (`lockLeft`) |
| after P4, before P5 | report G | `succeeded` |
| power loss after the rename, before the directory sync (POSIX) or with no sync (Windows: Node can't sync a directory) | the rename may be lost: old or no report | as above from what is on disk; if P5 had committed, reconciliation (below) finds the mismatch |

**Fewer blocked recoveries (PD-15).** Stage 4 changes `KeyLock.acquire` to
write the record to `.locks/<key>.lock.tmp-<generation>`, fsync it, then
`link` it to `.locks/<key>.lock` (atomic; fails with `EEXIST` like `wx`) and
remove the temporary name. A lock file then always holds a complete record.
The CLI uses the same class, so both benefit; the fail-closed contract
(never taken over, released only when it names the generation) is unchanged.
Locks written by older versions, and file systems without hard links, still
give `recovery_blocked` for a partial lock. [U: hard links on the target
file systems; atomicity of `link` on NTFS through Node.]

**Job store durability (PD-18).** WAL with `synchronous=NORMAL` survives a
process crash but may lose the last commits on power loss [A: SQLite's
documented behaviour, not tested here]. The job store uses
`synchronous=FULL`; the volume is tiny (W9). Even so, the job store and the
report store are two files without a shared transaction, so:

**Reconciliation of the two stores** (at start, after the rule above, and
every 10 min; also section 17):

| Divergence | Action |
|---|---|
| `succeeded` job, report missing | new cycle, requeued; event `report_missing` |
| `succeeded` job, report with another valid generation | `publishedGeneration` updated, `external` true |
| report with no job | recorded as `succeeded`, `external` true, only if discovery covers the repository; otherwise ignored |
| report unreadable or invalid | untouched; shown by the page as invalid (existing); listed by `admin status` |
| job store restored from an older backup | R0 has ended every running attempt (no restored token is current); the rows above repair the rest. A restored `succeeded` job whose report is newer becomes `external`; a restored `queued` job whose report now exists ends `succeeded`, `external` at its next publication (T12) |

Reconciliation never deletes or rewrites a report.

### 10.4 Bounded work in the API process

The API is one Node process: a slow upload or a large parse in a runner or
admin request would stall browsing (W11). Rules (defaults are PD-16):

- **Authenticate first.** Every runner and admin route authenticates in
  Fastify's `onRequest` hook, which runs before any body is read: the token's
  SHA-256 is looked up in an in-memory map (refreshed on runner add and
  revoke). Unknown → 401, connection closed, body never read.
- **Admit from headers.** The result route then requires, still in
  `onRequest`: `Content-Type: application/octet-stream`, a `Content-Length`
  (no chunked uploads: 411) of at most 16 MiB (413), the job id, lease token
  and digest headers. It runs the guards of T6 read-only (current token,
  valid lease, not cancel-requested) and the idempotency answers of section
  9; only a request that would be accepted goes on.
- **Reserve the attempt (revision 3).** Admission then takes a
  **reservation** for the attempt in an in-memory map on the main thread.
  Checking and taking it is one synchronous step on one thread, so two
  requests can't both take it. A request for an attempt that already holds a
  reservation gets 409 `result_in_progress` with `Retry-After: 2`, body not
  read (section 9). The reservation lasts through receiving, validation and
  the commit (T6 or T28) and is released when that transaction commits, or
  when the request is refused, or ends before its body is complete (a
  disconnect after that does not release it; see "Who owns the spool file"). After T6, the job's `publishing` state
  answers duplicates. This closes revision 2's gap: a second upload sent after
  the first had finished receiving, but before T6, could be admitted and write
  the same spool file.
- **Spool files are exclusive per request.** Each admitted request writes its
  own file, `spool/<attemptId>-<requestId>.part` (random request id; created
  with `wx`, 0600), never opened by another request.
- **Capacity is reserved at admission, all of it (third review).** Before
  reading the body, admission takes in one synchronous step on the main
  thread: (a) the receiving slot (`uploadSlots` 1), (b) **one of the 2
  downstream slots** (a result between "received" and "published":
  validating, waiting for T6, waiting for the publisher, publishing), and
  (c) the declared `Content-Length` bytes against the 48 MiB total. If any
  of the three is unavailable, it takes none and answers 503 with
  `Retry-After: 5`, body not read. So an admitted upload never waits for
  downstream capacity after its body has arrived, and the publisher's queue
  can never hold more than 2 results. Release: the receiving slot when the
  body has been received or the request ends early; the downstream slot and
  the bytes when the spool file is removed (below). Other runner and admin
  routes: JSON bodies of at most 4 KiB (heartbeat progress at most 2 KiB).
- **Who owns the spool file (third review).**

  | Phase | Owner | The file is removed when |
  |---|---|---|
  | receiving (not yet application-received, below) | the request | the connection closes or times out before the application has received the body: refused, no lifecycle change (the attempt stays `running`); the runner resends |
  | application-received, validating, waiting for the commit | the attempt's reservation, **not** the connection | T28 commits (refused result), or the transaction finds the attempt no longer current (409/410), or the API could not validate (503) |
  | from T6's commit | **the API's publisher**: the path is recorded in the job row in the T6 transaction, and the reservation hands the file over in the same synchronous step | after P5, or by recovery (section 10.3); never by the request |

  **The receipt boundary (accepted by the owner after stage 4a, PR #21
  decision 30).** The point from which a disconnect no longer matters is
  the *application's* receipt of the body, not the wire's or the HTTP
  parser's completion. The API has received a body when either holds:
  - the request stream has ended: Node has delivered every byte into the
    request's own bounded pipeline (byte counter and digest, then the spool
    writer), which then finishes whatever the connection does; or
  - the byte counter has counted all `Content-Length` bytes.

  Node's HTTP parser can complete a message while its last bytes still wait,
  unread, in the request's buffer under backpressure; if the socket then
  closes, Node destroys the request and those bytes are not delivered. Such
  an upload is **incomplete**, even though the parser had all of it: the
  spool file is removed after its writer has closed, the reservation is
  released, and the job store is not touched. The runner got no answer, so
  under I10 it resends the same bytes with the same digest while its
  conservative lease is valid, and the resend is admitted as any first
  request. The API does not buffer whole envelopes to narrow this window and
  does not read from a destroyed request or rely on the order of Node's
  internal listeners. Receipt is not acceptance: exact length
  (`Content-Length` bytes, no more, no fewer), the digest and validation are
  still required after it.

  From application receipt on, a client disconnect no longer cancels
  anything. Validation and the commit (T6 or T28) still happen, and the
  runner learns the outcome by resending (the answers of section 9). After
  T6, a disconnect, a lost 202 or a request
  timeout cannot remove the committed input: the cleanup path of the
  request deletes the file only while the reservation still owns it, and
  the handover happens on the main thread right after the commit returns,
  with no await in between, so no disconnect event can run in that gap.
  (This relies on the job store's commit being a synchronous call on the
  main thread, as `node:sqlite`'s `DatabaseSync` and `better-sqlite3` both
  are [A: stage 3 keeps it so].)
- **Stream, don't buffer; exact length.** The body is piped to the spool file
  with a byte counter and an incremental SHA-256; nothing of it is held in
  memory. HTTP ends the body at `Content-Length`, so more bytes can't belong
  to it. A digest that differs from the header → T28 with `digest_mismatch`.
- **Validation decides the lifecycle (revision 3).** The publisher thread
  validates the spool file before T6. One transaction then applies rule E
  and the guards:
  - valid and still current → T6 → 202;
  - refused (`invalid_report`, `forbidden_content`, `baseline_mismatch`,
    `report_too_large`, `digest_mismatch`, or a key or generation that isn't
    the job's → `invalid_report`) and still current → T28: `failed` with
    that final code → 422 with the code;
  - no longer current (the lease expired, or another attempt took over) →
    409, and cancel-requested → 410 and `cancelled` (T5), whatever the
    validation said;
  - the API could not validate (thread crash or timeout, its own fault) →
    503 with `Retry-After`; no lifecycle change; the runner resends.
- **The runner's receipt rules.**

  | Answer to `result` | Runner |
  |---|---|
  | 202 (T6) or 200 (already published) | done: clean up, claim the next job |
  | 422 | done: the API has recorded the failure |
  | 409 `stale`, 409 `digest_conflict`, 409 with another or no code, 410 | discard, clean up (section 7.1) |
  | **409 `result_in_progress`** (the only retryable 409), 503, no answer, connection error | resend the same bytes (same digest) after `Retry-After` or backoff, while the lease is valid; keep heartbeating |
  | 400, 411, 413 | a runner bug: report `internal_error` through `failure` |

  The runner's HTTP timeout for `result` is 5 min: 120 s to send, plus at
  most 2 results ahead of it at 60 s each, plus its own validation.
- **Cancel or expiry while a result is in flight.** A cancel commits T20;
  the result's transaction then answers 410 (T5) and the file and
  reservation are released. A lease that expires during upload or validation
  makes the transaction answer 409 (rule E).
- **Off the event loop.** Parsing, validation, the forbidden-string scan,
  `KeyLock`, `publishReport` and recovery's report reads run in **one
  long-lived publisher thread** (`node:worker_threads`, built in), one job at
  a time, with `resourceLimits.maxOldGenerationSizeMb` 512. The main thread
  does only SQLite transactions (small) and HTTP. M§8.3 [S]: the main thread
  paused 150–240 ms per 15 MiB inline and 1–3 ms with a thread (Linux).
  The thread is per process, so its memory counts against the API (61–106 MiB
  per 15 MiB result measured).
- **Publisher failure.** If the thread throws, exits or exceeds 60 s for one
  job, the API terminates it and waits for its `exit` event: a thread, unlike
  a process, cannot outlive that, and a message from it is never taken as
  its end. For a job in `publishing` it then runs the recovery rule of 10.3;
  a validation in progress answers 503 (above). Then it starts a new thread.
- **Timeouts.** Runner and admin listeners: `headersTimeout` 10 s,
  `requestTimeout` 120 s (16 MiB at no less than about 140 KB/s),
  `connectionTimeout` (idle socket) 30 s, which is longer than the 25 s
  long-poll, `keepAliveTimeout` 5 s, at most 64 connections, at most 4
  requests in progress per runner (429). Stage 4 also sets `headersTimeout`
  and `requestTimeout` on the browser listener, which has none today [Main];
  that changes merged behaviour and is part of PD-16.
- **The existing report lookup** still reads and parses a stored report of
  up to 16 MiB on the main thread (PR #13 measured a 214 ms pause for
  13.5 MiB). Unchanged here; a known risk (Q14).

### 10.5 Manual CLI runs beside the API

The CLI keeps its contract unchanged [Main]: it takes the same `KeyLock`,
refuses an existing report without `--replace`, and with `--replace` the last
writer wins.

| Case | Outcome |
|---|---|
| CLI holds the key's lock when the API claims or publishes | deferral `store_locked`: deferrals 1–9 requeue 30 s apart (about 4.5 minutes), the 10th fails the job; the CLI is unaffected |
| API holds the key's lock when the CLI starts | the CLI refuses (exit 3) with `LockHeldError`'s message naming the API's pid; run it again later |
| CLI published while a job was queued or running (no replace) | the job ends `succeeded`, `external` (T12) |
| CLI `--replace` while a replace job is active | if the CLI's rename comes first, the job finds another generation than `replaceGeneration` and does not overwrite it (T12) |
| A crashed CLI left a lock | the job's deferrals run out → `failed` `store_locked`; the operator deletes the lock as the existing message says, then retries the job |
| A crashed CLI left a temporary file or `.work/` directory | never touched by the API (unknown owner); listed by `admin status` |
| The CLI runs as another OS user than the API | refused by the store's existing trust checks (R4); the CLI must run as the API's user on the API host |

The CLI gains nothing in stages 1–4 but the stage 1 fixes and, with PD-15,
the atomic lock.

## 11. Runner: process model, limits, cleanup

```text
runner parent (no SDK)                         worker (SDK, differ)
  claim → work dir .work/<generation>/ (owner.json: pid, start)
  fork worker: stdio [ignore, pipe, pipe, ipc], own process group (POSIX),
       env: allow-list only (13.3), lower CPU priority, --max-old-space-size
  heartbeat every 15 s with progress.json  ◀── worker writes progress.json (bounded, replaced)
  wait: exit | wall clock | 409/410 | shutdown → tree kill → wait for exit (30 s)
  bounded read of report.json / failure.json
  produce envelope → POST result (retry on 503 or network error while the lease is valid)
  delete work dir (only after the worker's exit) → release work dir
```

| Limit | Default | Enforced by | Notes |
|---|---|---|---|
| Jobs per runner | 1 | runner loop | More runners, not more jobs per runner (W4, W7). |
| Wall clock per attempt | 10 min | runner kills the worker's tree (existing) | A surviving worker gives `operator_required`. |
| Worker memory | **OS limit** | Linux: cgroup v2 limit on the runner (systemd `MemoryMax` or the container's), 1 GiB proposed. Windows: none | M§4 [M]. Windows runners documented as unbounded (PD-11). |
| JS heap | 1 GiB | `--max-old-space-size` (existing) | Not the meaningful bound (W4). |
| Files compared, file size | 500, 64 MiB | core pre-checks (existing) | |
| Download per job | **new: 2 GiB** | core: sum of `size()` results before each read (additive option) | Not a hard disk or network bound. PD-10. |
| Disk | free-space pre-check 2 GiB (existing) | statfs | |
| Report | 16 MiB | worker, runner, API (existing checks) | |
| Worker output | stderr piped and drained into a 64 KiB log ring | runner | Never the null device (W6). |
| CPU | below normal priority | `os.setPriority` on the worker | W7. |

**Cleanup rule.** Only the runner parent deletes a work directory, and only
after the worker has exited (W5). The worker's `close()` becomes best effort
(stage 1). Leftovers: section 8.3.

## 12. Runner registration, authentication, protocol

- **Registration** is an admin action (section 13.4): `lorehub admin runner
  add <name> --servers <serverKey,…> [--repositories <id,…>]` creates a
  runner record and prints a token once. `runner list`, `runner revoke`.
  Rotation: add a new token, then revoke the old one.
- **Token**: 256 random bits, a bearer token, stored as SHA-256. Valid only on
  `/runner/v1/*`.
- **Scope**: the server keys (and optionally repository ids) whose jobs the
  API hands to this runner and accepts from it. It is a LoreHub scheduling
  rule, not a Lore permission (section 13.6). A revoked runner's calls get
  401; its leases expire normally.
- **Lore credentials are never handed out by the API.** Each runner has its
  own configuration of Lore servers (server key → URL) and its own Lore
  identity once authenticated Lore is supported (T003). Jobs carry the server
  key, repository id, name hint and revision; the runner maps the server key
  to its own URL and refuses jobs for servers it does not know.
- **Protocol version** is part of every request; unsupported versions get
  426; runners of another processor version get no jobs.

| Call | Request | Answers |
|---|---|---|
| `POST /runner/v1/claim` | JSON `{ protocol, processorVersion, handlers, servers }` | 200 `{ job: { id, key, repositoryName, baseline, limits }, cycle, attempt, generation, leaseToken, leaseExpiresAt }`; 204 after up to 25 s; 429 one claim already waiting |
| `POST /runner/v1/jobs/{id}/heartbeat` | JSON `{ leaseToken, progress? }` | 200 `{ leaseExpiresAt }`; 200 `{ state: "publishing" }`; 409 stale; 410 cancelled |
| `POST /runner/v1/jobs/{id}/result` | headers `Authorization`, `X-LoreHub-Lease-Token`, `X-LoreHub-Digest`, `Content-Length`; body the envelope bytes | section 9 and the receipt rules of 10.4: 202, 200, 409 (`stale`, `digest_conflict`, `result_in_progress`), 410, 411, 413, 422 (code), 503 with `Retry-After` |
| `POST /runner/v1/jobs/{id}/failure` | JSON `{ leaseToken, code }` | 200; 409 stale; 410 cancelled |

## 13. Trust boundaries and isolation

### 13.1 Boundaries

| Boundary | Authentication | What crosses | Controls |
|---|---|---|---|
| Browser → browser listener | none (loopback only: bind, peer and Host checks, as merged) | page requests; later a "generate" request | No runner or admin routes. A state-changing route (SD-9, later) also requires a custom header and a same-origin `Origin`, checked in `onRequest`. |
| Operator → admin listener | admin token from a file in the data directory | enqueue, cancel, retry, replace, status, runner records | Loopback only, always; section 13.4. |
| Runner → runner listener | per-runner bearer token; TLS when not loopback | claims, heartbeats, results, failures | Runner routes only; authentication and admission before the body (10.4); token, owner, state and generation checked in one transaction; the result re-validated. |
| API → Lore | Lore's own (none on the sandbox; T003) | browsing and metadata | Configured servers only (existing). |
| Runner → Lore | the runner's own read-only Lore identity | metadata and the compared files' content | The runner's configured servers only; content parsed only in the worker. |
| Runner parent ↔ worker | process boundary | one job (IPC, one way); results as files | Bounded reads; the worker never sends messages (existing). |
| API → persistence | OS file permissions | job store, report store, spool, tokens, TLS key | Owned by the API's OS user, mode 0700 directories, 0600 secrets. R4 unchanged. |

### 13.2 Isolation profiles (PD-17)

A separate process is a boundary for crashes, memory and the event loop. It
is **not** a permission boundary: a child process runs as the same OS user
and, by default, inherits the parent's whole environment (as the generator's
worker does today [Main]). Revision 1 said runners "never open" the stores;
under the same OS user that is a property of the code, not something the OS
enforces. Three profiles, stated plainly:

| Profile | How | What a compromised runner or worker (for example a parser exploit in an asset) can reach | For |
|---|---|---|---|
| **A. Supervised, same OS user** | The API starts one runner child | Everything the API's user can: job store, report store, spool, admin and runner tokens, TLS key, browser clones | Development and the private sandbox only. Documented as such; `lorehub` prints a warning when started this way with a non-loopback runner listener configured. |
| **B. Separate OS user, same host** (recommended for real projects on one host) | A service (systemd unit, Windows service) runs the runner as `lorehub-runner`, which has no access to the API's data and report directories (0700, owned by the API's user); its own config, token file (0600) and work root; connects over loopback | Its own token and Lore identity, its work root, the loopback listeners (which require tokens it lacks) | Single-host installs with real assets |
| **C. Separate container or machine** | Compose service or remote host (section 15) | As B, plus only the network paths given to it | Compose; processing machines |

In every profile the runner keeps its own Lore identity, and the asset bytes
are parsed only in its worker.

### 13.3 What a runner inherits

| Secret or setting | Profile A | Profiles B and C |
|---|---|---|
| Environment | An explicit allow-list (`PATH`, `SystemRoot`, `TEMP`/`TMP`/`TMPDIR`, `HOME`/`USERPROFILE`, `LANG`, `LOREHUB_RUNNER_CONFIG`); never `NODE_OPTIONS` (it can preload code), the API's configuration, tokens or Lore credentials | its own service environment |
| Runner token | written to the child's stdin once at start; never in argv (visible to other users) or the environment | its own token file, 0600 |
| Admin token, TLS key, job store, report store | not given; **still readable** through the shared OS user (that is profile A's accepted risk) | no access (file permissions) |
| Lore credentials (when T003 lands) | the runner's own configuration file; the API's never passed | its own |

The runner applies the same allow-list again when it forks its worker
(stage 1 changes the generator's fork to pass `env`, which also stops the
worker from inheriting unrelated secrets of whoever runs the CLI).

### 13.4 Admin transport (PD-8)

The admin CLI talks to an **admin listener**: a third Fastify instance, bound
to loopback only (the configuration refuses anything else, as for the
browser listener), with the same peer and Host checks, and an **admin token**
the API creates at first start in `<dataDir>/admin.token` (0600). Whoever can
read the data directory is admin, which is no more than the existing trust
model already grants (they could edit the job store). On Windows the file's
protection is the data directory's inherited ACL; Node cannot check it, so
the documentation requires a data directory in a profile other users can't
read [A].

Rejected alternatives: the CLI writing SQLite directly (two writers; the
API's in-memory wakeups and publication would be bypassed); admin routes on
the browser listener (no authentication there, and browser-reachable); a
Unix socket or named pipe (works in Node, but differs per platform, and a
named pipe's default ACL needs native code to tighten). In Compose the
operator runs `docker compose exec api lorehub admin …`, which reaches the
container's loopback.

### 13.5 TLS for the runner listener (PD-4)

- **Loopback bind**: plain HTTP (the token still required).
- **Any other bind**: refused unless a certificate and key are configured
  (no "trusted network" switch). TLS 1.2 minimum (`minVersion` set
  explicitly), the key file 0600.
- **The runner verifies the server**: against a configured CA file or the
  system store, with hostname verification; there is no option to disable
  verification. It uses `node:https` with `ca` (built in). Node's global
  `fetch` cannot take a per-request CA without the `undici` package, which is
  why `fetch` is not used.
- **A TLS-terminating reverse proxy** is allowed only on the API host,
  forwarding to the loopback-bound listener. `trustProxy` stays false: a
  runner is identified by its token, never by an address.
- Client certificates (mutual TLS) are a possible later addition, not a
  substitute for tokens.

### 13.6 Runner scopes are not Lore authorization

- A runner's **scope** decides which jobs LoreHub hands to it and accepts
  from it. It grants no access to Lore and restricts none.
- **Lore authorization** is enforced only by the Lore server, against the
  runner's own Lore identity. Today the sandbox has no authentication (T003):
  any process that can reach it can read every repository on it, whatever
  its LoreHub scope.
- So: (1) a job in scope that the runner's Lore identity cannot read fails
  with a Lore error (which code the SDK returns for "access denied" is
  unverified [U], T003); (2) a published report shows content-derived data to
  everyone who can open LoreHub, which has no user accounts yet, so a
  runner's Lore read access must not exceed what LoreHub's audience may see;
  (3) the API's browsing identity and each runner's identity are separate
  and never exchanged; (4) a compromised runner can claim only jobs in its
  scope and publish only for jobs it holds (Q6).

## 14. Persistence

### 14.1 What has to be stored

Jobs, attempts, events, runner records (small rows; a few per revision) and
reports (files, 0.2–1.1 KB per changed file, up to 16 MiB each, already in a
reviewed store). Needed operations: an atomic claim with lease expiry,
uniqueness by key, token-fenced updates, indexed status reads per revision,
due-retry and discovery queries, crash recovery, backup and restore. One API
process writes; volume is tens to thousands of jobs a day (W9).

### 14.2 Options

| Criterion | Filesystem only (extend the report store) | SQLite (job metadata) + existing report store | PostgreSQL/JSONB |
|---|---|---|---|
| Durability | Atomic rename per file; directory sync on POSIX only; a transition touching job, attempt and report is several files | Transactions with WAL (`synchronous=FULL`, PD-18); one file | Transactions, WAL, point-in-time recovery |
| Atomic claim and lease expiry | Lock files with expiry takeover (the race the PR #6 review rejected), or every transition serialized in memory and persisted per file | One `UPDATE … RETURNING` in a write transaction (M§8.1 [Model]) | `SELECT … FOR UPDATE SKIP LOCKED` |
| Uniqueness / idempotency | By file name (`wx`), per key | Unique index | Unique index |
| Status and scheduling queries | Directory scans | Indexed queries | Indexed queries |
| Concurrency | One process | One writer at a time; ~2,600 claims/s with contention [Model] | Many writers |
| Deployment | Nothing new | A file in the data directory | A database server to install, configure, upgrade and secure |
| New runtime dependency | none | `node:sqlite` (built in; experimental) or `better-sqlite3` (native npm package) (PD-2) | `pg` driver |
| Schema migration | Hand-written file format versions | Forward-only SQL migrations with a `schema_version` row | Same, with a migration tool |
| Backup / restore | Copy the directory (consistent only when stopped) | Online `VACUUM INTO` plus a copy of the report store; reconciliation repairs divergence (10.3) | `pg_dump` plus the report store |
| Main risks | Reimplementing transactions and recovery by hand | Must sit on a local disk; `node:sqlite` API churn | Operational weight; concurrency nobody needs here |

Both database options still have two stores (jobs and report files) without a
shared transaction; section 10.3 handles that divergence the same way for
either.

### 14.3 Recommendation (PD-1)

**SQLite for job metadata; reports stay in the existing filesystem store.**

- It gives the claim, lease and fencing rules transactions and constraints,
  with nothing to install.
- Keeping reports as files reuses the merged publication and read path and
  keeps manual CLI reports working.
- The job rules live in `packages/jobs` behind a `JobStore` interface (with
  an in-memory implementation for tests).
- No ORM, no broker.

**Driver (PD-2).** `node:sqlite` adds no dependency but is experimental in
Node 22 (behind `--experimental-sqlite` on 22.12) and would raise the engine
floor from 22.6 to 22.13. `better-sqlite3` is stable but a native dependency.
Recommendation: `node:sqlite` with the floor raised, behind the `JobStore`
interface. The owner decides; the stage 3 acceptance includes the supported
patch release, package and CI checks, and type availability (`@types/node`
in the repository is 22.20 and has `node:sqlite` types).

## 15. Deployment

### 15.1 Single machine (default)

```text
one host:  Lore server (separate, as today)
           lorehub API process ── browser listener 127.0.0.1:4300
                               ── runner listener  127.0.0.1:4301 (runner tokens)
                               ── admin listener   127.0.0.1:4302 (admin token)
                               ── data dir: clones, job store, spool, tokens (0700)
                               ── reports dir (0700)
           lorehub runner: profile A (child of the API, sandbox only) or
                           profile B (service as its own OS user)
```

### 15.2 Docker Compose (one host)

Container loopback is per container: a runner listener bound to 127.0.0.1 in
the `api` container cannot be reached from a `runner` container on a Compose
network, and binding it to the Compose network would need TLS (section 13.5).
Revision 1 said both "loopback" and "the Compose network"; that was
contradictory.

Recommended: the `runner` service uses `network_mode: "service:api"`. It
shares the `api` container's network namespace, so the runner listener stays
bound to loopback and needs no TLS, while the runner keeps its own
filesystem (no data or report volume mounted), its own non-root user and its
own memory limit (profile C). It can reach the API's other loopback
listeners, which need tokens it does not have, and the Lore server through
the same network. Alternative: a Compose network with TLS from a generated CA
(more setup; same rules as a remote host).

Open for the deployment stage (Q11): the merged browser listener refuses
non-loopback binds, and Docker publishes a port to the container's network
interface, not its loopback; publishing the browser to the host needs a proxy
in the same namespace or host networking (Linux only).

### 15.3 Primary host and a processing machine

```text
primary:    Lore server, lorehub API (+ job store, report store),
            runner listener on a LAN address with TLS (or behind a TLS proxy on the host)
processing: lorehub runner (profile C): API URL, CA file, token file,
            its Lore server config and read-only Lore identity, work root on local disk,
            memory limit (Linux)
```

The local runner can be disabled so the primary does no processing. Several
processing machines are several runners.

## 16. Status and progress on the revision page

- `ReportLookup` (api-types) gains an optional `processing` field, from the
  job store by key: `state`, `replacing` (this cycle is a replace),
  `claims` and `failures`/`maxAttempts`, `retryAt`, a `code` (worded by code
  in the UI, never free text), and progress `phase` (`queued | cloning |
  listing | comparing | publishing`) with `filesDone`/`filesTotal`. Additive:
  absent without a job. Rule E applies (a running job past its lease shows as
  retrying or failed, as the next transaction will make it).
- **Progress source**: the worker writes `progress.json` (bounded, replaced
  atomically); the runner sends it with each heartbeat; the API keeps only the
  latest. One optional callback in `buildCommitReport` (additive).

### 16.1 Polling (PD-9)

- The page polls a light status endpoint (job store only, no Lore listing;
  the key plus the repository id the page has already reconciled) every 3 s
  **while the state is in `ACTIVE` (queued, running, publishing)**. The test
  for "active" is the shared set of section 6.1, never a list in the page.
  Revision 1 polled only queued and running and would have stopped during
  publication.
- It stops when the state is terminal, when the visit ends (existing
  per-visit rules), when the repository id no longer matches (PR #14
  guards), after 30 minutes (then "still processing: refresh"), or after
  errors for 2 minutes (backing off 3 → 6 → 12 → 30 s; then "status
  unavailable: refresh").
- After a terminal state it makes **one** normal report lookup, whose existing
  reconciliation and replacement messages apply.
- Polling is new beside the "no polling" rule for branch metadata (F011, PR
  #9) and limited to job status.

### 16.2 Report availability during replacement

The store holds at most one report per key, and `publishReport` replaces it
by one rename [Main]. So readers see the old report or the new one, never
neither and never a partial one; temporary files have other names and are
never read. On Windows, a rename while a reader has the old file open is
retried for about a second, then deferred (`store_busy`) with the old report
intact.

| Situation | Lookup | Page |
|---|---|---|
| Replacement active (queued, running, publishing) | `available` with the old report, `processing.replacing` true | the old report as current, with "A new report is being made (state)" |
| Replacement succeeded | `available` with the new generation | PR #14's existing "report replaced" handling |
| Replacement ended `succeeded` external (someone else published first) | `available` with that generation | PR #14's existing handling (a new generation) |
| Replacement failed | `available`, the old report, `processing` `failed` with a code | the old report stays usable, with "Replacement failed (reason); this is the earlier report" |
| Replacement cancelled | as failed, `cancelled` | "Replacement cancelled; this is the earlier report" |
| First generation active, failed or cancelled | `missing` with `processing` | the existing "no report" view with the state or reason |
| Old report invalid, replacement active | `invalid` with `processing` | the existing invalid view with the state |
| Old report deleted by hand during a replacement | `missing` with `processing` | the job publishes (section 10.2) |

## 17. Later: automatic discovery, backfill, reconciliation (outline)

> Discovery is implemented in stage 7a, more simply than outlined here: per-branch checkpoints, oldest first, no priority, and no `repository_not_found` stop for the old id's jobs. See [discovery.md](../discovery.md). Backfill, retention and reconciliation remain later work.

- **Discovery** runs in the API process with the existing `LoreBrowser`
  limiter: for repositories marked for processing, every 60 s list branches
  (30–45 ms measured, M§3); for each moved head, walk history back to the
  last known revision, bounded per pass; enqueue with priority "new head".
- **Backfill** enqueues older revisions at the lowest priority, bounded, and
  pauses while other jobs wait.
- **Reconciliation** (section 10.3) also handles a repository id that
  disappears or a name that maps to a new id: stop its jobs
  (`repository_not_found`) and never reuse them for the new id (F020 rules).
- **Retention**: reports of old processor versions after a configured time;
  job history older than a limit.

## 18. Implementation plan

Each stage is its own PR, reviewed and authorized before the next. Stages 1–4
deliver one durable job end to end on one machine. Acceptance criteria named
**A33.n**–**A38.n** are listed in section 21.

### Stage 1: generator split and the two Windows defects

- **Scope.** (a) The worker's `openRevision` close becomes best effort when
  the parent owns the work directory; the parent keeps deleting after the
  worker's exit. (b) The worker's stderr becomes a pipe the parent drains to
  its own stderr, released on dispose like the IPC channel (F026). (c) The
  worker's environment becomes an allow-list (section 13.3). (d) Split
  `generate.ts` into "produce a sanitized envelope in a work directory" and
  "publish under the lock". No new dependency.
- **Acceptance.** All existing tests pass unchanged. On Windows, 20
  consecutive generations of a text-only revision succeed (today 9/12 fail,
  M§7); `report --store … 2>NUL` exits 0 and publishes; the fail-closed paths
  (surviving worker, cleanup failure) still exit 4; a variable set in the
  parent's environment and not on the allow-list is absent in the worker.
- **Limitations.** `openRevision`'s default close has the same race (the PR
  #13 `EBUSY` flake): fix it the same way or document it.

### Stage P (independent, after stage 1): one revision tree per side

- **Scope.** `openRevision` opens one storage handle and tree per side for
  `size()` instead of one per file.
- **Acceptance.** Same reports; synthetic r2 worker time falls (target: the
  8.9 s of size pre-checks to under 1 s); existing size tests pass; handles
  closed on every path.

### Stage 2: `packages/jobs`

- **Scope.** Key, states, `ACTIVE`/`TERMINAL`, counters, rule E, the
  transition table of section 6.5 as one pure function, failure
  classification, backoff, recovery decisions of 10.3 as a pure function of
  what is on disk, `JobStore` interface, in-memory store, fake clock.
- **Acceptance.** A33.1–A33.8, A33.11, A34.1, A34.12 and A34.14 (the pure
  decisions), A38.1.
- **Security.** Tokens compared by hash in constant time.

### Stage 3: SQLite job store

- **Scope.** The `JobStore` on SQLite (PD-2), schema and forward-only
  migrations, `synchronous=FULL`, `VACUUM INTO` backup command, the stage 2
  suite, multi-process claim tests.
- **Acceptance.** The stage 2 suite passes on both stores; a process killed
  in the middle of claims and transitions loses no committed change and
  leaves no half state; Windows and Linux (non-root); A33.9.

### Stage 4: one durable job end to end (single machine)

Possibly 4a (API side with a scripted fake runner) and 4b (`apps/runner`).

- **Scope.** Runner and admin listeners (loopback), tokens, admin CLI, the
  protocol of section 12, admission and timeouts (10.4), the publisher
  thread, fenced publication and recovery (10.2, 10.3), reconciliation, the
  atomic lock (PD-15), `apps/runner` with the stage 1 producer, profile A
  supervision and profile B documentation.
- **Acceptance.** Enqueue → claim → published report visible through the
  existing lookup and page; A33.10, A34.2–A34.13, A34.15, A34.16,
  A35.1–A35.14, A36.1–A36.6;
  Windows and Linux (non-root); live against the sandbox, read-only.
- **Security.** Tokens never logged; each listener serves only its routes
  (tested); body limits per route; the API never sends Lore credentials.
- **Limitations.** Loopback runner only; no page status yet; Windows runners
  without a memory bound.

### Stage 5: status and progress on the revision page

- **Scope.** `processing` in `ReportLookup`, the status endpoint, polling,
  progress (core callback), wording by code. Optionally the "generate" action
  with CSRF guards (SD-9).
- **Acceptance.** A38.2–A38.7.

### Stage 6: remote runners and deployment

- **Scope.** Non-loopback runner listener with TLS, the runner's own Lore
  configuration, Linux service with a memory limit, Docker Compose
  (`network_mode: "service:api"`), documentation, recovery tests across two
  machines.
- **Acceptance.** A36.7–A36.10; a runner on another machine processes a job;
  network loss mid-job → lease expiry and retry; the memory limit kills a
  worker over it and the job fails `worker_crashed`.
- **Security.** T003 (authenticated Lore) is a precondition for real
  repositories.

### Stage 7: discovery, backfill, reconciliation, retention

- **Scope.** Section 17.
- **Acceptance.** A push to the scratch repository (owner-approved scratch
  pushes only) is processed without an operator; backfill bounded and
  interruptible; a recreated repository never inherits old jobs.

## 19. Decisions requested

Revision 2 changed PD-4, PD-6, PD-7, PD-8, PD-9 and PD-13 and added PD-15 to
PD-18. Revision 3 changes PD-6 (counter semantics), PD-7 (R0, R1, report
first) and PD-16 (reservation, spool ownership, byte accounting, validation
outcomes). None is approved.

| ID | Decision | Recommendation | Alternatives |
|---|---|---|---|
| PD-1 | Persistence | SQLite for job metadata; reports stay in the existing file store | Files only; PostgreSQL/JSONB (section 14.2) |
| PD-2 | SQLite driver and Node floor | `node:sqlite`, engines raised to Node ≥ 22.13 | `better-sqlite3` (native dependency), keep 22.6 |
| PD-3 | Runner process model | Always a separate process | Runner loop inside the API process |
| PD-4 (rev. 2) | Runner listener | Separate listener, per-runner tokens; plain HTTP only on loopback; any other bind needs TLS, with no exception; Compose keeps loopback through `network_mode: "service:api"`; the runner verifies the certificate (`node:https`, CA file or system store) | TLS on the Compose network; a "trusted network" switch (rejected) |
| PD-5 | Job identity | `(serverKey, repositoryId, revision, baseline, processorVersion)`; limits a profile; store key unchanged | Limits in the key |
| PD-6 (rev. 3) | Lifecycle | Rule E; the transition table and precedence of sections 6.5–6.6 (cancel or result: first commit wins; results after expiry refused; no cancel during publication); lease 60 s, heartbeat 15 s; counters count outcomes and the limit-th outcome is terminal: failures 3 (2 delays: 30 s, 2 min), deferrals 10 (30 s apart), interruptions 3; at most 14 claims per cycle | Accept results after expiry until reclaimed (revision 1); cancel interrupting publication |
| PD-7 (rev. 3) | Publication and recovery | The API is the only automatic publisher, in a publisher thread, through `publishing` and `KeyLock`; replace by generation (compare-and-replace); at start a read-only preflight refuses the start if an old publisher may be live (R1), then no lease survives (R0: a committed cancel ends `cancelled`, an expired lease is `lost`, otherwise `interrupted`); recovery as section 10.3: only files naming its own `publishing` generations, a valid published report decides first, an unreadable lock is never removed (it blocks only when no report G exists); reconciliation never deletes reports | Never remove locks automatically (every API crash during publication needs the operator) |
| PD-8 (rev. 2) | Admin and browser actions | Admin listener on loopback with an admin token file; a page "generate" action later, only with CSRF guards | CLI writes SQLite directly; Unix socket / named pipe |
| PD-9 (rev. 2) | Page polling | Every 3 s while the state is active (queued, running, publishing), with the stop rules of 16.1 | No polling: manual refresh |
| PD-10 | Download budget per job | New additive core option, default 2 GiB | Keep today's implicit 64 GiB bound |
| PD-11 | Memory bound | OS limits: cgroup/container on Linux (1 GiB proposed); Windows runners documented as unbounded | Native Job Object helper; Linux-only runners |
| PD-12 | Retention | Old processor versions' reports deleted after a configured time | Keep everything |
| PD-13 (rev. 2) | Measurement scripts | Keep `scripts/measure/` outside CI, with the ownership rule of M§9 | Remove after review |
| PD-14 | Stage order | 1 → (P) → 2 → 3 → 4 → 5 → 6 → 7 | Merge 2 and 3; postpone P |
| PD-15 (new) | Atomic key lock | Stage 4: `KeyLock.acquire` writes a temporary record and links it into place, so a lock is never partial; contract otherwise unchanged; also used by the CLI | Keep create-then-write (partial locks after a crash always need the operator) |
| PD-16 (rev. 3) | API admission and timeouts | Section 10.4: authenticate in `onRequest`; a reservation per attempt from admission to commit; the receiving slot, a downstream slot and the bytes reserved together at admission; the publisher owns the spool file from T6 (no disconnect removes it); `409 result_in_progress` the only retryable 409; one exclusive spool file per request; declared bytes counted until the file is removed (48 MiB, one receiving, 2 between received and published); 503 with `Retry-After`; validation outcomes mapped to T6/T28/503; one publisher thread; listener timeouts, including new `headersTimeout`/`requestTimeout` on the browser listener | Parse on the main thread (blocks 150–240 ms per 15 MiB, M§8.3); a child process instead of a thread |
| PD-17 (new) | Runner isolation | Profiles A (sandbox only), B (separate OS user, recommended on one host), C (container or machine); environment allow-list; token on stdin | Profile A everywhere (a worker exploit owns the API's data) |
| PD-18 (new) | Job store durability | `synchronous=FULL` | `NORMAL` (faster; may lose the last commits on power loss) |

## 20. Risks and open questions

| # | Risk or question | Handling |
|---|---|---|
| Q1 | T002 (rare ~10 s first calls) is unexplained | Not reproduced in 21 fresh processes (M§3); leases don't depend on Lore latency. |
| Q2 | `node:sqlite` is experimental | Behind the `JobStore` interface; PD-2 alternative ready. |
| Q3 | Lore's index writes after calls return (M§7) may have other effects | Stage 1 fixes the generator; the browser's suspect-clone rules handle failed closes. |
| Q4 | Windows has no hard memory bound for runners | Documented (PD-11). |
| Q5 | No real large repository or real large assets measured (M§8.4) | Ask the owner for an approved larger test repository (T006) before stage 6. |
| Q6 | A compromised runner can publish false reports for jobs it leases | Scopes, attempt history with digests, revocation, replace requests. |
| Q7 | Clock jumps on the API host | Leases use the API's wall clock. A jump forward expires leases early (a retry); a jump back delays expiry. Keep the clock synchronized. |
| Q8 | The SQLite file on a network share | Unsupported; the data directory must be on a local disk. |
| Q9 | Authenticated Lore (T003); whether the SDK verifies Lore server certificates (unverified) | Preconditions for real repositories and stage 6. |
| Q10 | Criterion 28 | Remains unauthorized and unrun; nothing here depends on it. |
| Q11 | The browser listener can't be published from a container (15.2) | Decide in the deployment stage: proxy in the namespace, or host networking. |
| Q12 | What the SDK reports when Lore denies access (13.6) | Unverified; needs authenticated Lore (T003). |
| Q13 | Windows: token and key files rely on the data directory's ACL, which Node can't check | Documented requirement [A]. |
| Q14 | The existing report lookup parses up to 16 MiB on the main thread (PR #13: 214 ms) | Unchanged here; the same publisher-thread approach could serve reads later. |
| Q15 | Profile A (same OS user) gives a compromised worker the API's data | Sandbox only (PD-17). |
| Q16 | None of sections 6–16 is implemented: every guarantee there is a design claim until its acceptance criterion passes | Stages 2–6. |

## 21. Review findings F033–F038

For each finding: the correction, the rationale, the failure scenarios the
rules must handle, and the acceptance criteria a later implementation must
meet. The criteria are tests to write in the named stage; none exists yet.

### F033 (high): deterministic lifecycle

**Correction.** Sections 6.3–6.6 and 9: rule E (lease validity is
`now < leaseExpiresAt`, applied first in every transaction and read); a
complete transition table with ordered guards; precedence by commit order
(cancel or result, whichever commits first; no cancel during publication;
results after expiry always refused); three counters with separate limits
(3 failures with 2 delays; 10 deferrals; 3 interruptions) and cycles that
reset them; result idempotency answered per state from the token and digest.

**Rationale.** Revision 1 accepted a late result "until someone reclaimed",
so the outcome depended on sweep timing; it listed three delays for three
attempts; it counted `store_locked` "not as an attempt" without a separate
counter, so the next claim would count it anyway; and it left the answer to a
repeated result after a successful or ongoing publication open. A single
writer orders every event; making each rule a function of that order and of
the API's clock makes every interleaving have exactly one outcome.

**Revision 3.** The second review found that the counters' meaning was
ambiguous: section 6.4 said "limit 10" while T13 requeued the 10th deferral
and failed only the 11th, and A33.2 allowed 16 claims. Now every counter
counts outcomes, the limit-th outcome is terminal (L − 1 requeues), the
guards are written `counter + 1 < limit` / `= limit`, and claims per cycle
are at most 14 (section 6.4). Validation refusals have their own transition
(T28), and an attempt interrupted at API start counts as an interruption.

**Failure scenarios.**

| Scenario | Outcome |
|---|---|
| Cancel commits, then the result arrives | 410; `cancelled`; nothing published |
| Result commits (`publishing`), then cancel | cancel 409; publication completes |
| Result's commit transaction runs 1 ms after `leaseExpiresAt`, no sweep yet | 409; attempt `lost`; requeued with backoff or failed |
| Lease expires while cancel-requested | `cancelled` |
| Heartbeat after a reclaim by another runner | 409; the old runner kills its worker |
| Same result sent twice while publishing | second gets 202 without the body being read |
| Same result sent after success | 200 with the generation |
| Same token, different digest | 409 `digest_conflict`; nothing changes |
| A CLI holds the lock across every publication | deferrals 1–9 requeue; the 10th fails `store_locked`; `failures` unchanged |
| API restarts during publication (or while the job runs) three times | interruptions 1–2 requeue; the 3rd fails `publication_interrupted` |
| Two failures, then deferrals, then a third failure | 2 delays, deferrals requeue in between, the third failure is final |
| The result fails the API's validation | T28: `failed` with the code, 422 |
| Retry or replace while active | 409 `job_active` |
| Old-cycle token after a retry | 409 stale |

**Acceptance criteria.**

- **A33.1** Every row of 6.5 is a table test of the pure transition function,
  including the answer code.
- **A33.2** A property test runs random interleavings of claim, heartbeat,
  result, failure, cancel, retry, replace, sweep and clock advances (fake
  clock, at least 10,000 sequences) and checks: at most one valid lease;
  nothing published from a token that is not current at commit; no job lost
  (every job is in exactly one state); each counter ≤ its limit and equal to
  it only in a terminal state; claims per cycle ≤ 14.
- **A33.3** Determinism: the same event sequence and clock give the same
  states and answers whether or not sweeps are inserted between events.
- **A33.4** Cancel against result in both commit orders gives the two
  outcomes above.
- **A33.5** A result, heartbeat or failure whose transaction time is ≥
  `leaseExpiresAt` is refused with 409, with and without a reclaim.
- **A33.6** Three failures give exactly two delays (30 s, 2 min) and then
  `failed` with the last code.
- **A33.7** For each counter with limit L, outcome L − 1 requeues and outcome
  L is terminal with the counter's code (tested at L − 1 and L, alone and
  mixed with the other kinds); deferrals and interruptions never change
  `failures`; a claim-time deferral (T15) makes no claim.
- **A33.8** Every row of the idempotency table in section 9 is a test.
- **A33.9** (stage 3) A33.1–A33.8 pass unchanged on the SQLite store, and
  with two processes calling the store concurrently.
- **A33.11** (stage 2, third review) The runner's answer classifier is a pure
  function tested per answer: 409 `result_in_progress` → resend; 409
  `stale`, `digest_conflict`, an unknown code or no code, and 410 → discard;
  202, 200, 422 → done; 503 and network errors → resend while the lease is
  valid.
- **A33.10** (stage 4) Over HTTP with a fake runner: cancel during upload;
  repeated result during and after publication; result after expiry.

### F034 (high): crash-safe publication and recovery

**Correction.** Section 10: the publication sequence with numbered crash
points; decisions under the key lock, including replace by generation;
recovery made exclusive by the existing data-directory lock and restricted to
files naming the job store's own `publishing` generations; unreadable
(partial) locks, live pids and invalid reports block recovery for the
operator; temporary and spool files handled per owner; `synchronous=FULL`;
reconciliation of the two stores that never deletes reports; manual CLI
coexistence (10.5); an atomic lock creation proposed for stage 4 (PD-15).

**Rationale.** Revision 1 said "a key lock left by the dead API names that
attempt's generation, so the API removes it". On main, `KeyLock.acquire`
creates the file and then writes it, so a crash can leave a lock that names
nothing, and nothing in revision 1 said what makes recovery exclusive. The
existing contracts already give what is needed: the data-directory lock is
exclusive and never taken over; generation ids are unique and chosen before
use; `publishReport` checks "no report yet" under the lock and renames
atomically. Recovery that only touches what names its own generation keeps
the store's fail-closed rule for everything else.

**Revision 3.** The second review found two gaps. (1) A job store restored
from a backup taken while a lease was valid, before that lease expired,
would make the old token current again. Now no lease survives any start
(R0), whatever was restored and however. (2) The rule did not say what wins
when report G exists but the lock can't be removed safely. Now the valid
published report decides first (`succeeded`), an unreadable lock is left in
place and listed, and evidence of a live old publisher (a lock naming one of
our generations with a live pid on this host) stops the whole start before
anything changes (R1), instead of blocking one job.

**Third review.** R1's preflight now runs before R0 and changes nothing when
it refuses; R0 honours a committed cancel first, then rule E, then
interrupts (section 10.3); A34.14–A34.16.

**Failure scenarios.** The crash table of 10.3 (nine crash points), the CLI
table of 10.5, and:

| Scenario | Outcome |
|---|---|
| Two APIs started on one data directory | the second refuses to start (existing `DataDirLock`) |
| Two APIs, two data directories, one report store | the second refuses to start (`api-publisher.json`) |
| Old API hung, its `lorehub.lock` deleted by mistake, new API starts | a lock naming G with a live pid on this host → the start is refused (R1); nothing changed |
| Job store backed up while attempt A held a valid lease; A later published; the backup is restored within A's lease | R0 ends A as `interrupted` before any listener opens: A's token gets 409; recovery and reconciliation see report A and record it (`external` or `succeeded`); nothing republished over it |
| Report G published, lock unreadable (damaged after the rename) | `succeeded`; the lock left and listed (`lockLeft`); later publications of the key defer on it |
| Report G invalid, lock names G | `recovery_blocked`; neither touched |
| A running job's cancel committed, then the API restarts | R0: `cancelled`, not requeued; the runner gets 410 |
| A live old publisher's lock and running jobs at start | refused by R1 before R0: nothing changed |
| Existing report unreadable when a job publishes without replace | `store_conflict`; the report untouched |
| Job store restored from backup, reports newer | reconciliation records them `external`; no report deleted |
| Power loss after a committed `succeeded`, rename lost | reconciliation requeues (`report_missing`) |

**Acceptance criteria.**

- **A34.1** (stage 2) The recovery decision is a pure function of (job,
  report, lock, temporary files, this host and pid, pid liveness); every row
  of the 10.3 crash table and the scenarios above is a table test.
- **A34.2** (stage 4) Fault injection stops the API (process kill) at each
  crash point P1–P5, on Windows and Linux; after a restart each case ends as
  the crash table says; no report is ever partial, missing where one existed
  before a replacement, or removed.
- **A34.3** An empty lock file and a truncated JSON lock file each give
  `recovery_blocked`, are left in place, and `admin status` shows their paths.
- **A34.4** A lock naming another generation, and a temporary file of another
  generation, are never removed by recovery or reconciliation.
- **A34.5** A lock naming G whose pid is alive on this host and is not the
  API → the start is refused and the job store, locks and files are unchanged
  (R1).
- **A34.6** Replace by generation: a CLI `--replace` between the replace
  request and the job's publication is not overwritten (T12).
- **A34.7** The CLI tests from PR #12 pass unchanged; a CLI run against a lock
  held by the API refuses with exit 3; the API defers on a CLI's lock.
- **A34.8** A second API on the same data directory, and on the same report
  store with another data directory, refuses to start.
- **A34.9** Reconciliation handles each divergence row of 10.3 in tests and
  never deletes or rewrites a report file.
- **A34.10** With PD-15: a process killed between the lock's temporary write
  and the link leaves no `<key>.lock`; recovery removes the temporary record
  only if it names G.
- **A34.11** Restore: copy the job store while an attempt's lease is valid,
  let the attempt publish, stop the API, restore the copy, start within the
  original lease: the old token gets 409 on every call; the job ends as
  reconciliation says; the report file is byte-identical before and after.
- **A34.12** Report G valid with an unreadable lock, report G valid with a
  lock naming G, report G invalid: `succeeded` + lock left and listed;
  `succeeded` + lock removed; `recovery_blocked` + nothing touched.
- **A34.13** R0: after any start, no attempt that was `running` before it is
  current; each is ended exactly once, as R0's precedence says.
- **A34.14** (stage 2, third review) The start-up function is pure and tested
  per case: a running, cancel-requested job with a valid lease and with an
  expired lease → `cancelled` (never requeued, no counter changed); an
  expired lease without cancel → `lost` (a failure, with backoff or
  `failed`); a valid lease → `interrupted`; a `queued` or `cancelled` job →
  unchanged; when R1 finds a live owner, the function returns "refuse" and
  no change at all (R0 is never computed).
- **A34.15** (stage 4, third review) With a lock naming a `publishing` job's
  generation and a live pid of another process on this host, and other jobs
  `running` (one cancel-requested), the start is refused and the job store
  file, every lock, temporary and spool file are byte-identical afterwards.
- **A34.16** (stage 4, third review) Restart with a running job whose
  cancel was committed: after the start the job is `cancelled`; the old
  runner's next heartbeat gets 410 and it kills its worker; a retry request
  is then needed to run the job again.

### F035 (high): bounded work in the shared API process

**Correction.** Section 10.4: authentication and admission in `onRequest`
before any body is read; one upload at a time, 2 results waiting, 48 MiB of
spool in total, 503 with `Retry-After` beyond; bodies streamed and hashed to
disk; parse, validation and publication in one long-lived publisher thread;
timeouts and connection limits on every listener, including the browser
listener, which has none today; a mixed-load test before stage 4 is accepted.

**Rationale.** A per-upload 16 MiB cap bounds one request, not several at
once, and revision 1 parsed results in the API process that also serves the
browser. M§8.3 [S] measured the cost: 150–240 ms of blocked event loop per
15 MiB result inline, 1–3 ms with a worker thread (Linux). Fastify's hooks
make it possible to refuse before the body is read, and main sets no request
timeouts, so a slow client could hold a connection forever.

**Revision 3.** The second review found that one upload slot did not stop a
duplicate request for the same attempt once the first had finished
receiving but before T6, and that both would write `spool/<generation>`.
Now each attempt holds a reservation from admission to its commit, each
request writes its own exclusive spool file, the declared bytes are counted
in every phase until the file is removed, a short body or a disconnect is
defined, and every validation outcome maps to one transition (T6, T28) or
to "API's fault, resend" (503), with the runner's receipt rules (10.4).

**Third review.** Admission now reserves a downstream slot with the
receiving slot and the bytes, so an admitted upload never waits after its
body arrives; from T6 the publisher owns the spool file and no client
disconnect can remove it; `409 result_in_progress` is the one retryable 409
(sections 7.1, 10.4); A35.12–A35.14, A33.11.

**Failure scenarios.**

| Scenario | Outcome |
|---|---|
| Unauthenticated 16 MiB POST | 401 from `onRequest`; body not read |
| Authenticated upload for a stale token | 409 before the body |
| Two runners upload at once | the second gets 503 `Retry-After: 5` |
| The same attempt's result sent again while the first is receiving, validating, or received but not yet committed | 409 `result_in_progress`, body not read; one spool file; the first decides |
| The same result sent again after T6 | 202 or 200 from the job's state (section 9) |
| Upload stalls (slow client) | `requestTimeout` 120 s closes it; spool file removed; reservation released; attempt still `running` |
| The connection closes before the application has received the body (fewer than `Content-Length` bytes, or the parser complete but bytes still unread behind backpressure) | refused; file removed; reservation released; attempt still `running`; the runner resends the same bytes and digest |
| The connection closes after application receipt (stream ended or all bytes counted), before T6 | validation and T6/T28 still happen; the resend gets the outcome |
| The connection closes after T6, or the 202 is lost | the publisher keeps the spool file until P5; the resend gets 202 or 200 |
| Both downstream slots taken, receiving slot free | 503 before the body |
| The digest differs | T28 `digest_mismatch`, 422 |
| Validation refuses the envelope | T28 with the code, 422 |
| Cancel or lease expiry during validation | 410 `cancelled` or 409; file and reservation released |
| Publisher thread crashes during validation | 503; attempt unchanged; resend |
| Publisher thread runs out of memory or hangs while publishing | terminated; recovery for that job; a new thread |
| Many idle connections | `maxConnections` 64 and `headersTimeout` 10 s bound them |

**Acceptance criteria.**

- **A35.1** Unauthenticated, stale, oversize, chunked and wrong-type uploads
  are answered without reading the body (tested by sending headers only and
  asserting the answer arrives while the body is unsent).
- **A35.2** Admission: with an upload in progress a second (other attempt)
  gets 503 with `Retry-After`; the reserved bytes, summed over every phase,
  never exceed 48 MiB, and the spool directory never holds more than the
  reserved bytes (asserted continuously under a concurrent upload test).
- **A35.9** Duplicate interleavings for one attempt, each a test: a second
  request during receiving, during validation, between validation and T6,
  and after T6; each gives the answer of section 9; exactly one spool file
  is ever created per admitted request and never two for one attempt at once;
  the first request alone decides the outcome.
- **A35.10** Exact length: a body shorter than `Content-Length` followed by
  a disconnect, and a stalled body, each leave no spool file, no
  reservation and no lifecycle change.
- **A35.11** Validation outcomes: valid → T6/202; each refusal code →
  T28/422 with that code; validation in progress when a cancel commits →
  410; when the lease expires → 409; publisher thread killed during
  validation → 503 and the attempt unchanged.
- **A35.12** (stage 4, third review) Downstream capacity at admission: with
  the receiving slot free but both downstream slots taken, a new upload gets
  503 before its body is read; with all slots free, admission takes the
  receiving slot, a downstream slot and the bytes together; an admitted
  upload is never refused or kept waiting for capacity after its body
  arrives; the publisher queue never exceeds 2 (asserted continuously).
- **A35.13** (stage 4, third review; receipt boundary as accepted after
  stage 4a) Client disconnect on either side of application receipt and of
  T6, each a test: before the application has received the body, including
  a parser-complete body whose last bytes are still unread behind
  backpressure → spool file removed after its writer closed, slots and bytes
  released, attempt still `running` with no history entry, and a resend of
  the same bytes and digest is accepted; after application receipt (the
  request stream ended, or every declared byte counted) and before T6 →
  validation and T6 (or T28) still happen and the resend gets the state's
  answer; after T6 (including a lost 202) → the spool file stays until P5,
  publication completes, the resend gets 202 or 200.
- **A35.14** (stage 4, third review) The runner, against a fake API,
  resends on 409 `result_in_progress` and keeps heartbeating, and discards
  on 409 `stale` and `digest_conflict`.
- **A35.3** Peak heap of the main thread does not grow with upload size
  (a 16 MiB upload streamed, not buffered).
- **A35.4** Mixed load (Linux, non-root, and Windows): the M§6 browsing loop
  while a fake runner sends back-to-back 16 MiB results for 60 s. Main-thread
  longest pause ≤ 50 ms (Linux; on Windows ≤ 2 × timer resolution); browsing
  p50 within 20% and p99 within 100 ms of the same loop without uploads; API
  RSS ≤ baseline + 256 MiB; no 5xx but the designed 503s; no spool leftovers.
  These thresholds are proposals; the stage 4 PR reports the measured values
  against them.
- **A35.5** Each listener's timeouts are set (tested with a slow client:
  headers sent over more than 10 s are refused).
- **A35.6** A publisher thread killed mid-publication leads to the recovery
  outcome of the corresponding crash point; the API acts only after the
  thread's `exit` event.
- **A35.7** A lookup of a 16 MiB report (existing path) is measured beside
  the above and reported (Q14), not required to change.
- **A35.8** At most one waiting claim per runner; a second gets 429.

### F036 (medium-high): isolation, credentials, transport

**Correction.** Section 13: isolation profiles A/B/C stated by what a
compromised runner can reach; an environment allow-list and the token on
stdin for profile A, also for the generator's worker (stage 1); an admin
listener on loopback with an admin token file; TLS rules with no plain-HTTP
exception off loopback and certificate verification in the runner; Compose
through a shared network namespace so that loopback stays true (15.2); scopes
explicitly separated from Lore authorization (13.6).

**Rationale.** A child process shares its parent's OS user, so revision 1's
"runners never open the stores" was not enforced by anything, and the worker
inherits the whole environment today [Main]. Revision 1 left the admin CLI's
transport undefined and described a Compose runner listener that was both
loopback-only and reachable from another container, which Docker networking
does not allow without TLS or a shared namespace. Scopes only steer
scheduling; the Lore server alone decides what a runner may read.

**Failure scenarios.**

| Scenario | Outcome |
|---|---|
| Parser exploit in a profile A worker | can read the API's data (accepted, sandbox only); in B or C it cannot |
| A secret in the API's environment | not passed to the runner or the worker (allow-list) |
| `NODE_OPTIONS` set in the API's environment | not passed (it could preload code into the runner) |
| Admin token read by another local user on Windows | prevented only by the data directory's ACL [A] (Q13) |
| Runner listener configured on 0.0.0.0 without a certificate | the API refuses to start |
| Runner configured with a wrong CA or a wrong host name | connection refused by the runner; no plaintext fallback |
| Runner scoped to server X, but its Lore identity can read server Y | it is never given Y's jobs; it can still read Y directly (Lore's decision) |

**Acceptance criteria.**

- **A36.1** (stage 1 and 4) A variable outside the allow-list, including
  `NODE_OPTIONS`, is absent in the runner child and in every worker.
- **A36.2** The runner token never appears in argv, the environment or logs
  (tested by inspecting the child's argv and environment).
- **A36.3** The admin listener refuses any non-loopback bind, any non-loopback
  peer and any request without the admin token; the token file is created
  0600 on POSIX.
- **A36.4** Each listener serves only its own routes (each route requested on
  the other two listeners gives 404).
- **A36.5** The runner listener refuses to start on a non-loopback address
  without a certificate and key.
- **A36.6** Profile B documented and tested on Linux: the runner's user gets
  `EACCES` on the data and report directories.
- **A36.7** (stage 6) The runner refuses a certificate from another CA and a
  name mismatch; there is no setting that disables verification.
- **A36.8** (stage 6) Compose: the runner container has no data or report
  volume, runs as non-root, reaches the runner listener on loopback; the
  runner listener is not published on the host.
- **A36.9** (stage 6) Scope: a runner scoped to one server key never receives
  another's job, and its result for a job it does not hold is 409.
- **A36.10** (stage 6, with T003) The SDK's error for a denied repository is
  recorded and mapped to a final code.

### F037 (medium): measurement scripts and surviving workers

**Correction.** `scripts/measure/ownership.ts` and changes to `pipeline.ts`,
`claim-sqlite.ts` and `cleanup-race.ts` (M§9): stores are kept, never
deleted, when a generator exited 4, threw, or left anything in `.locks` or
`.work`; `concurrent` stops and awaits every generator before cleanup; kept
paths are reported and the script exits 4.

**Rationale.** Deleting a store while a surviving worker may still write to
it undoes the generator's fail-closed exit 4 (PR #12), in the scripts that
are meant to measure it.

**Failure scenarios and verification.** M§9: a worker that survives the kill
(the PR #12 fixture), an injected fault while generators run, with normal
and with surviving workers, on Windows and Linux (the last on Windows only).

**Revision 3.** The second review found that `pipeline.ts generate` still
removed the probe's output directory after an exit 4, although the surviving
probe (the worker) may still write there, and that the keep was decided
only after the probe's output had been parsed, which can throw. Now the keep
is decided as soon as `generateReport` returns, and the probe directory is
kept with the store. It also asked that `publish-load.ts` not treat a
thread's message as its end: the thread mode now settles only on the
thread's `exit` and rejects an exit without a result.

**Acceptance criteria (met in this PR, reported, not independently
verified).** `ownership.test.ts` 5/5 on Windows and Linux; a surviving worker
keeps its store **and the probe directory** (exit 4) on both; the fault path
waits for every generator before cleanup; happy paths leave nothing behind
(M§9).

### F038 (medium): polling and replacement availability

**Correction.** Section 16: polling while the state is in the shared
`ACTIVE` set (queued, running, publishing), with explicit stop rules; a table
of what the lookup and page show for every replacement outcome; the old
report stays visible and usable until the rename, and after a failed or
cancelled replacement.

**Rationale.** Revision 1 polled only queued and running, so the page would
stop polling during publication and miss the new report. The store's
contract (one rename per replacement) already guarantees that a reader sees
either report, never neither; the page needs to say which one and why.

**Failure scenarios.** Every row of the 16.2 table, plus: the job is in
`publishing` when the page loads; the state goes queued → running →
publishing → succeeded between two polls; the repository id changes while
polling; the status endpoint fails repeatedly; a Windows reader holds the old
report open during the rename (`store_busy`, old report intact).

**Acceptance criteria.**

- **A38.1** (stage 2) `ACTIVE` and `TERMINAL` are exported once; a test fails
  if a state belongs to neither or both.
- **A38.2** (stage 5) Component tests: polling continues through
  `publishing`; stops on each terminal state, on leaving the page, on an
  identity change, after 30 minutes and after 2 minutes of errors.
- **A38.3** A terminal state is followed by exactly one report lookup.
- **A38.4** For each row of the 16.2 table, the page shows the stated report
  and message (component tests with a fake API).
- **A38.5** During an active replacement, the old report's content stays
  rendered and usable (text diffs open).
- **A38.6** (stage 4, store level) While a reader repeatedly reads the key's
  report, a replacement publishes: every read returns either the complete old
  or the complete new report (Windows and Linux).
- **A38.7** A failed and a cancelled replacement leave the old report's file
  byte-identical.
