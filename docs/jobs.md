# `@lorehub/jobs`: the report job lifecycle (stage 2)

Stage 2 of [design/report-processing-pipeline.md](design/report-processing-pipeline.md)
(cited as **§n**): job identity, states, counters, rule E, the transition table, failure
classification, backoff, the start-up and publication recovery decisions, the runner's receipt
rules, the `JobStore` interface and an in-memory store. These are pure rules with no I/O.
Nothing in the API, CLI, runner or web app uses this package yet.

Not here: SQLite and migrations (stage 3), the runner and admin listeners, the protocol,
uploads and spool files, the publisher thread, reconciliation of the two stores (stage 4),
page status (stage 5), discovery (stage 7).

## Boundaries

- No Lore SDK, HTTP framework, database driver or filesystem. A test checks the imports.
- `node:crypto` is the only Node module used: SHA-256 for lease tokens, `timingSafeEqual`, and
  random bytes in the in-memory store.
- `@lorehub/report-store` is imported for its `ReportKey` type only, so it is a
  `devDependency`. The key patterns are repeated here, and a test checks that they are equal to
  the report store's.

## Modules

| File | Contents | Design |
|---|---|---|
| `key.ts` | `JobKey` (the report key plus `baseline`), validation, `jobKeyString` (the unique identity), `reportKeyOf` | §5 |
| `states.ts` | `JOB_STATES`, `ACTIVE`, `TERMINAL` (frozen, derived from one record typed over every state) | §6.1, A38.1 |
| `policy.ts` | `LEASE_MS`, `LIMITS`, `FAILURE_BACKOFF_MS`, `DEFERRAL_DELAY_MS`, `MAX_CLAIMS_PER_CYCLE` (14), `FAILURE_CODES` with kind and source | §6.4, §7, §8.1 |
| `token.ts` | `hashToken`, `tokenMatches` (constant time over the 32-byte digests) | §7.1, §12 |
| `clock.ts` | `Clock`, `systemClock`, `FakeClock` (moves only forward, only when told) | §6.3 |
| `job.ts` | `Job`, `Attempt`, `HistoryEntry` (`job_events`), `AttemptRecord` (`job_attempts`) | §6.2, §6.7 |
| `transition.ts` | `expire` (rule E), `observe` (a read), `isCurrent`, `createJob` (T1), `transition(job, event, now)` | §6.3–6.6, §9 |
| `recovery.ts` | `decidePublicationRecovery` (R2 and in-process recovery), `findLiveOwners` (R1), `planStartup` (R1 → R0 → R2) | §10.3 |
| `receipt.ts` | `classifyResultAnswer`: the runner's receipt rules for a `result` answer | §7.1, §10.4, A33.11 |
| `store.ts` | the `JobStore` interface | §14.3 |
| `memory-store.ts` | `InMemoryJobStore` | stage 2 |

## The transition function

`transition(job, event, now)` returns `{ job, row, expired, answer, proceed, history, changed }`.
It never mutates its input.

- **Rule E comes first.** A `running` job with `now >= leaseExpiresAt` ends its attempt
  before the event is considered: T8 if a cancel was requested, otherwise T9 (`lost`, a
  failure). The expiry takes effect **at `leaseExpiresAt`**: the history time, `updatedAt`
  and the base of the backoff are all `leaseExpiresAt`, not the time the expiry was noticed.
  So a sweep run earlier changes nothing (A33.3).
- **`row`** names the row that applied:
  - `T1`–`T28` and `T10b` (§6.5);
  - `S9.*`, the result idempotency rows of §9;
  - `S12.heartbeat_publishing`;
  - `R0.cancelled` and `R0.unchanged` (§10.3);
  - `claim.not_queued`, `claim.not_due`, `claim.out_of_scope`, `failure.invalid_code`, `none`.
- **`answer`** is the HTTP status and code the table gives (null for the API's own events).
  `proceed` is true only for a `result_offer` that may read its body (§9's first row).
- **Events** come in three groups:
  - runner calls: `claim`, `heartbeat`, `failure`, `result_offer` (admission from headers),
    `result_commit` (the transaction after validation);
  - admin requests: `enqueue` (T2), `cancel`, `retry`, `replace`;
  - the API's own events: `published` (T11), `kept_existing` (T12), `deferred` (T13/T14),
    `publication_refused` (T18), `interrupted` (T16/T17), `restart` (R0), `expire` (rule E
    only).
- **Events with no row.** One of the API's own events raised in a state where the table has
  no row (for example `published` while `queued`) throws `InvalidTransitionError`. The store
  then commits nothing. Runner and admin events always match a row, which may be a refusal.
- **"Current"** (§6.5): after rule E the job is `running`, and the token's hash matches
  `tokenHash` in constant time, and the runner is the attempt's runner.
- **T6's guards on the envelope**, in this order: computed digest equals the header digest
  (else `digest_mismatch`); report key equals the job's (else `invalid_report`); generation
  equals the attempt's (else `invalid_report`); baseline equals the job's (else
  `baseline_mismatch`). A refusal is T28.
- **Each transition writes a `job_events` row**, T4 included. A T10 stale call writes a
  `stale_call` row and changes nothing. Answers that change nothing write no row: T2, T21,
  T22, T25, T26, T10b, §9, and a repeated T20.

## Recovery

- `decidePublicationRecovery(job, observation)` takes what the caller read for the key:
  - the report: `missing`, `valid` (with its generation) or `invalid` (unreadable counts as
    invalid);
  - the lock: `missing`, `unreadable`, or a record;
  - the lock's path;
  - the generations of the temporary files present.

  It returns the event to apply and the file actions: remove the lock, remove `[G]`, or
  record `lockLeft`. It only ever removes files that name G. A valid report G decides first.
- `planStartup(jobs, observations, host, now)` runs R1 first: a lock naming a `publishing`
  job's G, on this host, with a live pid that is not this process, makes the plan `refuse`.
  In that case nothing else is computed. Otherwise the plan has one R0 step per `running` job,
  then one R2 step per `publishing` job.
- Removing files, reconciling the two stores and clearing the spool are stage 4's work.

## The store

- `JobStore` is **synchronous**. §10.4 hands over the spool file on the main thread right
  after the commit returns, with no await in between, and `node:sqlite` and `better-sqlite3`
  are both synchronous.
- Each method is one transaction: it reads `now` once and commits all of its changes or
  none. Reads (`get`, `getByKey`, `list`) apply rule E to the copy they return and write
  nothing.
- `claim(runner, { lockExists })`:
  1. applies rule E to every running job;
  2. takes the `queued` jobs that are due and in the runner's scope, ordered by `availableAt`,
     then by creation;
  3. asks `lockExists` for each in turn: a held lock defers the job (T15) and the claim moves
     on; otherwise the job is claimed (T3).

  The token (256 bits, base64url) is returned once. The job keeps only its SHA-256, and the
  history and attempt records keep neither.
- `startup(observations, host)` applies R1, R0 and R2 in one transaction, or changes nothing
  when R1 refuses.
- The in-memory store computes everything before it commits, so a throwing `lockExists` or an
  invalid transition leaves it unchanged (tested).

## Interpretations of the design

Each of these resolves a point the design leaves open or states two ways. They are listed
for owner approval in the PR.

| # | Point | Implemented as |
|---|---|---|
| I1 | When the backoff of a `lost` attempt starts | At `leaseExpiresAt`, not at the time rule E is applied. Otherwise sweep timing would change `availableAt`, against §6.3 and A33.3. |
| I2 | A heartbeat from the attempt whose result is being published: T10b says 409 `stale`; §12's heartbeat answers list `200 { state: "publishing" }` | `200 { state: "publishing" }`, nothing changes. That attempt's `failure` call gets 409 `stale` (T10b). |
| I3 | Admission of a result (`result_offer`) for a current, cancel-requested attempt: §10.4 runs T6's guards "read-only"; T5 covers "heartbeat, result or failure" | T5 is committed at admission (410, `cancelled`). If stage 4 keeps admission read-only, the job still ends `cancelled`, later, through T5 or T8. |
| I4 | Which codes a runner may send in `failure` | Those §8.1 attributes to the worker or runner, plus the deterministic final codes it can detect (`baseline_mismatch`, `report_too_large`, `invalid_report`, `forbidden_content`). The API-only codes (`lost`, `store_locked`, `store_busy`, `publication_interrupted`, `digest_mismatch`, `store_error`, `store_conflict`, `recovery_blocked`) and unknown codes get 400 `invalid_code` and change nothing, so a runner cannot turn a failure into a deferral or an interruption. |
| I5 | An unreadable lock blocks recovery (no report G), and a temporary file G exists | Nothing is removed, the temporary file included: recovery fails closed. §10.3's steps 2 and 3 don't say whether step 3 runs after step 2 has blocked. |
| I6 | Fields at a new cycle (T23/T24/T27) | Counters reset, the attempt cleared (older tokens are stale), and the outcome cleared: `publishedGeneration`, `external`, `code`, `lockLeft`. T23 keeps `replace` and `replaceGeneration`. |
| I7 | `code` while `queued` | The reason for the last requeue (for example `lore_unavailable`, `lost`, `store_locked`), for the page's "retrying" message (§16). |
| I8 | Attempt outcomes | T12 ends the attempt `succeeded` (the job is `external`). §6.7's `stale` outcome is never produced, because no row ends an attempt as stale. |
| I9 | Answer codes the design leaves unnamed | 409 `use_replace` (T26), 400 `invalid_code`, 410 `cancelled`. |
| I10 | Answers missing from the receipt table (401, 429, 500, …) | Discard, since §7.1 says discarding is always safe. A 429 from the per-runner limit (§10.4) might deserve a resend: an open question. |
| I11 | Claim priority (§7: interactive > new head > backfill) | Not implemented: §6.2 has no priority field, and every job is interactive until discovery (stage 7). Claims are ordered by `availableAt`, then creation. |
| I12 | Where the runner's receipt classifier lives | In `packages/jobs`, because stage 2 must test it (A33.11). `apps/runner` (stage 4) would then depend on `packages/jobs`, an edge §4's table does not list. The classifier can move to the runner in stage 4 instead. |

## Tests

`packages/jobs/test`, run by `npm test` (148 tests):

| File | Covers |
|---|---|
| `transitions.test.ts` | A33.1 (every row with its answer), A33.4, A33.5, A33.6, A33.7, events with no row |
| `idempotency.test.ts` | A33.8 (every row of §9, for both admission and commit) |
| `recovery.test.ts` | A34.1 (every crash point of §10.3 and the F034 scenarios), A34.12, A34.14 |
| `basics.test.ts` | A38.1, identity, tokens (including a source check for `timingSafeEqual`), policy, A33.11, the dependency boundary |
| `store.test.ts` | the in-memory store: idempotent enqueue, claim order and scope, T15, atomicity, rule E on reads and in the sweep, history, start-up |
| `property.test.ts` | A33.2 (10,000 random sequences of 60 operations; invariants checked against facts taken from the answers), A33.3 (3,000 sequences with and without sweeps, plus 1,000 with sweeps at intermediate times), row coverage, the 14-claim bound reached exactly |

- `JOBS_PROPERTY_SEQUENCES` and `JOBS_DETERMINISM_SEQUENCES` change the sequence counts, and
  `JOBS_PROPERTY_SEED=<n>` replays one sequence. A failure message names its seed.
- **Mutation check.** Each of 56 deliberate defects was applied on its own and run against
  the suite; every one made the suite fail. The defects included accepting a call at
  `leaseExpiresAt`, dating the expiry at the time it was noticed, letting the limit-th outcome
  requeue, dropping T5, T8 or T21, ignoring the runner id or the envelope's generation, R1 never
  refusing, the lock overriding report G, removing other generations' files, claiming in
  creation order, and a read that writes.
