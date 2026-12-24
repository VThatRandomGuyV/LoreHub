# The local processing runner (stage 4b)

`apps/runner` claims jobs from the API's runner listener, produces each report in a worker process and sends the result back. The design is [report-processing-pipeline.md](design/report-processing-pipeline.md), sections 7, 8, 10.4 and 11 to 13. The API side (job store, listeners, admission, publication, recovery) is stage 4a: [processing.md](processing.md).

Section numbers (§) refer to the design document. Decisions taken here without an owner decision are marked **[4b]** and listed in the PR.

## Contents

- [Two ways to run it](#two-ways-to-run-it)
- [Configuration](#configuration)
- [What one attempt does](#what-one-attempt-does)
- [The lease, heartbeats, results and failures](#the-lease-heartbeats-results-and-failures)
- [Cancellation and stopping](#cancellation-and-stopping)
- [The work root and leftovers](#the-work-root-and-leftovers)
- [Exit codes](#exit-codes)
- [Isolation](#isolation)
- [Profile B on Linux (systemd)](#profile-b-on-linux-systemd)
- [Tests](#tests)
- [Mixed-load measurement with the actual runner](#mixed-load-measurement-with-the-actual-runner)
- [Limitations](#limitations)

## Two ways to run it

| | Profile A: supervised | Profile B: its own OS user |
|---|---|---|
| Started by | the API (`processing.runner.supervise`) | a service manager (systemd unit, Windows service) |
| OS user | the API's | its own (`lorehub-runner`) |
| API address and token | one line on stdin, written by the API | its configuration file and its own token file (0600) |
| Stops when | stdin ends (the API stops or dies) | SIGTERM, SIGINT or SIGHUP (its terminal closed) |
| For | development and the private sandbox only | single-host installs with real assets |

**Profile A.** Add `supervise` to the API's runner listener. `config` is the runner's configuration file, relative to the API's configuration file; `name` is the runner record the API owns for it (default `supervised`).

```json
"processing": {
  "runner": { "port": 4301, "supervise": { "config": "runner.config.json" } },
  "admin": { "port": 4302 }
}
```

At its first start the API creates the record and keeps its token in `<dataDir>/supervised-runner.token` (0600). Later starts reuse both. Runner records change only by revocation (stage 4a), so the token is not rotated per start **[4b]**. These refuse the API's start: a revoked record, a missing token file, or a token file that doesn't match the record. In that case choose another `name` and revoke the old record. A token file without a record (a job store restored from before the record existed) is replaced.

The API starts `node apps/runner/src/main.ts --supervised` once its runner listener is bound. It restarts an exit it did not ask for after 1, 2, 4 … 60 s, and resets the backoff after a minute of running. Exits 2, 3 and 4 are not restarted **[4b]**: they need an operator, and the runner stays stopped until the API is restarted. `admin status` shows it as `supervisedRunner.condition: "held"` with the reason, and `lorehub-admin status` says so on stderr (stage 5; [processing.md](processing.md#admin-listener-and-lorehub-admin)); the API's log does too. When the API stops, it ends the runner's stdin first and waits up to 60 s for the runner to stop by itself, then kills its tree.

**Profile B (standalone).**

```sh
npm run admin -- runner add runner-1 --servers local      # prints the token once
# store it in the runner's token file, 0600, owned by the runner's user
LOREHUB_RUNNER_CONFIG=runner.config.json npm run runner
# or: node --experimental-strip-types apps/runner/src/main.ts --config runner.config.json
```

The token is never taken from argv or the environment (A36.2).

## Configuration

[apps/runner/runner.config.example.json](../apps/runner/runner.config.example.json):

```json
{
  "api": "http://127.0.0.1:4301",
  "tokenFile": "runner.token",
  "workRoot": "runner-work",
  "servers": [{ "url": "lore://127.0.0.1:41337" }],
  "limits": { "maxHandledFiles": 500, "maxFileMiB": 64, "maxDownloadMiB": 2048, "heapMiB": 1024, "minFreeMiB": 2048 }
}
```

| Key | Meaning |
|---|---|
| `api` | Standalone only. The runner listener: `http`, a loopback address, a port, nothing else (TLS and remote runners are stage 6). |
| `tokenFile` | Standalone only. 64 hex characters. Not a link; on POSIX, 0600 (no group or other bits) and owned by the runner's user. |
| `workRoot` | The runner's own directory for work directories (created 0700). One runner per work root. |
| `loreAccessTokenFile` | Optional. The Lore access token (operations.md). |
| `servers` | The Lore servers this runner reads, each `{ "url": "lore://host:port" }` or `lores://` (verified TLS). The API sends server keys only, never a Lore URL or credential (§12); the runner maps each key to a URL given here and claims only jobs of these servers. |
| `limits` | `maxHandledFiles`, `maxFileMiB` (the stage 1 core pre-checks), `maxDownloadMiB` (PD-10 download budget per job, default 2048), `heapMiB` (the worker's `--max-old-space-size`), `minFreeMiB` (no claim with less free disk on the work root, §11). |
| `graphViews` | Optional, default `true`. Whether reports carry optional Blueprint graph views ([report-api.md](report-api.md#graph-views)). `false`: the worker builds no views at all and the producer stores the semantic report only (`E0`). Use it to publish a revision whose views the API refuses (below), or to spare the time and memory views take. |

Relative paths are relative to the configuration file. A supervised runner's configuration must not contain `api` or `tokenFile` **[4b]**: the API gives both on stdin.

## What one attempt does

```text
claim (long poll, 25 s) → <generation>.owner.json, then <generation>/ in the work root
  → worker (stage 1 producer: allow-listed environment, stdio drained, below-normal priority,
            --max-old-space-size, the attempt's wall clock)
  → envelope (bounded read, validated, forbidden-content check) → POST result (I10 resends)
  → the worker has exited → remove <generation>/ and its owner record → claim again
```

- **One job at a time** (§11). The parent never loads the Lore SDK and never parses asset bytes: the worker does both.
- **The worker's output** goes into a 64 KiB ring. Its last 8 KiB is logged when an attempt fails **[4b]**.
- **Before each claim**, the runner checks free disk on the work root.
- **Progress** (stage 5). The worker writes `progress.json` in the attempt's work directory: `cloning`, then `comparing` with its file counts. At each heartbeat the runner reads it boundedly (a regular file, not a link, at most 256 bytes, exactly one of the two shapes, else nothing) and sends it as `progress`. The heartbeat cadence is unchanged, so the page's count is up to 15 s old. See [processing.md](processing.md#status-and-progress-for-the-page-stage-5).
- **The download budget per job** (PD-10, `limits.maxDownloadMiB`, default 2048): the worker stops reading once the job's files would exceed it, file by file from metadata sizes; a file that does not fit is `download_limit` (operational readiness; [operations.md](operations.md#limits)).
- **Graph views** (processor version 3). After the semantic envelope has passed every check, the producer adds the worker's graph views when the result passes the same checks again and fits `maxStoredBytes`; otherwise it publishes the semantic envelope alone. A view holding a forbidden string (a local directory, a server URL) is left out as `withheld`. A **supervised** runner gets the API's own forbidden strings (its directories and every configured server URL; [processing.md](processing.md#result-admission-and-capacity-104)) on stdin with its token, so it withholds every view the API's publisher would refuse. A **standalone** runner (profile B) knows only its own directories: if a view holds one of the API's directories, the API refuses the result (`forbidden_content`, nothing published). Keep the API's directories out of the asset content, or rerun that revision with `graphViews: false`.
- **Lore access token** (`loreAccessTokenFile`, optional): read at start (a regular 0600 file of this user holding a JWT) and given to each worker in its IPC job message only. Allowed only when every server is `lores://` or a loopback `lore://` ([operations.md](operations.md#lore-authentication)).

**Claim answers:**
- 204: claim again.
- 429: wait `Retry-After`.
- 401 (revoked or wrong token), 426 (another protocol) and 409 `processor_version_mismatch` (the API runs another processor version; since processor version 2, so a version-1 runner retries it instead; [operations.md](operations.md#upgrading-the-processor-version)): exit 3.
- No answer or 5xx: back off (1 s doubling, up to 30 s).
- A malformed claim answer: logged and ignored. Its lease expires on the API's side.

## The lease, heartbeats, results and failures

**The lease is kept conservatively** (§7, §8.3). The runner's lease ends `leaseMs` (60 s) after it *sent* the last call that renewed it: the claim, or a heartbeat answered 200. It is measured on the runner's own monotonic clock; the API's `leaseExpiresAt` is never compared with it. Only a 200 heartbeat renews it, never a 429, a 503 or a resend. When it ends, the runner kills its worker and discards the attempt. The API has ended the attempt by then (rule E), or will. No further call is made for that attempt.

**A late 200 never revives a lease (F058).** The renewal is checked against the clock when the answer arrives, not only by the watchdog's timer, which can fire late. A 200 that arrives after the runner's lease ended ends the attempt, as the watchdog would have, even when the heartbeat's own renewal (its send time plus 60 s) still lies ahead.

**The attempt's wall clock is a hard deadline (§7, F059).** It is the claim's send time plus the job's `wallClockMs` (10 min by default), on the runner's monotonic clock, and it spans the whole attempt, not only the worker. At the deadline:
- a worker that still runs is killed (its tree, as for a cancel), and its failure is reported as `timeout`;
- a result upload in flight is aborted by the runner. Aborting does not withdraw it. If the API had not yet received the whole body, the upload is incomplete and changes nothing (§10.4). If the API had already received it in full (the receipt boundary, F057, in [processing.md](processing.md)), it may still validate and publish the result after the deadline or the runner's disconnect;
- from then on the runner sends no heartbeat, renews nothing and sends no result.

The one call still allowed after the deadline is the attempt's failure report, with its retries. It is sent only while the lease, which is no longer renewed, still holds: at most 60 s past the deadline. Two cases are told apart once a result has been sent:
- **An ambiguous receipt:** the upload was aborted in flight, got no answer, or got 409 `result_in_progress`, 429 or 503. No failure follows it, because the API may still have the result or be publishing it. The attempt is discarded. If the API did not publish the result, the lease expires and the job is retried (`lost`).
- **A definitive rejection:** the API refused the request as malformed (400, 411, 413). The API did not take the result, so the runner reports `internal_error`, within the remaining lease like any failure. A result that is ready only after the deadline, before any upload, is reported as `timeout`. A narrower clock that covers only the worker was not used: it would need the owner's approval (§7).

**Every call and wait belongs to its attempt (F058).** A heartbeat answered 410 or 409, the end of the lease, and a stop all end the attempt. At once, its worker is killed, its HTTP requests in flight (heartbeat, result or failure) are aborted, and its retry waits end. Nothing more is sent for it, so the next claim is not held back by a `Retry-After` that no longer matters. `publishing` (a heartbeat's answer) ends result uploads and waits as accepted, and failure reports as moot.

**Heartbeats.** Every 15 s while the attempt is the runner's and its wall clock has not ended: while the worker runs, while the result is sent and resent, and while a failure is reported. Answers (`classifyHeartbeatAnswer`):

| Answer | Does |
|---|---|
| 200 `{ leaseExpiresAt }` | Renews the lease, if it arrives while the lease holds and before the wall clock ends |
| 200 `{ state: "publishing" }` | The API owns the job; heartbeats stop |
| 429, 503, none | Tried again sooner: after `Retry-After`, or 1, 2, 4, 8 s (capped at the interval) |
| 410 | Cancelled. The worker's tree is killed, the result discarded, the work directory removed (A34.16) |
| 409 (any code), anything else | The attempt is no longer current. The same as 410 |

**Results** (§10.4, I10; `classifyResultAnswer`, `resendDelayMs`). The envelope is sent with its SHA-256 as `X-LoreHub-Digest` and its exact `Content-Length`. Resends carry the same bytes and the same digest.

| Answer | Does |
|---|---|
| 202, 200 | Done. |
| 422 | Done: the API recorded the refusal and failed the job. |
| 409 `result_in_progress`, 429, 503, none | Resend after `Retry-After` or the backoff, only while the lease is valid and before the wall clock ends. |
| 409 `stale`, `digest_conflict` or any other 409; 410 | Discard. |
| 400, 411, 413 | A runner bug: reported as `internal_error`. |

**Failures.** These go through the `failure` call while the attempt is current and its lease holds; transient answers are retried (past the wall clock, only within the remaining lease). The API decides what each code means (§8.1): `identity_mismatch` is final, `worker_crashed` is retried, and so on. The producer's codes are:
- the worker's own codes;
- `timeout` (the attempt's wall clock);
- `worker_crashed`;
- `invalid_report`;
- `forbidden_content`;
- `report_too_large`;
- `internal_error`.

`classifyFailureAnswer` (in `@lorehub/jobs`, **[4b]**) maps 200 to recorded; 429, 503 and no answer to retry; anything else to discard.

## Cancellation and stopping

- **Cancel** (admin): the next heartbeat gets 410, the worker's tree is killed and the work directory removed. If the API restarted in between, its R0 ends the attempt `cancelled`, the next heartbeat gets 410, and the outcome is the same. The job is not claimed again until an operator retries it.
- **An API restart without a cancel:** R0 ends the attempt `interrupted`. The next heartbeat gets 409, the worker is killed, and the requeued job is claimed again.
- **Stopping the runner** (a signal, or the end of stdin when supervised): no new claim. A running attempt ends at once: its worker is killed and its work directory removed. **Nothing is reported for it [4b]**: its lease expires and the API retries the job, or the API's next start ends it (R0). The work root's lock is released.
- **A worker that survives its kill:** the runner reports `operator_required` if the attempt is still current and its lease holds, keeps the work directory (the worker may still use it), releases its lock and exits 4. Its next start refuses to claim while that worker still runs.

### Stopping a supervised runner

The API ends the runner's stdin and waits up to 60 s for it to stop by itself. A runner that stops by itself kills its worker, removes its work directory and releases its work root. A runner that hasn't stopped by then, because it is unresponsive or blocked, is killed together with its workers, and the kill is verified (F060):

- **Linux.**
  1. The runner's process group is frozen (SIGSTOP), so it can't start anything more.
  2. Its descendants are read from `/proc` by parent pid. Each one is frozen, together with the group it leads. That includes the worker, which the producer starts detached, so a SIGKILL to the runner's group alone would miss it.
  3. SIGSTOP takes effect asynchronously, so each process is read again until it is seen stopped (up to 2 s a round). Then the tree is read again. This repeats until a read made after every known process was seen stopped finds nothing new.
  4. The groups the known processes lead, each known process by pid, and the runner's group get SIGKILL.
  5. `/proc` is read until every known process has exited and the runner's exit is reported, for up to 10 s. A zombie counts as exited.

  Every descendant ever seen is kept, by pid and start time (`/proc/<pid>/stat` field 22). A process that later leaves the tree, because its parent exited, is therefore still killed and checked. Nothing is signalled without being read again first with the same start time, so a pid that now names another process is never signalled. A group is signalled only while that process still leads it, and the runner's group only until the runner's exit is reported (until then its pid can't be reused).
- **Windows.** `taskkill /T /F` on the runner, then its exit is awaited. The kill counts as verified only when taskkill exits 0 within 10 s and the runner then exits within 10 s. The supervisor does not list the runner's workers itself. Their end rests on taskkill's own walk of the tree, and on the runner's kill-on-close job object: libuv puts every child it starts that is not detached in one, so the OS ends the worker when the runner ends. A taskkill that fails, can't be run or doesn't finish is **not verified**, even if the runner then exits.
- **Other POSIX systems** (no `/proc`): the runner's group is killed, but its workers can't be found, so the kill is never verified.

**What counts as not verified (Linux).** Only a read that fails with ENOENT or ESRCH, a zombie, or a different start time counts as an exit. Each of these makes the forced stop **not verified**:
- a `/proc` entry that can't be read (EACCES, EIO or any other error) or doesn't parse, including entries that may belong to another user's process;
- a process table that can't be listed;
- a signal that fails for any reason but ESRCH;
- a process that is not seen stopped within its round;
- a process that exits before it was seen stopped, since a process it started may have gone to another parent unseen;
- the runner exiting before its tree was read;
- a tree still changing after 8 reads;
- a process not seen exited in time.

**Fail closed.** A process that still runs, or a kill that is not verified, is logged as an error that says why (`stats().held` starts "not verified: …", with the pids). The supervisor holds the runner: it is not restarted. It closes its own ends of the runner's pipes, so a surviving process can't keep the API running, but that says nothing about whether the process is gone. It touches nothing of the runner's own.

After any forced stop, verified or not, the runner's work root lock and the attempt's work directory and owner record stay where they are. The next runner therefore refuses to start (exit 3) or to claim (exit 4) until an operator has made sure that no process of it runs and has removed them.

The worker's exit on IPC disconnect is a convenience, not a guarantee: a blocked worker never sees the disconnect. Only the kill above is relied on.

Under systemd (profile B) the service's cgroup gives a stronger bound: on stop, `KillMode=control-group` (the default) kills every process in the unit, detached worker groups included.

## The work root and leftovers

- **`runner.lock`** is created with O_EXCL, one runner per work root. Like the API's data-directory lock (D016), it is never taken over automatically. A runner killed outright leaves it; an operator who has checked deletes it.
- **Owner records.** Each attempt has `<generation>.owner.json` (this runner's pid and host, then its worker's pid) beside `<generation>/` **[4b]**. The record is written before the directory is made and before the worker starts. It is removed after the directory, so a directory without a record was not made by this code.
- **At start (F062),** a leftover is removed only when:
  - its owner record is a regular file holding a complete, valid record: exactly its five fields, of the right types; pids positive safe integers; a time; a job id;
  - the record names this host;
  - and its worker is known to be gone (signal 0 answered `ESRCH`), or no worker was ever started (no pid recorded and no directory: the directory is made before the worker starts).
- **Everything else is kept** and reported, and the runner refuses to claim (exit 4):
  - a record that is unreadable, not JSON, `null`, an array, incomplete, has extra fields or has a wrong type, such as a pid that is a string, an object, negative, zero or fractional;
  - another host;
  - a directory without a record;
  - a link or a file where a work directory or a record belongs;
  - a worker that still runs (signal 0 delivered, or refused with `EPERM`), even when its directory is gone;
  - a liveness check that fails in any other way.
- **Never touched:** entries whose names are not a runner's. A reused pid keeps a leftover (fail closed), never the other way round.
- **On POSIX** the work root must be the runner user's own and not group- or world-writable.

## Exit codes

| Code | Meaning | Supervised (profile A) |
|---|---|---|
| 0 | Stopped on request | not restarted (the API asked) |
| 1 | Unexpected error | restarted after the backoff |
| 2 | Usage or configuration | held: an operator must fix the configuration |
| 3 | Refused: the work root is in use or unsafe, the token is not accepted (revoked, wrong), or the API speaks another protocol or processor version | held |
| 4 | An operator must look: a worker that may still run has kept its work directory | held |

## Isolation

| | Profile A | Profile B |
|---|---|---|
| Environment of the runner (A36.1) | The allow-list only: `PATH`, `SystemRoot`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `LANG`, plus `LOREHUB_RUNNER_CONFIG`. Never `NODE_OPTIONS`, the API's configuration or secrets. | Its own service environment |
| Environment of each worker (A36.1) | The same allow-list again (stage 1's `worker-environment.ts`) | The same |
| Runner token (A36.2) | Written to stdin once. Never in argv (other users can read it), the environment or a log line, its forwarded output included. | Its own token file, 0600 |
| API's data and report directories | **Readable**: the same OS user. That is profile A's accepted risk (sandbox only). | **No access** (A36.6). With processing on, the API creates both 0700 and refuses to start on POSIX when either belongs to another user or grants group or other users any access **[4b]**. |

On Windows the directories' ACLs decide (Q13). The runner refuses a token file that is a link, other users can read, or another user owns. Neither the API nor the runner ever logs a token.

## Profile B on Linux (systemd)

1. Create a system user with no login, for example `lorehub-runner`, and a home such as `/var/lib/lorehub-runner` (0700, its own).
2. Put its configuration there with `api`, `tokenFile` and `workRoot`. Add the token from `runner add` as `runner.token`, 0600, owned by `lorehub-runner`.
3. Leave the API's `dataDir` and `reportsDir` as the API created them: 0700, owned by the API's user. The API refuses to start otherwise.
4. The checkout and Node must be readable and executable by `lorehub-runner`, not writable by it.

```ini
[Unit]
Description=LoreHub runner (profile B)
After=network-online.target

[Service]
User=lorehub-runner
Group=lorehub-runner
UMask=0077
WorkingDirectory=/var/lib/lorehub-runner
Environment=LOREHUB_RUNNER_CONFIG=/var/lib/lorehub-runner/runner.config.json
ExecStart=/usr/bin/node --experimental-strip-types --no-warnings /opt/lorehub/apps/runner/src/main.ts
KillSignal=SIGTERM
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=2 3 4
MemoryMax=1G
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

Notes on the unit:
- **`MemoryMax`** is the worker's memory bound on Linux (§11: cgroup v2, 1 GiB proposed). It covers the runner and its workers.
- **Stopping:** systemd sends SIGTERM, waits `TimeoutStopSec`, then kills every process left in the unit's cgroup (`KillMode=control-group`, the default), the worker's own process group included.
- **`RestartPreventExitStatus`** matches the supervisor's rule: exits 2, 3 and 4 need an operator.
- **Paths** are examples. The unit itself is documentation only; the test below starts the runner as another user directly.

**Tested** (A36.6): `apps/runner/test/profile-b.test.ts` runs as root on Linux (the WSL2 root run). The API runs as root; the runner runs as uid 65534 with its own home, configuration, 0600 token file and work root, over loopback. The test opens the parent directory, so only the directories' own modes protect them. Uid 65534 then gets:
- `EACCES` listing or writing into the data and report directories;
- `EACCES` reading `admin.token` and `jobs.db`.

The runner as that user still claims, produces and publishes, and stops with exit 0 on SIGTERM. Its output holds no token. A Windows service account is not tested.

## Tests

`apps/runner/test/` (the API side is the stage 4a harness; the worker is stage 1's fake worker unless noted):

| File | Covers |
|---|---|
| `e2e.test.ts` | The real runner against the real API: enqueue → claim → produce → publish → `succeeded` → lookup |
| `progress.test.ts` | Stage 5: heartbeats carry what the worker's progress file says (a scripted fake API); the real runner and API: the worker's counts in the status endpoint and the lookup while it runs, then the published report and no progress |
| `attempt.test.ts` | F058 and F059 against a scripted fake API: a heartbeat answered 410 or 409 during a failure's `Retry-After` wait ends the wait at once (no more failure calls; the next claim follows promptly); a failure call in flight is aborted at the lease's end; a late 200 doesn't revive the lease (a unit test with a manual clock, and the real runner with a clock moved while a heartbeat is in flight); the wall clock kills a hanging worker and reports `timeout` once; persistent result 503s stop at the deadline; an upload in flight is aborted at the deadline; persistent failure 503s end within the lease past the deadline; no heartbeat after the deadline in each |
| `receipt.test.ts` | A35.14 against a scripted fake API: I10 resends (same bytes, same digest), `result_in_progress`, `stale`, `digest_conflict`, 410, 422, 400/411/413; the conservative lease (no resend after it ends, 503/429 don't renew it); heartbeat answers; claim answers (204, 429, 401, 426, malformed) |
| `lifecycle.test.ts` | Cancel → 410 → worker tree killed; A34.16 across an API restart; R0 `interrupted` → 409 → claimed again; failure codes as the API classifies them; graceful stop; a worker that survives its kill (exit 4, refusal to claim, removal once it is gone) |
| `units.test.ts` | Work root (lock, owner records, leftovers; F062: 16 malformed or invalid records, a record without its directory whose worker runs, a liveness that can't be checked, a file or a directory where the other belongs, and the liveness values), configuration, token file, handshake, claim parser, the parent never loads the SDK |
| `isolation.test.ts` | A36.1: with `NODE_OPTIONS` (a preload) and a secret in the runner's environment, its worker inherits neither. A36.2: nothing the supervisor logs, the runner's forwarded output included, holds the token |
| `profile-b.test.ts` | A36.6 (root on Linux only) |
| `live.test.ts` | Live, read only (`LOREHUB_LORE_URL`): the real API (real LoreBrowser) supervises the real runner, which forks the **actual worker** against the Lore server; the head of main is enqueued, published and found by the lookup |

`apps/api/test/processing/supervisor.test.ts` covers profile A:
- the API starts, uses and stops the runner;
- A36.1 and A36.2 on the runner child's argv, environment and stdin;
- the allow-list equal to the worker's;
- restarts, and exits 2, 3 and 4 held;
- a runner that ignores the end of stdin is killed;
- F060, with real processes: an unresponsive real runner whose real worker leads its own process group and is blocked (so it ignores the IPC disconnect) is killed with that worker, and the kill is verified. The lock, owner record and work directory stay. On Linux the test first checks that the worker's process group is its own and its parent is the runner. Also on Linux, a worker that survives (its SIGKILLs dropped by a test seam) is held, not verified, with its pid. A runner that survives (on every platform) is held, and the API closes its ends of the runner's pipes. On Windows, a taskkill that reports failure is held even though the runner exits;
- F061: a child that can't be started (the spawn's error emitted, or thrown) settles once per start, is restarted with the backoff, and a stop is immediate; the output's line splitter never holds more than 2 KiB;
- the supervised record and token file;
- on Linux, the real child's `/proc` cmdline and environ.

`apps/api/test/processing/force-stop.test.ts` covers F060's verification against a simulated `/proc`, simulated signals and a simulated taskkill, on every platform. Each of these is not verified:
- an unreadable (EACCES, EIO) or unparseable entry;
- a table that can't be listed;
- a known worker whose stat becomes unreadable after the kill;
- a failed SIGSTOP or SIGKILL (EPERM);
- SIGKILLs accepted without effect (survivors reported);
- a process that never stops;
- a descendant seen first and outside the tree later (still killed and checked);
- the runner exiting before its tree was read;
- a tree that keeps changing;
- on Windows, taskkill failed, threw or timed out (even though the runner exited), and a runner that doesn't exit.

The same file also covers these cases, plus `/proc` stat parsing and `descendants`:
- a stop that takes effect late while the worker starts a process: the process is found, frozen and killed, and the stop is verified;
- a pid reused between the freeze and the kill: it is never signalled.

`listeners.test.ts` gains the A36.6 start-up check (0700 directories; 0750 refused).

## Mixed-load measurement with the actual runner

`scripts/measure/processing-load.ts --actual` repeats A35.4 with the actual runner in place of the scripted one:
- the same browsing loop and API sampling as stage 4a;
- `--runners` runner processes, started as the API's supervisor starts one (allow-listed environment, stdin handshake);
- each forks a worker that writes a valid report of about 16 MiB (the fake worker's `large` mode), so the API sees the same result sizes;
- a driver thread keeps one job per runner queued.

`--lore lore://host:port/repository` runs the actual worker against a real Lore server, with the real LoreBrowser for browsing. It regenerates the head of main back to back. The reports are that revision's own (small), so this is not the 16 MiB stress. The results are in the PR.

## Limitations

- **Loopback only.** No TLS or remote runner (stage 6).
- **Windows runners have no memory bound** (PD-11). Only the JS heap limit applies.
- **A stopped attempt is not reported.** Its job waits for the lease (60 s) or the API's next start.
- **A runner killed outright** (SIGKILL, TerminateProcess, power loss) leaves `runner.lock`. Its next start is refused (exit 3) until an operator deletes it. Its leftovers are then judged as above.
- **A held supervised runner** (exit 2, 3 or 4, or a forced stop that left a process or couldn't be verified) stays held until the API is restarted. It is visible in the admin status (`supervisedRunner`) and the API's log; nothing notifies an operator.
- **The forced stop finds workers by their parent pid** (Linux). A process that a worker started and that left the worker's tree before the forced stop began is not found: for example a double fork, reparented to init. A process that exits during the freeze before it was seen stopped makes the stop not verified, rather than unseen.
- **A small window remains between re-reading a process and signalling it.** A frozen process can't exit by itself, but if something else kills it in that window and init reaps it and its pid is reused within that window, the new process would be signalled. Node has no pidfd signalling to close this.
- **`/proc` mounted with `hidepid=1`** makes other users' entries unreadable, so every forced stop is not verified (held). `hidepid=2`, which hides them, is fine.
- **On Windows the supervisor relies on taskkill and the job object.** Workers are not listed independently; a taskkill exit 0 and the runner's exit are what is checked.
- **POSIX systems without `/proc`** can't verify the kill (held, fail closed).
- **Profile A is for development and the sandbox.** On target Linux, systemd's cgroup (profile B, `KillMode=control-group`) is the stronger bound.
- **Profile B is tested on WSL2 (Linux), not on target hardware or under systemd.** A Windows service account is not tested.
