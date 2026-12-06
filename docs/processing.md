# Durable report processing in the API (stage 4a)

The API side of the report pipeline in
[report-processing-pipeline.md](design/report-processing-pipeline.md):
- the job store and lifecycle in the running API;
- the runner and admin listeners and the runner protocol (section 12);
- admission before the body (10.4);
- one publisher thread with fenced publication (10.2);
- start-up recovery and reconciliation of the two stores (10.3);
- the `lorehub-admin` CLI (13.4).

The runner itself (`apps/runner`, its supervision and isolation profiles) is stage 4b. Until then, the tests drive the protocol with a scripted fake runner.

Section numbers (§) refer to the design document. Decisions taken here without an owner decision are marked **[4a]** and listed in the PR.

## Contents

- [Turning it on](#turning-it-on)
- [Architecture](#architecture)
- [Start-up sequence](#start-up-sequence)
- [Runner protocol (version 1)](#runner-protocol-version-1)
- [Result admission and capacity (§10.4)](#result-admission-and-capacity-104)
- [Publisher thread and fenced publication (§10.2)](#publisher-thread-and-fenced-publication-102)
- [Recovery (§10.3)](#recovery-103)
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
  "servers": [{ "id": "local", "label": "Local Lore", "url": "lore://lore.example.test:41337" }],
  "processing": { "runner": { "port": 4301 }, "admin": { "port": 4302 } }
}
```

Configuration rules:
- **Hosts:** each listener's `host` defaults to `127.0.0.1` and must be a loopback address. A runner listener on another address needs TLS, which is stage 6. The admin listener serves this machine only.
- **Ports:** the three listener ports must differ.
- **Reserved server ids:** `runner` and `admin` join `api` and `assets` as reserved, because the web app's URLs start with the server id.

What the API keeps in `dataDir` when processing is on:

| Path | What |
|---|---|
| `jobs.db` (+ `-wal`, `-shm`) | The job store (`@lorehub/jobs-sqlite`, migration 2). |
| `admin.token` | The admin token: 64 hex characters, created 0600 at first start and reused afterwards. |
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

   Then `completeRecovery` commits the event, fenced on exactly the actions performed. If an action fails, its directory sync fails, or the commit is refused, the start stops, and the next start plans again from disk.
7. **Reconciliation**, of every `succeeded` job against its key's report (`decideReconciliation`):

   | Report on disk | Outcome | Row |
   |---|---|---|
   | Missing | A new cycle | `RC.report_missing` |
   | Valid, of another generation | Recorded `external` | `RC.external` |
   | Invalid | Listed in `admin status` | — |
   | No job for it | Ignored (discovery is stage 7) | — |

   Reconciliation never deletes or rewrites a report (A34.9). This covers a power loss that undid a rename, and a job store restored from a backup (A34.11).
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
- Revocation takes effect at once and is never undone.
- Runner records are never deleted.

**Scope:**
- A runner gets only jobs of the server keys in its record that it also lists in its claim **[4a: the intersection]**, and of the record's repositories when it has any.
- Scope steers scheduling only; Lore decides what the runner can read (§13.6).

| Endpoint | Body | Answers |
|---|---|---|
| `POST /runner/v1/claim` | `{ protocol: 1, processorVersion, handlers, servers }` | 200 with the job; 204 after a long poll (25 s) with nothing claimable; 429 `claim_waiting` if this runner already has a claim waiting (A35.8) |
| `POST /runner/v1/jobs/:id/heartbeat` | `{ leaseToken, progress? }` (progress ≤ 2 KiB) | 200 `{ leaseExpiresAt }` or `{ state: "publishing" }`; 409 `stale`; 410 `cancelled` |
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

**After the body is complete,** the connection no longer matters:
1. A digest mismatch is refused directly. Otherwise the thread validates. Validation reads the envelope bounded, parses it, applies `validateStoredReport` in refuse mode, checks the job's key, generation and baseline, and runs the forbidden-string scan. Forbidden strings are the configured Lore URLs, their host:port, and the API's directories.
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

4. Publish: temporary file G, fsync, rename onto the report, then directory sync on POSIX. EPERM or EBUSY on Windows (a reader holds the file) is retried by the store, then deferred as `store_busy`.
5. Release the lock (only while it still names G), then commit the event on the main thread (P5).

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

What R2 does with the key's files:
- **Report G valid:** decides first. The job is `succeeded`. An unreadable lock beside it is left and listed (A34.12).
- **Report invalid:** `recovery_blocked`, nothing touched.
- **Files of another generation, and unreadable locks:** never removed (A34.3, A34.4). They are listed by `admin status` with their paths.

**The same recovery in-process.** When the publisher thread fails during a publication, the main thread waits for its `exit`, then runs the same observe → perform → `completeRecovery` for that job through a new thread (A35.6). A job that cannot be recovered in-process stays `publishing` and is listed as stuck; the next start recovers it.

**Directory durability** (fail closed):

| Platform | Behaviour |
|---|---|
| POSIX | Every removal and rename is followed by an fsync of its directory. A failed sync fails the action, so its completion is not committed. |
| Windows | Node cannot sync a directory, so a power loss can undo a removal. A file that comes back names a generation whose job is no longer `publishing`: it then has an unknown owner. A lock of that kind blocks its key (`store_locked`); nothing removes it automatically; `admin status` lists it. An operator who has checked removes it. |

## Admin listener and `lorehub-admin`

Every admin route needs `Authorization: Bearer <admin.token>`. The admin CLI talks only to this listener and never opens the job store; the API is the store's only writer.

| Route | Does |
|---|---|
| `POST /admin/v1/jobs` `{ server, repository, revision }` | Enqueue. The repository id comes from a fresh Lore listing, the baseline from `browser.revision`. A changed identity answers 409 `identity_changed`. 201 new, 200 existing (T2). |
| `GET /admin/v1/jobs?state&limit`, `GET /admin/v1/jobs/:id` | Jobs; one job with its attempts and history (never token hashes). |
| `POST /admin/v1/jobs/:id/cancel`, `/retry`, `/replace` | Lifecycle requests. Replace of an invalid report: 409 `report_invalid` **[4a]**. |
| `GET /admin/v1/status` | Counts by state; blocked and stuck jobs; locks left; invalid reports; the store scan (locks, staging, temporary and work files with owners); spool files and bytes; capacity and publisher statistics. |
| `POST /admin/v1/runners` `{ name, servers, repositories? }` | Adds a runner. Its token is in the answer, once. |
| `GET /admin/v1/runners`, `POST /admin/v1/runners/:name/revoke` | List, revoke. |

```sh
npm run admin -- status                       # URL and token file from LOREHUB_CONFIG
npm run admin -- enqueue local game <revision>
npm run admin -- runner add runner-1 --servers local
npm run admin -- --url http://127.0.0.1:4302 --token-file data/admin.token jobs --state publishing
```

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
- **Still to do in 4b and stage 6:** the runner child's environment allow-list, argv and token handling, and profile B (A36.1 and A36.2 runner side, A36.6) are stage 4b. TLS and remote runners are stage 6.

## Fault injection (tests only)

`LOREHUB_TEST_FAULT=<point>[:block|throw|exit|hang]` arms one point in `faults.ts`.
- **Points:** `received`, `validate`, `P1`, `lock-staged`, `lock-linked`, `P2`, `P3`, `renamed`, `P4`, `observe`.
- **`block`** writes `LOREHUB_FAULT <point>` to stdout, then waits forever. The crash tests then kill the process (SIGKILL / TerminateProcess) and restart it.
- **`exit`, `throw` and `hang`** in the thread exercise the thread-failure paths.

The variable is read by `apps/api/src/main.ts` only. Unset, every hit is a no-op.

## Mixed-load measurement

`scripts/measure/processing-load.ts` (A35.4, with A35.3 and A35.7) runs the API in its own process with a fake Lore browser. It measures:
- **Browsing:** an M§6-style loop of page views, each a repository list, a revision detail and a small report lookup, measured idle, then for 60 s while fake runners send back-to-back results of about 16 MiB.
- **Large lookups (A35.7):** five lookups of a 16 MiB report.

The API process reports its own event-loop delay (`monitorEventLoopDelay`, 1 ms resolution), RSS and heap every 500 ms. Results are in the PR. The Lore side is faked, so these numbers isolate the API's own cost; a real Lore server shares the machine's CPU and network.

## Tests

`apps/api/test/processing/`:

| File | Covers |
|---|---|
| `e2e.test.ts` | E2E: enqueue → claim → heartbeat → upload → publication → `succeeded` → lookup and revision page; long poll |
| `admission.test.ts` | A35.1, A35.2/12, A35.3 (a 16 MiB body streamed: with 12 MiB received and a forced GC, the API holds under 2 MiB of it), A35.8–A35.13, A33.10 |
| `listeners.test.ts` | A36.3, A36.4, A35.5, runner tokens, timeouts, A36.1 API side, processing off |
| `recovery.test.ts` | R2 table, A34.3–A34.13, A34.15/16, A35.6, CLI coexistence |
| `crash.test.ts` | Process kill and restart at every crash point (A34.2), five kill/restart scenarios |

Other test files:
- `packages/report-store/test/lock.test.ts`: PD-15 and the publisher registration.
- `packages/report-store/test/replace-read.test.ts`: A38.6.
- `packages/jobs/test/stage4a.test.ts`, `receipt.test.ts`: reconciliation events, staging recovery, I10.
- `packages/jobs-sqlite/test/runners.test.ts`: migration 2.
- `apps/cli/test/admin.test.ts`: the admin CLI.

## Limitations

- **Deployment:** loopback only (no TLS, no remote runner); no `apps/runner` (4b); no page status or polling (stage 5); no discovery (stage 7).
- **Windows durability:** no directory durability on Windows (see above, fail closed).
- **Main-thread report reads:** the 16 MiB report lookup (existing path, A35.7) still reads and projects on the main thread; measured, not changed (Q14).
- **Early refusals:** a refusal before the body closes the connection. A runner still writing a large body may then see a reset instead of the answer; I10 treats that as "no answer", a resend while the lease holds.
- **Single API:** one API per report store and per data directory. A second refuses to start.
