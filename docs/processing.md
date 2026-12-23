# Durable report processing in the API (stages 4a and 4b)

The API side of the report pipeline in
[report-processing-pipeline.md](design/report-processing-pipeline.md):
- the job store and lifecycle in the running API;
- the runner and admin listeners and the runner protocol (section 12);
- admission before the body (10.4);
- one publisher thread with fenced publication (10.2);
- start-up recovery and reconciliation of the two stores (10.3);
- the `lorehub-admin` CLI (13.4).

The runner itself (`apps/runner`), the API's supervision of it (profile A) and profile B are stage 4b: [runner.md](runner.md). Automatic enqueueing of new revisions (`processing.discovery`) is stage 7a: [discovery.md](discovery.md). The stage 4a tests drive the protocol with a scripted fake runner; the stage 4b tests use the real one.

Section numbers (§) refer to the design document. Decisions taken here without an owner decision are marked **[4a]** and listed in the PR.

## Contents

- [Turning it on](#turning-it-on)
- [Architecture](#architecture)
- [Start-up sequence](#start-up-sequence)
- [Runner protocol (version 1)](#runner-protocol-version-1)
- [Result admission and capacity (§10.4)](#result-admission-and-capacity-104)
- [Publisher thread and fenced publication (§10.2)](#publisher-thread-and-fenced-publication-102)
- [Recovery (§10.3)](#recovery-103)
- [Status and progress for the page (stage 5)](#status-and-progress-for-the-page-stage-5)
- [Admin listener and `lorehub-admin`](#admin-listener-and-lorehub-admin)
- [Listeners: routes, limits, timeouts](#listeners-routes-limits-timeouts)
- [Security notes](#security-notes)
- [Fault injection (tests only)](#fault-injection-tests-only)
- [Mixed-load measurement](#mixed-load-measurement)
- [Tests](#tests)
- [Limitations](#limitations)

## Turning it on

Processing is opt-in **[4a]**. Without a `processing` key, the API browses only, as before. It then opens no job store and no extra listeners.

```json
{
  "listen": { "host": "127.0.0.1", "port": 4300 },
  "dataDir": "data",
  "reportsDir": "reports",
  "auth": { "mode": "development" },
  "servers": [{ "id": "local", "label": "Local Lore", "url": "lore://lore.example.test:41337" }],
  "processing": { "runner": { "port": 4301 }, "admin": { "port": 4302 } }
}
```

Configuration rules:
- **Hosts:** each listener's `host` defaults to `127.0.0.1` and must be a loopback address. A runner listener on another address needs TLS, which is stage 6. The admin listener serves this machine only.
- **Ports:** the three listener ports must differ.
- **Reserved server ids:** `runner` and `admin` join `api` and `assets` as reserved, because the web app's URLs start with the server id.
- **Supervised runner (4b):** `processing.runner.supervise: { config, name? }` makes the API start and supervise one runner (profile A; [runner.md](runner.md)).
- **Private directories (4b):** with processing on, the API creates `dataDir` and `reportsDir` 0700 and, on POSIX, refuses to start when either belongs to another user or grants group or other users any access (profile B, A36.6).

What the API keeps in `dataDir` when processing is on:

| Path | What |
|---|---|
| `jobs.db` (+ `-wal`, `-shm`) | The job store (`@lorehub/jobs-sqlite`, migration 2). |
| `admin.token` | The admin token: 64 hex characters, created 0600 at first start and reused afterwards. |
| `supervised-runner.token` | With `supervise` (4b): the supervised runner's token, created 0600 with its record at first start and reused afterwards. |
| `spool/` | 0700. Result bodies being received or published: `<attempt>-<request>.part`, 0600. |
| `lorehub.lock` | The existing data-directory lock (D016). |

In the report store, the API registers itself in `.locks/api-publisher.json`, holding its data directory, hostname and time.

Turning processing on also changes the browser listener whether or not a runner ever connects:
- it gets header and request timeouts (PD-16);
- `/runner/*` and `/admin/*` answer 404 there, never the web app.

## Architecture

```
            browser listener (4300)    runner listener (4301)    admin listener (4302)
                    │                         │                          │
                    └──────── main thread: HTTP, admission, job store transactions ───────┐
                                              │                                            │
                     spool/<attempt>-<request>.part  ──(owned by the publisher from T6)──▶ │
                                              │                                            │
                              publisher thread (worker_threads, one request at a time)     │
                   read spool · parse · validate · forbidden scan · KeyLock · publish ·    │
                   recovery reads and file actions · reconciliation reads · store scan     │
                                              │                                            │
                                         report store  ◀── lorehub-report CLI (coexists) ──┘
```

**Main thread:**
- Serves HTTP and admission.
- Runs `SqliteJobStore` transactions. Every lifecycle change goes through `@lorehub/jobs` (`transition`, `admitResult`, `planStartup`, `completeRecovery`, `decideReconciliation`). The API code never decides a transition itself.
- Reads no report body and parses no upload. The one exception: start-up recovery and the first reconciliation, which run before any listener opens.

**Publisher thread** (`apps/api/src/processing/publisher*.ts`):
- Does everything that reads or writes the report store: parsing, validation, the forbidden-content scan, publication, recovery and reconciliation reads, file actions and the store scan.
- Runs with `resourceLimits` (512 MiB old generation) and an empty environment.
- A request has a timeout (60 s). On timeout the thread is terminated.
- A failed thread (crash, out of memory, timeout) is reported to the caller only after its `exit` event. Only then does the main thread recover the affected job. The next request starts a new thread.

**Package boundaries:**
- `@lorehub/jobs` stays pure, with no I/O.
- `@lorehub/jobs-sqlite` holds the job store only.
- `@lorehub/report-store` holds the file contracts: the PD-15 lock, the publisher registration and the forbidden-string scan, which moved there from the CLI so the API and the CLI share one implementation.
- The asset differ is untouched and does not depend on any of this.

## Start-up sequence

`Processing.open` runs synchronously, before the publisher thread starts and before any listener opens. Any failure stops the start.

1. The data-directory lock (existing), then the job store (migrations, integrity) and the report store (trust checks).
2. **Publisher registration, read-only.** Another API's registration (another data directory) refuses the start (A34.8). An unreadable registration also refuses it.
3. **R1, read-only.** For each `publishing` job, the key's report, lock and lock staging files are observed. If a lock or staging file names the job's generation and a live pid of another process on this host, the start is refused (A34.5, A34.15). Nothing has been written at that point: not the job store, not the registration, not a file.
4. **R0** in one transaction (`beginStartup`). For every `running` attempt, the first rule that applies decides:

   | Condition | Outcome | Row |
   |---|---|---|
   | Cancel committed | `cancelled`, never requeued | `R0.cancelled` |
   | Lease expired (rule E) | `lost`: a failure with backoff | `T9` |
   | Otherwise | `interrupted` | `T16` |

   No lease survives a start (A34.13, A34.16).
5. The registration is written, or confirmed if it is ours.
6. **R2** for each `publishing` job. Observe, then plan (`planPublicationRecovery`). The planned file actions run in order, each only while its file still names the job's generation:

   | Order | Action |
   |---|---|
   | 1 | Remove temporary file G |
   | 2 | Remove lock staging file G |
   | 3 | Remove lock G |

   Then the plan's **durability barrier** (F053): a sync of each of its directories, whatever the actions were, even none. The barrier is the lock directory, plus the key's directory unless report G is published.

   Then `completeRecovery` commits the event, fenced on exactly the actions performed and the directories synced. If an action fails, a sync fails, or the commit is refused, the start stops. The job stays `publishing`, and the next start plans again from disk.
7. **Reconciliation**, of every `succeeded` job against its key's report (`decideReconciliation`):

   | Report on disk | Outcome | Row |
   |---|---|---|
   | Missing | A new cycle | `RC.report_missing` |
   | Valid, of another generation | Recorded `external` | `RC.external` |
   | Invalid | Listed in `admin status` | — |
   | No job for it | Ignored (discovery is stage 7) | — |

   Reconciliation never deletes or rewrites a report (A34.9). This covers a power loss that undid a rename, and a job store restored from a backup (A34.11).

   **Fence.** Periodic reconciliation reads a batch of jobs, then the reports through the thread, then commits. Its decision is made from the job as it was read with the batch, and the event is fenced on that job's generation. Suppose the job is replaced and republished between the read and the commit (for example, a publication at G2 after the read saw a missing report of G1). The event is then refused as stale, and nothing changes. A later pass sees the new state.
8. **Spool and admin token.** The spool directory is created 0700 and its `.part` files are removed (no upload survives a start). Then the admin token is loaded or created. On POSIX, a token file readable by group or other, or owned by another user, refuses the start.

Afterwards `start()` starts the publisher thread and two timers:

| Timer | Interval | What it does |
|---|---|---|
| Sweep | 15 s | Rule E for expired leases, through the store's transactions |
| Reconciliation | 10 min | Reconciliation, in batches of 50 keys, read through the thread |

Only then do the browser, runner and admin listeners open, in that order. `stop()` closes the three listeners, then stops the timers, wakes waiting claims, lets running publications finish (bounded), stops the thread and closes the job store.

## Runner protocol (version 1)

**Requests:**
- Every request carries `Authorization: Bearer <runner token>` and `X-LoreHub-Protocol: 1`. The protocol travels in a header so that a mismatch is refused before any body **[4a]**; the claim body also carries `protocol: 1`.
- JSON endpoints take at most 4 KiB.
- Times such as `leaseExpiresAt` are epoch milliseconds on the API's clock **[4a]**.

**Runner tokens:**
- 64 hex characters, made by `runner add` and shown once.
- Only their SHA-256 is stored.
- Revocation takes effect at once and is never undone. What it does to a runner's requests:
  - **New requests** (claim, heartbeat, failure, result) answer 401.
  - **A claim already waiting** is woken by the revocation and answers 401 with no lease. Every pass of the claim loop checks the runner's record before it takes a job, so a revocation without a wake (a later enqueue wakes the claim) also ends in 401 with the job left `queued` (F056).
  - **An upload already admitted** (authenticated before its body) is received, validated and committed as usual **[4a]**. Its runner's later requests answer 401.
  - **A lease already granted** is not ended by the revocation. Its runner can no longer heartbeat, so the lease expires (rule E) and the job is retried.
- Runner records are never deleted.

**Scope:**
- A runner gets only jobs of the server keys in its record that it also lists in its claim **[4a: the intersection]**, and of the record's repositories when it has any.
- Scope steers scheduling only; Lore decides what the runner can read (§13.6).

| Endpoint | Body | Answers |
|---|---|---|
| `POST /runner/v1/claim` | `{ protocol: 1, processorVersion, handlers, servers }` | 200 with the job; 204 after a long poll (25 s) with nothing claimable; 429 `claim_waiting` if this runner already has a claim waiting (A35.8); 401 if the runner was revoked while its claim waited (F056); 409 `processor_version_mismatch` if `processorVersion` is not the API's (ES-6: jobs are claimed by their own version only, so such a runner would otherwise wait forever. Since processor version 2; a version-1 runner does not know this answer and keeps retrying, and a version-1 API never sends it: stop old runners by hand, [operations.md](operations.md#upgrading-the-processor-version)) |
| `POST /runner/v1/jobs/:id/heartbeat` | `{ leaseToken, progress? }` (progress ≤ 2 KiB; stage 5 below) | 200 `{ leaseExpiresAt }` or `{ state: "publishing" }`; 409 `stale`; 410 `cancelled` |
| `POST /runner/v1/jobs/:id/failure` | `{ leaseToken, code }` | as the lifecycle's failure rows |
| `POST /runner/v1/jobs/:id/result` | the stored-report envelope, `application/octet-stream` | see below |

The claim's job (an example):

```json
{ "job": { "id": "12", "key": { "server": "<16 hex>", "repositoryId": "<32 hex>", "revision": "<64 hex>", "processorVersion": "1" },
           "repositoryName": "game", "baseline": "first-parent:<64 hex>",
           "limits": { "wallClockMs": 600000, "maxReportBytes": 16777216 } },
  "cycle": 1, "attempt": "<32 hex>", "generation": "<32 hex>", "leaseToken": "<43 chars>", "leaseExpiresAt": 1796183197576 }
```

- The job carries a server key, never a Lore URL or credential. Each runner maps keys to its own Lore configuration (§12).
- An enqueue or retry wakes waiting claims at once. A waiting claim otherwise looks again every second.
- The client counts as gone once its response's `close` event fires. A claim is never handed to a gone client.

**Result headers:**

| Header | Requirement |
|---|---|
| `Content-Type` | `application/octet-stream` |
| `Content-Length` | Required; 1 to 16 MiB; no chunked encoding |
| `X-LoreHub-Lease-Token` | The attempt's lease token |
| `X-LoreHub-Digest` | The body's SHA-256, lower-case hex |

**Answers:**
- 202: accepted (T6); publication follows.
- 200: already published; the body says by which generation.
- 422 with a code: refused (T28). The codes are `invalid_report` (including an envelope whose key or generation is not the attempt's), `report_too_large`, `baseline_mismatch`, `forbidden_content` and `digest_mismatch`.
- 409 `result_in_progress`, `Retry-After: 2`: this attempt's first request is still being decided.
- 409 `stale` or `digest_conflict`.
- 410 `cancelled`.
- 503 `busy`, `Retry-After: 5`.

A wrong content type answers 400 rather than 415 **[4a]**: the runner's receipt table already treats 400 as a runner bug.

**Runner-side receipt rules (I10)** are pure functions in `@lorehub/jobs` (`receipt.ts`). `apps/runner` uses them in stage 4b; the fake runner in the load measurement already does.

| Answer | Receipt |
|---|---|
| 202, 200, 422 | Done |
| 409 `result_in_progress`, 429, 503, or no answer | Resend the same bytes with the same digest, only while the runner's own conservative lease is valid |
| 409 (other codes), 410 | Discard |
| 400, 411, 413 | Report `internal_error` |

How resends are paced (`resendDelayMs`):
- **Delay:** `Retry-After` is respected, never shortened. Without one, a bounded backoff of 1, 2, 4, 8, then 15 s.
- **Lease:** a resend that would fall after the local lease is not made. The lease is never extended locally: only a 200 heartbeat renews it.
- **Heartbeats** go on between resends.

## Result admission and capacity (§10.4)

Everything that can refuse a result runs before the body is read, in the route's `onRequest` hooks, and a refusal closes the connection so the body is never read (A35.1):
1. Loopback checks.
2. The route: unknown routes get 404.
3. The runner token: 401.
4. The protocol: 426.
5. The runner's requests in progress: at most 4, else 429 `Retry-After: 1`.
6. The headers and length.
7. `admitResult`: the read-only lifecycle guards and idempotency answers of §9.
8. The capacity reservation.

Steps 7 and 8 are one synchronous step: nothing else can run between the guards and the reservation.

**Capacity** (`capacity.ts`): a reservation takes all of the following together, or nothing:
- the receiving slot (1);
- a downstream slot (2: validation, commit, publication);
- the declared bytes (48 MiB aggregate).

Two refusals at reservation time:
- Capacity short: 503 `busy` before the body (A35.2, A35.12).
- Another request already reserved for the same attempt: 409 `result_in_progress` (A35.9).

An admitted upload is never refused or kept waiting for capacity later.

**Receiving:**
- The body streams into an exclusive file (`wx`, 0600) through a transform that counts bytes and hashes them (SHA-256); the main thread never buffers it (A35.3).
- A body shorter or longer than `Content-Length` is `incomplete_body` or refused.
- A disconnect before the body is complete removes the file and releases everything; the attempt is unchanged (A35.10, A35.13).
- **The receipt boundary (F057):** the application has *received* a body once one of these holds:
  - Node's request stream has ended, so every byte is in this request's bounded pipeline;
  - or its counter has counted every declared byte.

  Before that point a body is incomplete, even if Node's HTTP parser already has all of it (`req.complete`). The details are in [the receipt boundary](#the-receipt-boundary-f057) below.
- **Disconnect ordering (F057):**
  - A disconnect only asks the reservation to stop receiving: the body stream is destroyed, and the reservation stays `receiving`.
  - The file is removed and the reservation released only after the file's writer has closed, so nothing is unlinked while it is still open.
  - A disconnect after the last declared byte has been counted is ignored, even if those bytes are not yet on disk. The upload then goes on as a complete body: validated, committed and published.
  - The upload's own receive step, not the disconnect handler, does all of this, so the two cannot race.
- **Idle claims (F055):** a waiting claim's callback is removed from the wait set when it settles, whether by a wake, its timeout or a disconnect. The set therefore holds only claims that are still waiting, at most one per runner. `admin status` reports its size as `waiters`.

### The receipt boundary (F057)

Node's HTTP parser can be complete before the application has counted every byte:
- Under backpressure (the counter, then the spool writer), the parser keeps reading. It stops only once the request's own buffer is full.
- The last bytes of a body can therefore wait in that buffer, or in the pipeline, after the parser has completed the message.

If the socket closes before the response is sent, Node destroys the request (`ECONNRESET`, `aborted`). It does this for every request whose response has not finished, whether or not the parser was complete; a half-close is treated the same way.

A probe (scratch only, not committed; Node 22.13.0 and 22.23.5, on Windows and on WSL2 Linux) observed the following. The parser was complete with 50,000 bytes unread in the request's buffer, then the client disconnected:

| How the bytes were read after the close | Delivered |
|---|---|
| `pipe` / `pipeline` / `'data'` (what `receive` uses) | none: the stream is destroyed and errors |
| `read()` in paused mode | all 50,000 |
| `read()` in a socket `close` listener placed before Node's own | all 50,000 |

Reading after `destroy()`, and relying on the order of Node's own listeners, are not documented behaviour. **[4a]** therefore builds on neither. Instead:
- **Application-received** means one of two points:
  - **the request stream has ended.** Node has delivered every byte into the request's pipeline (counter, then spool writer), whose buffers are bounded. Counting, hashing and writing then finish whatever the connection does.
  - **or every declared byte is counted.**

  From either point, a disconnect is ignored (`abortReceiving`). The input is then checked as before: exactly `Content-Length` bytes, then the digest, then validation.
- **A request destroyed before either point** is an incomplete upload, even if the parser was complete:
  - the spool file is removed after its writer closed;
  - the reservation is released;
  - nothing changes in the job store.
- **The runner** got no answer, so under I10 it resends the same bytes and digest while its lease holds. The resend is accepted.
- **No buffering is added:** there is no whole-body buffering, and no draining of a destroyed request.

**Which side of the boundary a disconnect falls on** depends on buffer sizes. Node 22's default stream high-water mark is 16 KiB on Windows and 64 KiB on Linux, so a body of a few tens of KiB can end in the pipeline on Linux and be paused in the request on Windows. Either way, the outcome follows the boundary above. The two F057 boundary tests size their bodies from `getDefaultHighWaterMark` so that each runs on its intended side on both platforms.

This narrows the design's original "a complete body is connection-independent" from the wire's completion to the application's. The owner accepted this boundary (PR #21, decision 30), and §10.4 and A35.13 of the design now state it.

### After the body is complete

The connection no longer matters:
1. A digest mismatch is refused directly. Otherwise the thread validates. Validation reads the envelope bounded, parses it, applies `validateStoredReport` in refuse mode, checks the job's key, generation and baseline, and runs the forbidden-string scan. Forbidden strings are the configured Lore URLs, their host:port, and the API's directories: data, reports, spool, installation, home and temporary ([how they match](report-generator.md#diagnostics-what-is-stored)).
2. One transaction commits T6 or T28. If the attempt is no longer current (cancel, expiry), it gets the state's answer, for example 410 or 409.
3. On T6, ownership of the spool file passes to the publication in the same synchronous step, so no await separates the commit from the handover. A disconnect at any point, including a lost 202, cannot remove an accepted input (A35.13).

The reservation is released when the publication's event commits (P5) or the result is refused. A spool file that cannot be removed keeps its bytes reserved and is listed as leaked **[4a]**.

## Publisher thread and fenced publication (§10.2)

`publishResult` (`publication.ts`), in the thread:

1. Re-read the spool file and check its digest.
2. Take the key's lock, `KeyLock.acquire` (PD-15 below), under the job's generation G. Possible outcomes:
   - held by someone else: deferred, `store_locked`, so the job waits and retries;
   - the store unusable, or no hard links: `store_error`.
3. Under the lock, decide:

   | Report on disk | Job | Outcome |
   |---|---|---|
   | None | any | Publish |
   | Valid | replace request whose expected generation matches | Publish |
   | Valid | no replace request, or another generation (a CLI `--replace` got there first, A34.6) | Keep it: T12, `external` |
   | Invalid | any | `store_conflict` |

4. Publish: temporary file G, fsync, then a check that the lock still names G, then the rename onto the report, then a directory sync on POSIX.
   - If the lock no longer names G, the rename does not happen: deferred `store_locked`. The temporary file is removed, and the other lock is left alone.
   - EPERM or EBUSY on Windows (a reader holds the file) is retried by the store, then deferred as `store_busy`.
5. **Cleanup** (`KeyLock.release`, then a check that G's staging and temporary files are gone, then a sync of `.locks`, and of the key's directory on the deferral paths). Release removes the lock only while it still names G. On a failed removal, the lock stays owned, and a later release can retry it. A lock that cannot be read is left in place, and release throws `LockReleaseError`.
6. Commit the event on the main thread (P5).

**The rename's outcome and the cleanup's outcome are separate (F053):**
- **Outcome.** Once the rename has happened, the outcome is `published` (or `replaced`), whatever the cleanup does. A cleanup failure is never turned into a deferral. Before the rename, a filesystem error is a deferral (`store_busy` or `store_error`), and the cleanup runs after it.
- **Cleanup.** Every outcome also says whether its cleanup finished durably (`cleanup.ok`). If it did not:
  - P5 is not committed.
  - The job stays `publishing`, so its files of G stay owned.
  - The main thread runs the in-process recovery of §10.3 for the job instead: observe, perform, `completeRecovery`. A published report gives T11; a deferral whose cleanup failed gives T16 (interrupted, requeued).
  - If that recovery also fails, the job stays `publishing` and is listed as stuck. The next start recovers it.
- **What is unchanged:** a failed directory sync after the report's own rename. It keeps the approved behaviour of `publishReport` (a warning; the report is in place).

**Coexistence with `lorehub-report` (§10.5):** both use the same lock. The API defers on a CLI's lock, and a CLI run against the API's lock exits 3 (A34.7).

**PD-15, the atomic lock (`@lorehub/report-store` `lock.ts`):**
1. The lock record is written to `<key>.lock.tmp-<G>`: exclusive, 0600, fsynced.
2. It is hard-linked to `<key>.lock`. `link` fails with EEXIST exactly as `open wx` did, so a lock file always holds a complete record.
3. The staging name is removed.

A crash between steps leaves at most the staging file, whose name carries G. Recovery removes it only when G is a `publishing` job's generation and its record does not name another generation (A34.10). A file system without hard links cannot take the lock: `LockUnsupportedError`, fail closed, nothing left behind; there is no fallback.

## Recovery (§10.3)

**Crash points** (fault-injection names; the design's P1–P5, plus PD-15's two lock steps and the rename). Columns: where the process stops, then the job after a restart.

| Point | Where the process stops | After a restart |
|---|---|---|
| `received` | Body complete, before validation | `running` attempt → R0 `interrupted`; spool cleaned |
| `P1` | T6 committed, before the lock | `publishing` → R2: nothing of G on disk → `interrupted` (T16), requeued |
| `lock-staged` | Staging file G written, no lock | R2 removes staging G → T16 |
| `lock-linked` | Lock G linked, staging G still there | R2 removes staging G, then lock G → T16 |
| `P2` | Lock G held | R2 removes lock G → T16 |
| `P3` | Temporary file G written, before the rename | R2 removes temporary G, then lock G → T16 |
| `renamed` | Report G in place, lock G still held | R2: report G valid → `succeeded` (T11), lock G removed |
| `P4` | Lock released, event not committed | R2: report G valid, no lock → `succeeded` (T11) |

**What R2 observes (F054).** R2 looks up the exact paths of the job's generation G:
- the report;
- the lock;
- the temporary file `<report>.tmp-<G>`;
- the lock staging file `<key>.lock.tmp-<G>`.

It lists no directory, so the number of other files in a directory (any count, including beyond the store scan's 10,000-entry cap) cannot hide one of G's files.

**The durability barrier (F053).** An earlier attempt may have unlinked a file of G and then failed to sync its directory. This can happen in the publication's own cleanup, or in a recovery that stopped. The file is then missing, so a fresh plan has no removal for it, but the removal is not durable. Every plan therefore carries a barrier, and `completeRecovery` commits only when the barrier was synced in full, even when the plan has no action:

| Plan | Barrier, synced in order after the actions |
|---|---|
| Report G published (T11) | `.locks` only. The key directory's durability is that of the report's rename, whose failed sync stays a warning (`publishReport`, unchanged); no temporary file of G is left after a rename. |
| Interrupted (T16), or blocked (T18) | The key's directory, then `.locks` |

- A directory that does not exist counts as synced: nothing can have been removed from it.
- The barrier syncs directories only. It never touches a file, so the ownership rules below are unchanged.
- A failed sync leaves the job `publishing`. At start-up the start is refused; in process the job is listed as stuck. Each later recovery plans again, and the first one whose syncs all succeed completes it.

What R2 does with the key's files:
- **Report G valid:** decides first. The job is `succeeded`. An unreadable lock beside it is left and listed (A34.12).
- **Report invalid:** `recovery_blocked`, nothing touched.
- **Files of another generation, and unreadable locks:** never removed (A34.3, A34.4). They are listed by `admin status` with their paths.

**The same recovery in-process.** When the publisher thread fails during a publication, or the publication's cleanup did not finish durably, the main thread runs the same sequence for that job: observe → plan → perform (actions, then the barrier) → `completeRecovery`. After a thread failure it first waits for the thread's `exit`, and a new thread does the work (A35.6). A job that cannot be recovered in-process stays `publishing` and is listed as stuck. The next start recovers it; nothing retries it automatically before then **[4a]**.

**Directory durability** (fail closed):

| Platform | Behaviour |
|---|---|
| POSIX | Every removal and rename is followed by an fsync of its directory. Every recovery ends with its barrier. A failed sync fails the action or the barrier, so the completion is not committed. **One exception:** a failed sync of the key's directory after the report's own rename stays a warning (`publishReport`, approved in PR #12): the report is in place, the outcome is `published`, and the barrier for a published report does not include that directory (§10.1). |
| Windows | Node cannot sync a directory, so a power loss can undo a removal. A file that comes back names a generation whose job is no longer `publishing`: it then has an unknown owner. A lock of that kind blocks its key (`store_locked`); nothing removes it automatically; `admin status` lists it. An operator who has checked removes it. |

## Status and progress for the page (stage 5)

The page learns a job's state through the browser listener, read only and without authentication like every browser route (design section 16):

- **In the report lookup:** `processing`, from the job store by the report's key, read before the report ([report-api.md](report-api.md#processing-stage-5)).
- **`GET /api/repos/:server/:repo/revisions/:rev/processing?repositoryId=`:** the same view alone, from the job store only. No Lore call, no report read: one SQLite read through the `UNIQUE(server, repository_id, revision, baseline, processor_version)` index's prefix (`JobStore.findByReportKey`; the most recently updated job of the key, any baseline; rule E applied, nothing written). The page polls it every 3 s while a job is active.

What it shows is a fixed view (`apps/api/src/processing/status.ts`): state, `replacing`, `cancelRequested`, claims, failures, the attempt limit, the retry time, the code, and progress. Never runner names, tokens, lease data, generations, log text or paths.

**Progress** comes from the worker's own counts, never an estimate:
1. The worker writes `progress.json` in its work directory (`apps/cli/src/report/progress.ts`): `{ "phase": "cloning" }` before it opens the revision, then `{ "phase": "comparing", "filesDone", "filesTotal" }` from a callback of `buildCommitReport` (`onProgress`, additive). Writes are a temporary file renamed over the target, at most once a second except the first and last count, and never fail the worker.
2. The runner reads it at each heartbeat (bounded: a regular file, not a link, at most 256 bytes, exactly one of the two shapes; anything else is no progress) and sends it as `progress`. The heartbeat cadence is unchanged (15 s).
3. The API checks it again (exactly the two shapes, counts ≤ 10,000,000, done ≤ total). It keeps the latest per job in memory only, for the attempt it came from, and only from a heartbeat it answered 200 for a running job. An invalid progress is ignored, not refused, so a bad file never ends an attempt; a body over 2 KiB or not an object is still 400. At most 256 entries; the sweep drops those whose attempt no longer runs. Nothing about progress is written to SQLite, and a restart forgets it until the next heartbeat.

The view shows progress only while its attempt runs, so a retried job never shows the previous attempt's count.

**Cost** (`scripts/measure/status-polling.ts`): the API in its own process with a job queued, one running with progress, and a published report; a browsing loop alone, then with many pages polling every 3 s. Results are in the PR.

## Admin listener and `lorehub-admin`

Every admin route needs `Authorization: Bearer <admin.token>`. The admin CLI talks only to this listener and never opens the job store; the API is the store's only writer.

| Route | Does |
|---|---|
| `POST /admin/v1/jobs` `{ server, repository, revision }` | Enqueue. The repository id comes from a fresh Lore listing, the baseline from `browser.revision`. A changed identity answers 409 `identity_changed`. 201 new, 200 existing (T2). |
| `GET /admin/v1/jobs?state&limit`, `GET /admin/v1/jobs/:id` | Jobs; one job with its attempts and history (never token hashes). |
| `POST /admin/v1/jobs/:id/cancel`, `/retry`, `/replace` | Lifecycle requests. Replace of an invalid report: 409 `report_invalid` **[4a]**. |
| `GET /admin/v1/status` | Counts by state; blocked and stuck jobs; locks left; invalid reports; the store scan (locks, staging, temporary and work files with owners); spool files and bytes; capacity and publisher statistics; `supervisedRunner` (below); `loreCalls` (the browser's Lore operations running, queued and timed out, item 4); `otherProcessorVersionJobs` (ES-6: `total`, `counts` by state and up to 50 `jobs` with `id`, `state`, `processorVersion`, `leaseActive`: unfinished jobs of another processor version, which this version's runners never claim). |
| `POST /admin/v1/runners` `{ name, servers, repositories?, kind? }` | Adds a runner. Its token is in the answer, once. `kind` is `reports` (the default) or `builds`, for a builder ([builds.md](builds.md)); a token works only on the listener of its kind. |
| `GET /admin/v1/runners`, `POST /admin/v1/runners/:name/revoke` | List, revoke. |
| `/admin/v1/builds…` | Game builds, with a `builds` section only ([builds.md](builds.md)). |
| `GET /admin/v1/access`, `POST /admin/v1/access/grant`, `/revoke`, `/community` | Item 4: principals and repository grants, community marks ([access-control.md](access-control.md)). |

```sh
npm run admin -- status                       # URL and token file from LOREHUB_CONFIG
npm run admin -- enqueue local game <revision>
npm run admin -- enqueue-revisions local game --file revisions.txt --limit 50   # backfill in batches (docs/git-import.md)
npm run admin -- runner add runner-1 --servers local
npm run admin -- --url http://127.0.0.1:4302 --token-file data/admin.token jobs --state publishing
```

**`supervisedRunner`** (stage 5) is the profile A runner's health, null without one. Only the admin listener has it; no browser route says anything about runners.

| Field | Meaning |
|---|---|
| `name` | The supervised runner's name |
| `condition` | `running` (operational), `starting`, `restarting` (waiting out the backoff after an exit it did not ask for), `stopping`, `stopped`, or `held`: it is not restarted and an operator must act (exit 2, 3 or 4, or a forced stop that left a process or could not be verified) |
| `operational` | `condition` is `running` |
| `state`, `pid`, `starts`, `lastExit` | The supervisor's own state, the child's pid, starts so far, the last exit (code, signal, time) |
| `held` | Why it is held, else null |

`lorehub-admin status` prints the JSON as before, and on stderr one line when the supervised runner is held (`… is held and is not restarted (reason). An operator must act; see docs/runner.md.`) or otherwise not running, and one line when `otherProcessorVersionJobs` is not empty (`N unfinished job(s) belong to another processor version and will not be claimed …`). The exit code stays 0: the status was read.

- **URL:** must be http on a loopback address.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | Accepted |
  | 1 | Refused; the API's answer is printed |
  | 2 | Usage or configuration |
  | 3 | API unreachable |

## Listeners: routes, limits, timeouts

Each listener serves only its own routes: every route of one listener answers 404 on the other two (A36.4). On the runner and admin listeners, unknown routes answer 404 before authentication **[4a]**. A request with a non-loopback peer or `Host` answers 403 `forbidden_host` and the connection closes.

| | Browser | Runner | Admin |
|---|---|---|---|
| Headers timeout | 10 s | 10 s | 10 s |
| Request timeout | 120 s | 120 s | 120 s |
| Idle socket timeout | — | 30 s | 30 s |
| Keep-alive | 72 s | 5 s | 5 s |
| Max connections | — | 64 | 64 |
| Body limit | none (GET only) | 4 KiB JSON; result 16 MiB streamed | 4 KiB JSON |

Notes:
- Fastify applies no timeouts to a server made by `serverFactory`, so the factory sets them all (`http-server.ts`).
- The connections are checked every second.
- A client sending its headers over more than 10 s is refused on all three listeners (A35.5).

## Security notes

- **The API never sends Lore credentials or URLs to a runner.** A runner gets server keys, repository ids, name hints and revisions.
- **Tokens:** neither tokens nor token hashes are logged. The listeners' request serializers log method and path only, and the crash tests grep the debug logs for every token.
- **Admin token file:** created 0600 and refused on POSIX if others can read it. On Windows its protection is the data directory's ACL (Q13).
- **Publisher thread:** runs with an empty environment (A36.1, API side).
- **Runner side (4b):** the supervised runner child gets an environment allow-list and its token on stdin only (A36.1, A36.2); profile B is tested on Linux (A36.6). See [runner.md](runner.md#isolation).
- **Still to do in stage 6:** TLS and remote runners.

## Fault injection (tests only)

`LOREHUB_TEST_FAULT=<point>[:<action>[:<times>]][,<point>…]` arms one or more points in `faults.ts`. Actions are `block` (the default), `throw`, `exit`, `hang`, `eperm` and `eio`. With `times`, only the first `times` hits of the point act; the count is kept per thread.
- **Points:** `received`, `validate`, `P1`, `lock-staged`, `lock-linked`, `P2`, `P3`, `renamed`, `P4`, `observe`.
- **Filesystem points:**
  - in publication's cleanup: `release` (removing G's lock or staging file) and `release-sync` (a directory sync);
  - in recovery: `recovery-sync`, a directory sync after a removal or in the barrier. It is hit in the thread when recovery runs in process, and on the main thread at start-up.
- **`eperm` and `eio`** throw a filesystem error with that code. They are meant for the filesystem points.
- **`block`** writes `LOREHUB_FAULT <point>` to stdout, then waits forever. The crash tests then kill the process (SIGKILL / TerminateProcess) and restart it.
- **`exit`, `throw` and `hang`** in the thread exercise the thread-failure paths.

The variable is read by `apps/api/src/main.ts` only. Unset, every hit is a no-op.

## Mixed-load measurement

`scripts/measure/processing-load.ts` (A35.4, with A35.3 and A35.7) runs the API in its own process with a fake Lore browser. It measures:
- **Browsing:** an M§6-style loop of page views, each a repository list, a revision detail and a small report lookup, measured idle, then for 60 s while fake runners send back-to-back results of about 16 MiB.
- **Large lookups (A35.7):** five lookups of a 16 MiB report.

The API process reports its own event-loop delay (`monitorEventLoopDelay`, 1 ms resolution), RSS and heap every 500 ms. Results are in the PR. The Lore side is faked, so these numbers isolate the API's own cost; a real Lore server shares the machine's CPU and network.

Stage 4b adds `--actual` (actual runner processes in place of the scripted runners) and `--lore <url>` (the actual worker against a real Lore server): [runner.md](runner.md#mixed-load-measurement-with-the-actual-runner).

## Tests

`apps/api/test/processing/`:

| File | Covers |
|---|---|
| `e2e.test.ts` | E2E: enqueue → claim → heartbeat → upload → publication → `succeeded` → lookup and revision page; long poll |
| `admission.test.ts` | A35.1, A35.2/12, A35.3 (a 16 MiB body streamed: with 12 MiB received and a forced GC, the API holds under 2 MiB of it), A35.8–A35.13, A33.10; F055 (repeated idle polls leave no waiters), F056 (revocation while a claim waits), F057 (`Capacity` abort while receiving; a disconnect between the last byte and the spool's close; the receipt boundary on both sides (parser complete but bytes still in the request behind backpressure, then a disconnect → incomplete, no change, resend accepted; the request stream ended but nothing counted, then a disconnect → published); 25 aborted uploads) |
| `publication.test.ts` | F053: lock removal or directory sync failing after the rename (still published, `cleanup.ok` false, lock G kept); EPERM/EBUSY at the rename, with and without a failed cleanup; replacement; the lock lost before the rename; `performActions`' barrier with no action (synced, failing, partial, missing directory); `KeyLock.release` ownership |
| `listeners.test.ts` | A36.3, A36.4, A35.5, runner tokens, timeouts, A36.1 API side, processing off |
| `recovery.test.ts` | R2 table, A34.3–A34.13, A34.15/16, A35.6, CLI coexistence. F053 at process level: `release:eperm` and `release-sync:eio` end `succeeded` by T11 with no lock left. The F053 barrier through the real observe → plan → perform → complete sequence: in process (T11; T16 after P3), each with repeated `recovery-sync` failures (job stays publishing) and then success; at start-up (T11, T16), each with refused starts until the sync succeeds; another generation's files left. F054: R1 refusal and R2 removal with 10,001 decoys in each directory. The reconciliation fence: a publication between the read and the commit. |
| `crash.test.ts` | Process kill and restart at every crash point (A34.2), five kill/restart scenarios |
| `status.test.ts` | Stage 5: the status view and progress checks; every lifecycle state through the lookup and the status endpoint (queued, running with progress, invalid progress ignored, publishing, succeeded); A38.7 (a failed and a cancelled replacement leave the report byte-identical, also while queued and running); an invalid report beside a job; first generation failed, then retried; rule E and progress fenced by attempt; input checks, no Lore call, the route absent on the other listeners and with processing off; `supervisedRunner` on the admin status only |
| `supervisor.test.ts` | 4b, profile A: the supervised runner's start, use and stop; its environment, argv and stdin (A36.1, A36.2); restarts and held exits; stage 5: `supervisedRunner` running, `restarting`, `held` for exits 2, 3 and 4 with the CLI's line, and every condition as a unit; its record and token file; F060, the forced stop of an unresponsive real runner and its real worker's own process group, verified, with survivors held and not verified (and the API's pipe ends closed), and on Windows a failed taskkill held; F061, spawn failures settled once and bounded output lines |
| `force-stop.test.ts` | 4b, F060: the forced stop's verification against a simulated `/proc`, signals and taskkill, on every platform: unreadable or unparseable entries, a table that can't be listed, failed or ineffective signals, a stop that takes effect late, a process that never stops, a descendant that leaves the tree, a reused pid (never signalled), the runner gone before its tree was read, a tree that keeps changing; taskkill failed, thrown or timed out though the runner exited |

Other test files:
- `packages/report-store/test/lock.test.ts`: PD-15 and the publisher registration.
- `packages/report-store/test/replace-read.test.ts`: A38.6.
- `packages/jobs/test/stage4a.test.ts`, `receipt.test.ts`: reconciliation events, staging recovery, I10.
- `packages/jobs-sqlite/test/runners.test.ts`: migration 2.
- `apps/cli/test/admin.test.ts`: the admin CLI.
- `packages/jobs/test/store.test.ts` (both stores): `findByReportKey` (stage 5).
- `apps/cli/test/report-progress.test.ts`: the progress file's writer and bounded reader (stage 5).
- `packages/core/test/budgets.test.ts`: `onProgress` (stage 5).
- `apps/runner/test/`: the runner (4b; [runner.md](runner.md#tests)).

## Limitations

- **Deployment:** loopback only (no TLS, no remote runner).
- **Progress age:** progress is as old as the last heartbeat, up to 15 s, and is forgotten by an API restart until the next heartbeat.
- **Runner health:** the admin status shows the supervised (profile A) runner only. A profile B runner's health is its service manager's; the API knows only its last requests.
- **Status by key:** the status shows the most recently updated job of the key, any baseline. The page's lookup reconciles the report's baseline as before.
- **Windows durability:** no directory durability on Windows (see above, fail closed).
- **Main-thread report reads:** the 16 MiB report lookup (existing path, A35.7) still reads and projects on the main thread; measured, not changed (Q14).
- **Early refusals:** a refusal before the body closes the connection. A runner still writing a large body may then see a reset instead of the answer; I10 treats that as "no answer", a resend while the lease holds.
- **Single API:** one API per report store and per data directory. A second refuses to start.
