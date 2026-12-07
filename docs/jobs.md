# `@lorehub/jobs`: the report job lifecycle (stage 2)

Stage 2 of [design/report-processing-pipeline.md](design/report-processing-pipeline.md)
(cited as **§n**): job identity, states, counters, rule E, the transition table, failure
classification, backoff, the start-up and publication recovery decisions, the runner's receipt
rules, the `JobStore` interface and an in-memory store. These are pure rules with no I/O.
The SQLite store (stage 3) is [`@lorehub/jobs-sqlite`](jobs-sqlite.md), built on these
functions. Since stage 4a the API uses them for durable processing
([processing.md](processing.md)); the runner (stage 4b) and the web app do not yet.

Not here: the listeners, the protocol, uploads and spool files, the publisher thread and the
file side of recovery and reconciliation (the API, [processing.md](processing.md)), page status
(stage 5), discovery (stage 7). Stage 4a added three pure pieces here: lock staging files in
recovery (PD-15), the reconciliation decision and its two fenced events, and the I10 resend
rules.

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
| `states.ts` | `JOB_STATES`, `ACTIVE`, `TERMINAL` (frozen, derived from one record typed over every state). No imports; also exported as `@lorehub/jobs/states`, which the web app uses to decide when to poll (stage 5) | §6.1, A38.1 |
| `policy.ts` | `LEASE_MS`, `LIMITS`, `FAILURE_BACKOFF_MS`, `DEFERRAL_DELAY_MS`, `MAX_CLAIMS_PER_CYCLE` (14), `FAILURE_CODES` with kind and source | §6.4, §7, §8.1 |
| `token.ts` | `hashToken`, `tokenMatches` (constant time over the 32-byte digests) | §7.1, §12 |
| `clock.ts` | `Clock`, `systemClock`, `FakeClock` (moves only forward, only when told) | §6.3 |
| `job.ts` | `Job`, `Attempt`, `HistoryEntry` (`job_events`: the affected attempt and the calling runner, separately), `AttemptRecord` (`job_attempts`) | §6.2, §6.7 |
| `transition.ts` | `expire` (rule E), `observe` (a read), `isCurrent`, `createJob` (T1), `transition(job, event, now)`, `admitResult` (read-only admission) | §6.3–6.6, §9, §10.4 |
| `recovery.ts` | `decidePublicationRecovery`, `planPublicationRecovery` and `completePublicationRecovery` (R2 and in-process recovery), `findLiveOwners` (R1), `planStartup` (R1 → R0 → R2 plans), `decideReconciliation` (stage 4a) | §10.3 |
| `receipt.ts` | `classifyResultAnswer` and `classifyHeartbeatAnswer`: the runner's receipt rules; `resendDelayMs` and `RESEND_BACKOFF_MS`: when to resend a result (I10, stage 4a) | §7.1, §8.3, §10.4, A33.11 |
| `store.ts` | the `JobStore` interface; stage 5 adds `findByReportKey` (the most recently updated job of a report key, any baseline; rule E applied, nothing written) | §14.3, §16 |
| `store-steps.ts` | steps both stores share: `expireAll`, `claimLoop` (the claim's order, T15 and T3), `newAttemptIdentity` (token, attempt id, generation), `attemptRecordsOf` (the attempt records a transition writes) | §6.7, §7 |
| `memory-store.ts` | `InMemoryJobStore` | stage 2 |

## The transition function

`transition(job, event, now)` returns `{ job, row, expired, answer, history, changed }`.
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
- **Events** come in three groups:
  - runner calls: `claim`, `heartbeat`, `failure`, `result_commit` (the transaction after
    validation);
  - admin requests: `enqueue` (T2), `cancel`, `retry`, `replace`;
  - the API's own events: `published` (T11), `kept_existing` (T12), `deferred` (T13/T14),
    `publication_refused` (T18), `interrupted` (T16/T17, from `publishing` only: F043),
    `restart` (R0, the only interruption of a `running` job), `expire` (rule E only).
- **Admission is read-only (I3).** `admitResult(job, offer, now)` answers a result from its
  headers, before the body is read, and returns `{ proceed, row, answer }`. It projects rule E
  and writes nothing: no T5, no rule E row, no history. `proceed` is true only for §9's first
  row. A cancel-requested attempt gets 410 `cancelled` (`T5.projected`); a token that is not
  current, or a lease that expired, gets 409 `stale` (`T10.projected`), or 410 when rule E
  would end the attempt `cancelled` (T8); a held reservation gets 409 `result_in_progress`.
  Outside `running`, admission gives the same §9 answers as the commit transaction. The commit
  transaction (`result_commit`) then applies T5, T6, T10 or T28.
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
  `stale_call` row and changes nothing.
- **History attribution (F045).** `attemptId` and `runnerId` name the attempt the row created
  or changed, and are null when no attempt was affected: T1, T10 (stale), T15, T19, and the new
  cycles T23, T24 and T27 (the new cycle has no attempt yet). `callerRunnerId` names the runner
  that made the call (`claim`, `heartbeat`, `failure`, `result_commit`), and is null for admin
  requests, the API's own events and rule E rows. So a stale call names its caller and no
  attempt. No row holds a token or its hash. Answers that change nothing write no row: T2, T21,
  T22, T25, T26, T10b, §9, and a repeated T20.

## Recovery

- `decidePublicationRecovery(job, observation)` takes what the caller read for the key:
  - the report: `missing`, `valid` (with its generation) or `invalid` (unreadable counts as
    invalid);
  - the lock: `missing`, `unreadable`, or a record;
  - the lock's path;
  - the generations of the temporary files present;
  - (stage 4a, PD-15) the key's lock staging files `<key>.lock.tmp-<generation>`, each with the
    record inside it (or unreadable: a crash while it was written).

  It returns the event to apply, the file actions as an ordered list (temporary file G, then
  lock staging file G, then lock G) and `lockLeft`. It only ever names files of G. A valid
  report G decides first. A staging file is G's when its name carries G, unless its record
  names another generation (then it is left, A34.10).
- `planStartup(jobs, observations, host, now)` runs R1 first: a lock naming a `publishing`
  job's G, on this host, with a live pid that is not this process, makes the plan `refuse`.
  So does such a staging file of G (an old publisher between writing its staging file and
  linking it holds no lock yet).
  In that case nothing else is computed. Otherwise the plan has one R0 transition per `running`
  job, and one R2 **plan** per `publishing` job.

### The recovery protocol (F044)

A crash between committing an R2 outcome and removing G's files would leave the lock and the
temporary file of G with no `publishing` job to own them. So R2 is planned, acted on, then
committed, per job:

1. **R1** (read-only). A live old publisher refuses the start; nothing changes.
2. **R0**: `beginStartup` commits the R0 transitions in one transaction and returns the R2
   plans. It commits nothing of R2: every `publishing` job stays `publishing`.
3. **R2 actions**, per plan, in order. The caller removes a file only while it still names G
   (it re-reads the lock record); a file already gone counts as removed. A failed removal
   stops the start (fail closed).
4. **R2 durability barrier** (F053): the caller syncs the plan's `barrier` directories, in
   order. A removal is durable only once its directory is synced. An earlier attempt may have
   unlinked a file of G and then failed to sync; the file is then missing, so a fresh plan has
   no action for it. Every plan therefore has a barrier, even one with no actions:
   - `locks` always;
   - `key` as well, unless report G is published. There, the key directory's durability is that
     of the report's rename, whose failed sync is a warning (`publishReport`).

   A failed sync stops the start (fail closed).
5. **R2 completion**: `completeRecovery(plan, performed, synced)` commits the plan's event only
   if all of these hold:
   - the job is still `publishing` with the plan's attempt and generation (`stale` otherwise);
   - `performed` is exactly the plan's actions, in order (`incomplete` otherwise);
   - `synced` is exactly its barrier, in order (`incomplete` otherwise).

   Any refusal commits nothing.

A crash or a failure anywhere before step 5 leaves the job `publishing`, and the next start
plans again from what is then on disk. That plan has the same event, its actions are the ones
not yet done, and its barrier is the same.

The mock disk of the tests records removals not yet synced. Its driver fails a test if a
completion commits while any remain. The start must not go on (no listener opens) until every plan has
committed. Stage 4 implements the file reads and removals; the tests here drive the protocol
against a mock disk.

- The same plan and completion serve the in-process recovery after the publisher thread has
  exited (§10.4).

### Reconciliation of the two stores (stage 4a)

`decideReconciliation(job, report)` is pure; the API reads the report and applies the event.
Only `succeeded` jobs are reconciled:

| Report read now | Decision | Row |
|---|---|---|
| missing | `report_missing`: a new cycle, requeued (a power loss undid the rename; a restored job store; removed by hand) | `RC.report_missing` |
| valid, the job's generation | nothing | — |
| valid, another generation | `report_replaced`: `publishedGeneration` updated, `external` | `RC.external` |
| invalid or unreadable | nothing; the caller lists it | — |

Both events are fenced on what the reconciliation saw (`expectGeneration`): a job that changed
in between (a replace, another reconciliation) is left unchanged (`RC.stale`). Reconciliation
never removes or rewrites a report; a `queued` job whose report already exists ends `external`
at its publication (T12); a report with no job is ignored until discovery (stage 7).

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
- `beginStartup(observations, host)` applies R1, then commits R0 and returns the R2 plans,
  or changes nothing when R1 refuses. `completeRecovery(plan, performed, synced)` commits one
  plan, fenced (see the recovery protocol).
- `admitResult(id, offer)` is read-only (I3).
- The in-memory store computes everything before it commits, so a throwing `lockExists` or an
  invalid transition leaves it unchanged (tested).
- **Attempt records** (`attemptRecordsOf`). A transition writes the record of the job's attempt
  when it changed, and also the record of an attempt that rule E ended in the same transition
  when the event then started a new cycle (T23, T24, T27). Stage 2's store recorded only the
  job's attempt after the event, so in that case the expired attempt's record kept
  `outcome: null`, and whether it was ended depended on whether a sweep had run first, against
  A33.3. Found in stage 3 when the property test began comparing attempt records; fixed in both
  stores.

## Interpretations of the design

Each of these resolves a point the design leaves open or states two ways. They are listed
for owner approval in the PR.

| # | Point | Implemented as |
|---|---|---|
| I1 | When the backoff of a `lost` attempt starts | At `leaseExpiresAt`, not at the time rule E is applied. Otherwise sweep timing would change `availableAt`, against §6.3 and A33.3. |
| I2 | A heartbeat from the attempt whose result is being published: T10b says 409 `stale`; §12's heartbeat answers list `200 { state: "publishing" }` | `200 { state: "publishing" }`, nothing changes. That attempt's `failure` call gets 409 `stale` (T10b). |
| I3 | Admission of a result for a current, cancel-requested attempt: §10.4 runs T6's guards "read-only"; T5 covers "heartbeat, result or failure" | Revised after the PR #18 review: admission is read-only, as §10.4 specifies. It answers 410 `cancelled` from headers and commits nothing; the job ends `cancelled` through T5 (the next heartbeat, failure or result commit) or T8 (expiry). |
| I4 | Which codes a runner may send in `failure` | Those §8.1 attributes to the worker or runner, plus the deterministic final codes it can detect (`baseline_mismatch`, `report_too_large`, `invalid_report`, `forbidden_content`). The API-only codes (`lost`, `store_locked`, `store_busy`, `publication_interrupted`, `digest_mismatch`, `store_error`, `store_conflict`, `recovery_blocked`) and unknown codes get 400 `invalid_code` and change nothing, so a runner cannot turn a failure into a deferral or an interruption. |
| I5 | An unreadable lock blocks recovery (no report G), and a temporary file G exists | Nothing is removed, the temporary file included: recovery fails closed. §10.3's steps 2 and 3 don't say whether step 3 runs after step 2 has blocked. |
| I6 | Fields at a new cycle (T23/T24/T27) | Counters reset, the attempt cleared (older tokens are stale), and the outcome cleared: `publishedGeneration`, `external`, `code`, `lockLeft`. T23 keeps `replace` and `replaceGeneration`. |
| I7 | `code` while `queued` | The reason for the last requeue (for example `lore_unavailable`, `lost`, `store_locked`), for the page's "retrying" message (§16). |
| I8 | Attempt outcomes | T12 ends the attempt `succeeded` (the job is `external`). §6.7's `stale` outcome is never produced, because no row ends an attempt as stale. |
| I9 | Answer codes the design leaves unnamed | 409 `use_replace` (T26), 400 `invalid_code`, 410 `cancelled`. |
| I10 | Answers missing from the receipt table (401, 429, 500, …) | Discard, since §7.1 says discarding is always safe, except 429. Stage 4a (the assignment): 429 is transient. A result answered 429 (like 503, 409 `result_in_progress` or no answer) is resent with the same bytes and digest after `Retry-After` (never earlier) or a bounded backoff (1, 2, 4, 8, then 15 s), and only while the runner's own conservative lease holds (the time it sent the last renewing call plus `LEASE_MS`): `resendDelayMs` returns null when the resend would not happen before it, and the runner discards. A heartbeat answered 429, 503 or not at all is `retry`: nothing is renewed, and the runner keeps heartbeating while the lease can still be valid. The lease is never extended locally. |
| I11 | Claim priority (§7: interactive > new head > backfill) | Not implemented: §6.2 has no priority field, and every job is interactive until discovery (stage 7). Claims are ordered by `availableAt`, then creation. |
| I12 | Where the runner's receipt classifier lives | In `packages/jobs`, because stage 2 must test it (A33.11). `apps/runner` (stage 4) would then depend on `packages/jobs`, an edge §4's table does not list. The classifier can move to the runner in stage 4 instead. |

## Tests

`packages/jobs/test`, run by `npm test` (170 tests). `harness.ts` gives `store.test.ts` and
`property.test.ts` their store (in memory by default) and lets `step()` and `admit()` in
`helpers.ts` report each pure transition to a cross-check; `@lorehub/jobs-sqlite` runs these same
files against SQLite ([jobs-sqlite.md](jobs-sqlite.md#tests)).

| File | Covers |
|---|---|
| `transitions.test.ts` | A33.1 (every row with its answer), A33.4, A33.5, A33.6, A33.7, events with no row, F043 (no direct interruption of a running job), F045 (history attribution) |
| `idempotency.test.ts` | A33.8 (every row of §9, for both admission and commit), I3 (admission is read-only) |
| `recovery.test.ts` | A34.1 (every crash point of §10.3 and the F034 scenarios), A34.12, A34.14, F044 (plans, action order, the completion fence, reruns after partial actions) |
| `basics.test.ts` | A38.1, identity, tokens (including a source check for `timingSafeEqual`), policy, A33.11, the dependency boundary |
| `stage4a.test.ts` | Stage 4a: PD-15 staging files in R2 and R1 (A34.10's decision half), reconciliation (A34.9's decision half: every divergence row, the fences) |
| `receipt.test.ts` | I10: the heartbeat receipt, `resendDelayMs` (Retry-After respected, the backoff, no resend at or past the local lease) |
| `store.test.ts` | the store contract: idempotent enqueue, claim order and scope, T15, atomicity, rule E on reads and in the sweep, history, read-only admission, start-up. F044 against a mock disk (`recovery-driver.ts`): a crash at every step of a start, a second crash during the rerun, and a failed removal all converge to the state of an uninterrupted start; no file of another generation is ever removed |
| `property.test.ts` | A33.2 (10,000 random sequences of 60 operations, restarts included, some crashing before R2 completes; invariants checked against facts taken from the answers; admission never writes; `interrupted` on a running job is refused), A33.3 (3,000 sequences with and without sweeps, plus 1,000 with sweeps at intermediate times), row coverage, the 14-claim bound reached exactly. Each sequence's trace includes every job's attempt records |

- `JOBS_PROPERTY_SEQUENCES` and `JOBS_DETERMINISM_SEQUENCES` change the sequence counts, and
  `JOBS_PROPERTY_SEED=<n>` replays one sequence. A failure message names its seed.
- **Mutation check.** Each of 72 deliberate defects was applied on its own and run against
  the suite; every one made the suite fail. The defects included accepting a call at
  `leaseExpiresAt`, dating the expiry at the time it was noticed, letting the limit-th outcome
  requeue, dropping T5, T8 or T21, ignoring the runner id or the envelope's generation, R1 never
  refusing, the lock overriding report G, removing other generations' files, claiming in
  creation order, and a read that writes. Added after the PR #18 review: `interrupted` accepted
  on a running job, R2 committed by `beginStartup`, a completion without its fence (state,
  attempt and generation, actions, order, lock path), lock G removed before temporary G, history
  naming the current attempt or omitting the caller, and admission that commits, ignores a
  requested cancel, ignores rule E or accepts any token.
