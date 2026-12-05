# Report processing: workload measurements

Evidence for [report-processing-pipeline.md](report-processing-pipeline.md).
Measured on main `2771a3b` (2026-12-03/04). These are measurements of one
workstation and one sandbox, not benchmarks or guarantees.

Revision 2 (review findings F035, F037) adds section 8.3 (publication work on
the event loop, Synthetic) and section 9 (measurement scripts no longer delete
what a surviving process may own); "What was not measured" moves to 8.4 and
gains items. Sections 2–8.2 are unchanged from the first revision.

Revision 3 (second review): `pipeline.ts generate` also keeps the probe's
output directory on exit 4, deciding the keep before parsing anything;
`publish-load.ts` waits for each thread's exit. Both re-verified (sections
8.3 and 9).

Stage P (2026-12-05) adds section 10: synthetic r2 before and after
`openRevision`'s size lookups reuse one revision tree per side. Earlier
sections are unchanged.

## 1. Setup and how to reproduce

| Label | What it is |
|---|---|
| **Real** | The sandbox Lore server (Lore 0.14.0, a separate machine on the local network, no authentication) and its existing seeded test repository: 2 revisions; revision 2 changes 9 files, 4 of them compared (Blueprint and Blackboard assets). Read-only: nothing was pushed to it. |
| **Synthetic** | Epic's `loreserver` 0.14.0 started locally with no configuration (loopback, ephemeral store), with repositories made by `scripts/measure/seed-scale.ts`: random bytes named `.uasset` and generated text. No real or private assets. Client and server share one machine, so the network cost is close to zero. |
| **Model** | Synthetic test of a pattern outside LoreHub (the SQLite claim test). |
| **Synthetic (no Lore)** | LoreHub's own code on made-up input, with no Lore server (the publication test, section 8.3). |

The design cites these as **M§n**. A claim the design makes that no section
here measured is marked there as an assumption or unverified.

| Platform | Details |
|---|---|
| Windows | Windows 11, 16 logical CPUs, Node 22.12.0, `@lore-vcs/sdk` 0.14.0. |
| Linux | WSL2 Ubuntu 22.04 (kernel 5.15), portable Node 22.12.0, run as **uid 65534** (`setpriv`, `HOME` and `TMPDIR` owned by that user). Not the target runner host. |

Scripts (all under `scripts/measure/`; every one prints JSON and removes what
it creates under the OS temp directory):

| Script | Measures |
|---|---|
| `pipeline.ts browse` | Cold and warm browsing, one fresh process per run |
| `pipeline.ts generate` | The real `generateReport` with the real worker wrapped by `worker-probe.ts` |
| `pipeline.ts concurrent` | Browsing latency with and without generator processes running |
| `pipeline.ts storage` | Bytes per stored report, file entry and event |
| `worker-probe.ts` | Worker peak memory (incl. native), Lore call timings, clone and download bytes |
| `cleanup-race.ts` | When a job's clone can be deleted |
| `claim-sqlite.ts` | Lease claiming on SQLite through Node's built-in `node:sqlite` (Model) |
| `publish-load.ts` | Event-loop pause while one large result is parsed, validated and published, on the main thread or in a worker thread (Synthetic, no Lore) |
| `ownership.ts` | Not a measurement: the shared cleanup rule of section 9, with `ownership.test.ts` |
| `seed-scale.ts` | Seeds a synthetic repository; refuses anything but a loopback server and a name ending in `-scale` |

```sh
node --experimental-strip-types --no-warnings scripts/measure/pipeline.ts generate \
  --url lore://<host>:<port>/<repo> --repository-id <32 hex> --revision <64 hex> --runs 5
LOREHUB_MEASURE_INSTANCE=1 …   # also records the clone's size after every download (slower)
node --experimental-sqlite --experimental-strip-types --no-warnings scripts/measure/claim-sqlite.ts
node --experimental-strip-types --no-warnings scripts/measure/publish-load.ts --mib 15 --runs 5
node --experimental-strip-types --no-warnings --test scripts/measure/ownership.test.ts
```

Each script's header lists its options. `pipeline.ts concurrent` pipes the
generator's stderr instead of discarding it (section 8.2). A script that keeps
a directory because a process may still own it says so on stderr and in its
JSON (`kept`), and exits 4 (section 9).

## 2. Earlier evidence reused (not repeated)

| Source | Result |
|---|---|
| SDK probe (PR #5) | Repository list 118 ms, branch list 28 ms, small history 25 ms, tree steps 0–7 ms |
| PR #9 | One Windows API process: first repository list 9,596 ms, later 9–15 ms; first clone 10,723 ms, later 82 ms (T002) |
| PR #12 | Generation of the real revision: CLI 1.0–1.4 s (worker 0.8–1.0 s) on Windows, 0.98 s on Linux; stored file 6,908 bytes; `size()` 18–23 ms per side; kills mid-clone and mid-download clean up within about 150 ms (Windows) and 30 ms (Linux) |
| PR #13 | Report lookup 19–54 ms (mostly the Lore listing); reading a 13.5 MiB report: 254 ms, one 214 ms main-thread pause, +72 MiB |
| PR #14 | Page with a 3.91 MiB, 2,000-file report: pauses 80/245/178 ms; text diff of 10,000 lines: median 33 ms |

## 3. Browsing, cold and warm

Run 1 starts with an empty data directory (it clones); later runs are new
processes that find the clone on disk. "First" is the first call in the
process, "again" the same call repeated. Real repository, ms.

| | Windows run 1 | Windows runs 2–10 (median) | Linux run 1 | Linux runs 2–4 (median) |
|---|---|---|---|---|
| Repository list, first / again | 24.7 / 7.1 | 25.5 / 6.3 | 28.1 / 7.3 | 24.5 / 7.6 |
| Branches, first / again | 116.8 / 35.9 (includes the clone, 63 ms) | 45.6 / 42.8 | 105.7 / 28.7 | 37.1 / 32.4 |
| History (30), first | 24.1 | 19.1 | 18.4 | 12.0 |
| Revision detail, first | 64.8 | 61.7 | 65.3 | 34.5 |
| Root tree, first | 24.9 | 24.2 | 14.3 | 12.9 |
| Whole process, wall | 728 | 670 | 574 | 433 |

- **The ~10 s first call (T002) did not reproduce** in 17 fresh Windows
  processes (14 real, 3 synthetic) and 4 Linux processes. The slowest native call in any run was the
  clone (53–63 ms). T002's cause stays unproven; this narrows it to something
  other than "every fresh process" (the earlier cases were in long-running
  API and test processes).
- The data directory holds 7.4 KB for the real repository; 141 KB for the
  synthetic one (2,308 files) after browsing.
- Synthetic repository (2,308 files, about 85 MiB): the same operations took
  the same time (revision detail of 894 changes: 57–63 ms; root tree 22–25
  ms). Repository size did not show in browsing latency at this scale.

## 4. Report generation

`total` is the `generateReport` call; `worker` runs from the probe's first
statement to the worker's exit (it excludes about 300 ms of worker start-up
and module loading); `after` is from the worker's exit to the return
(bounded read, validation, publication, cleanup).

| Workload | Runs | Total ms | Worker ms | After ms | Peak RSS (worker) | Peak JS heap | Peak external | Downloaded |
|---|---|---|---|---|---|---|---|---|
| Real, Windows | 12 + 5 | 822–920 (median 840) | 508–537 | 28–33 | 109–119 MiB | 15–16 MiB | 8.8 MiB | 158 KiB (8 writes) |
| Real, Linux (uid 65534) | 8 | 550–605 | 302–349 | 21–24 | 221–234 MiB | 14.5 MiB | 8.8 MiB | 158 KiB |
| Synthetic r1: first revision, 2,308 files added | 1 | 686 | 275 | — | 100 MiB | — | — | 0 |
| Synthetic r2: 894 files; 204 `.uasset` compared (200 × 64 KiB, 4 × 8 MiB) | 3 + 1 | 15,700–19,078 | 15,318–18,643 | 59–79 | 192–215 MiB | 17 MiB | 72 MiB | 89 MiB (408 writes) |
| Synthetic r3: one text edit in the same repository | 12 + 3 | 175–278 worker on success | — | — | 92–95 MiB | 12.5 MiB | 8.4 MiB | 0 |
| Synthetic: one 60 MiB `.uasset` pair (limit 64 MiB) | 3 | 1,246–1,332 | 898–982 | 33–43 | 290–300 MiB | 12.7 MiB | 188.5 MiB | 120 MiB (2 writes) |

Baselines (peak RSS of a process that only loads the code, same flags):

| | Windows | Linux |
|---|---|---|
| Bare Node | 28 MiB | 57–58 MiB |
| `@lore-vcs/sdk` only | 46 MiB | — |
| SDK + differ + core with type stripping (the worker's start state) | 96 MiB | 131 MiB |

Findings:

1. **Where the time goes in a large job.** Of synthetic r2's 15.3 s worker
   time, 8.9 s is the per-file size pre-check (408 × storage open, tree load,
   path resolve, node info, two closes; about 22 ms per side) and 5.6 s is
   408 content writes (89 MiB; about 13.7 ms per write, dominated by per-call
   cost: one 60 MiB file wrote at about 190 MB/s). Listing the 894 changes
   took 117 ms. The worker used 5 s user and 15 s system CPU.
2. **The clone is not the cost.** A bare clone with its own store was 2.5 KB
   (42 files) and 46–87 ms for both the 2-revision repository and the 85 MiB
   one. After 408 downloads the clone was at most 267 KB: Lore does not keep
   fetched content in it. Per-job disk is therefore the clone (KB), one
   content file pair at a time (at most 2 × `maxFileBytes`) and the report.
   Reusing clones between jobs would save about 50–90 ms per job; reusing one
   revision tree per side would save most of finding 1.
3. **Memory is not bounded by the heap limit.** The JS heap stayed under
   17 MiB in every run; the 1 GiB `--max-old-space-size` never mattered. Peak
   RSS rose with the size of the file being compared (Buffers and native
   memory): about 300 MiB on Windows for one pair near the 64 MiB limit.
   Linux RSS starts about 35 MiB higher and was twice Windows for the same
   small job (WSL2; not the target host). A hard bound needs an OS limit
   (cgroup/container or Job Object), as R1 already says.
4. **Fixed cost per job** is about 0.3 s of worker start-up plus the clone and
   identity checks (about 0.1 s): a trivial revision is about 0.5 s end to end.
5. **Not unnecessary downloads.** Only modified files a handler accepts are
   downloaded, both sides, after the size pre-check: 408 writes for 204
   compared files; the 500 modified text files, 100 added, 50 removed and 20
   moved files were not downloaded. Random bytes that the differ then refuses
   are still downloaded (the differ needs the bytes to refuse them).

## 5. Storage

| Report | File entries | Stored bytes | Per entry |
|---|---|---|---|
| Real, 9 files (2 diffed, 3 events) | 9 | 6,912 | skipped 350, unsupported 731, error 707, diffed 1,133 B |
| Synthetic r2 | 894 | 449,541 | skipped 325, unsupported 481, error 711 B |
| Synthetic r1 (first revision) | 2,308 | 487,202 | skipped 209 B |

The envelope outside the file entries is 1–4 KB. Real diffed entries grow
with their events: the stored cap is 16 MiB per report (PR #12), and PR #13's
13.5 MiB test report shows that large Blueprint reports exist.

Rough growth, **not measured on a real team**: at 0.3–1 KB per changed file,
a team pushing 50 revisions a day with 20 changed files each adds about
0.3–1 MB a day (0.1–0.4 GB a year). Each processor-version bump writes a new
key; old versions stay until a retention rule removes them. Job metadata
(a few hundred bytes per job) is negligible beside the reports.

## 6. Browsing while reports are generated

The browsing process (LoreBrowser, warm clone) loops a page view: repository
list, revision detail, root tree, history. First 15 s with no generation, then
15 s while two generator CLI processes run back to back (real revision, each
its own store). Lore server on the other machine.

| | Windows idle | Windows loaded | Linux idle | Linux loaded |
|---|---|---|---|---|
| Page views | 141 | 110 | 291 | 242 |
| Page p50 / p95 / max, ms | 105.9 / 113.6 / 120.8 | 136.3 / 150.3 / 156.9 | 51.2 / 53.6 / 121.1 | 60.9 / 71.5 / 94.6 |
| Revision detail p50, ms | 56.0 | 75.1 | 22.5 | 27.4 |
| Event-loop delay p99, ms (10 ms resolution) | 23.0 | 20.7 | 11.0 | 11.6 |
| Generations completed / failed | — | 24 / 0 (1.28 s each) | — | 36 / 0 (0.83 s each) |

Generation in separate processes slowed browsing by 19–29% at the median and
did not block the browsing process's event loop. This is a light job against a
remote server; heavy jobs (section 4) use much more CPU, and a Lore server on
the same machine would also share it. Run with lower OS priority or on
another machine when that matters.

## 7. Clone cleanup

`cleanup-race.ts`: bare clone, repository info, revision info, revision diff
(what a job does before reading content), then delete the clone.

| Mode | Windows, synthetic r3 | Windows, real | Linux, real |
|---|---|---|---|
| Delete in the same process at once (10 retries, 100 ms apart) | **6 / 6 failed** (`ENOTEMPTY` after 5.7 s) | **1 / 6 failed** | 6 / 6 ok (4–8 ms) |
| Watch files for 3 s, then delete | one change 18–36 ms after the last call; delete ok 6 / 6 | same, 6 / 6 | — |
| A child process makes the calls and exits; the parent deletes once | 6 / 6 ok (26–30 ms) | 6 / 6 ok (24–26 ms) | 6 / 6 ok |

Lore writes to the clone's index (`.lore/immutable/index/…`, a transient
`level.pending` file) shortly after those calls return. On Windows a delete
that races that write fails and keeps failing while the process lives.
Deleting after the process has exited worked every time.

**Effect on the generator today (a defect on main).** The worker removes its
clone itself (`openRevision`'s `close()` in `buildJobReport`'s `finally`). On
Windows that throws after the report is complete, and the worker exits 1 with
`internal_error`: **9 of 12** generations of the one-line revision failed
this way (and 2 of 3 earlier), 0 of 12 for the real revision, whose downloads
leave time for the write to finish. The parent then removes the work directory
after the worker's exit, which always succeeded, so nothing was left on disk.
This is very likely the cause of the earlier Windows `EBUSY` flake in the live
tests (PR #13, `revision.ts` default close). Not fixed in this PR; see the
design's stage 1.

## 8. Other observations

### 8.1 SQLite claiming (Model)

`claim-sqlite.ts`: 2,000 queued jobs, 4 processes claiming with one
`UPDATE … WHERE id = (SELECT … LIMIT 1) RETURNING id` each (WAL,
`busy_timeout` 5 s), completing with a token-fenced `UPDATE`.

| | Windows | Linux (uid 65534) |
|---|---|---|
| Claimed / unique / duplicates / not completed | 2,000 / 2,000 / 0 / 0 | 2,000 / 2,000 / 0 / 0 |
| Claims per second (including process start) | 2,607 | 2,633 |
| Claim latency p50 / p99 / max, ms | 0.17 / 0.71 / 635 | 0.17 / 8.6 / 180 |
| `SQLITE_BUSY` errors | 0 | 0 |
| Expired lease reclaimed by another worker; stale completion changed rows | yes; 0 (current: 1) | yes; 0 (current: 1) |

A year of the workload in section 5 is a few tens of thousands of claims.
The occasional 0.2–0.6 s maximum is a writer waiting for the lock, inside the
5 s busy timeout. `node:sqlite` needs `--experimental-sqlite` on Node 22.12.

### 8.2 Lore SDK and a null stderr on Windows

On Windows, a process that has loaded `@lore-vcs/sdk` and whose **stderr is
the null device exits with code 127**, whatever it returned (even after only
importing the SDK). stdout on the null device prints `Failed to sync
'<stdout>'` and keeps the exit code. The generator's worker inherits the
parent's stderr, so `lorehub-lore report --store … 2>NUL` (or a service
manager that discards stderr) fails **every** generation with exit 1, and
the report is never published. Not seen on Linux. A runner must give the
worker a real stderr (a pipe it drains, or a file).

### 8.3 Publication work on the API's event loop (Synthetic, no Lore)

Review finding F035: the API would parse, validate and publish uploaded
runner results in the process that also serves the browser.
`publish-load.ts` builds one made-up stored report (500 diffed files of
invented change events; no asset, no Lore) and, per run, does what the
proposed API would do with an uploaded result: read the spool file,
`JSON.parse`, `validateStoredReport`, check the generation, `KeyLock.acquire`,
`publishReport` of the uploaded bytes (temporary file, fsync, rename over the
previous report), release. Either all of it on the main thread (`inline`) or
all of it in a `worker_threads` Worker started for that publication
(`thread`). A 1 ms timer on the main thread records the longest pause a
request on that event loop would see. 5 runs per mode and size; Windows as in
section 1, Linux as uid 65534 (WSL2).

| Envelope | Mode | Windows total ms (median) | Windows longest main-thread pause | Linux total ms (median) | Linux longest main-thread pause |
|---|---|---|---|---|---|
| 15 MiB | inline | 193 | 176–231 ms (median 192) | 165 | 150–240 ms (median 165) |
| 15 MiB | thread | 306 | 15–16 ms (the timer resolution) | 348 | 1–3 ms |
| 4 MiB | inline | 53 | 43–66 ms | 45 | 43–60 ms |
| 4 MiB | thread | 146 | 15–16 ms (the timer resolution) | 147 | 0–3 ms |

Phases at 15 MiB (both platforms): parse 106–211 ms, validation 5–10 ms,
publication 30–99 ms (write, fsync, rename). Main-process RSS rose 15–37 MiB
inline and 61–106 MiB with a worker thread (its heap is in the same process).

Findings:

1. **On the main thread one 15 MiB result blocks every other request for
   150–240 ms**, as PR #13 measured for reading a 13.5 MiB report (214 ms).
   Almost all of it is `JSON.parse` and the write; validation is cheap.
2. **In a worker thread the main thread stays free**: 1–3 ms on Linux; on
   Windows below the ~15.6 ms timer resolution, so not resolved further.
3. A worker thread started per publication adds about 100–180 ms (start-up
   and module loading) and its heap to the API process. A long-lived
   publisher thread would avoid the start-up; not measured.

Revision 3 changed the thread mode to settle only on the thread's `exit`
(rejecting an exit without a result) and reran 3 runs at 15 MiB: Windows
inline median 183 ms pause (max 203), thread 15–16 ms (timer resolution);
Linux inline median 171 ms (max 232), thread 1–3 ms. Same picture.

Not measured here: concurrent browsing during publication, the upload itself
(streaming to the spool file and hashing), the forbidden-string scan, a
long-lived publisher thread, and real report shapes (the events are invented;
real handler output may validate more slowly). The design makes a mixed-load
test a stage 4 acceptance criterion (design section 10.4).

### 8.4 What was not measured

- A real large repository or real large Unreal assets: the sandbox repository
  is small, and seeding the shared sandbox needs owner approval. Synthetic
  random `.uasset` files exercise sizing and download, not parsing.
- Linux at scale (the WSL2 environment can't reach the loopback-only local
  server), Linux under a cgroup memory limit, and the target runner host.
- Authenticated Lore (T003) and TLS verification.
- Browsing during a heavy (synthetic r2) generation, or with Lore on the same
  machine.
- PostgreSQL: not installed or measured; compared on requirements only.
- Browsing while results are uploaded and published (mixed load), and any
  part of the proposed job lifecycle, runner protocol, recovery or admission
  rules: none of it exists yet. Section 8.3 measures publication alone.
- Crash recovery, partially written lock files and power loss: not tested.
  The design's rules for them (section 10.3) are unverified.
- Criterion 28 (real repository recreation) remains unauthorized and unrun.

## 9. Measurement scripts and process ownership (review finding F037)

The first revision's `pipeline.ts generate` removed its report store in a
`finally`, even after the generator had returned exit 4: the code that means
"a worker may have survived; its lock and work directory are kept" (PR #12,
fail closed). `pipeline.ts concurrent` removed the generators' stores on its
error path while generator processes could still be running.

Corrections (all in `scripts/measure/`; production code unchanged):

- `ownership.ts` holds one rule for every script: a directory is removed only
  when no process can still own something in it. A report store is **kept**
  when its run ended with exit 4 or an exception, or while its `.locks` or
  `.work` folder holds anything. Kept paths are printed on stderr and listed
  in the result's `kept`, and the script exits 4. `ownership.test.ts`: 5
  tests (clean store removed; leftover lock kept; leftover work directory
  kept; a caller's keep honoured; a plain directory removed).
- `pipeline.ts generate`: an exit 4 or an exception keeps the store and stops
  further runs; a failing `browse-once` keeps its data directory. New
  `--timeout-s` (the generator's wall clock) for testing. Revision 3: the
  probe's output directory, which the worker (`worker-probe.ts`) writes, is
  kept with the store, and the keep is decided as soon as `generateReport`
  returns, before its output is read or parsed. Revision 2 removed that
  directory even after an exit 4.
- `pipeline.ts concurrent`: on any error, it first stops starting
  generations, then **waits for every generator process to exit**, then
  closes the browser, then applies the rule above. A generator that exits 4
  or cannot be started keeps its store. `LOREHUB_MEASURE_FAULT=loaded`
  injects an error one second into the loaded phase (for testing this path).
- `claim-sqlite.ts` waits for every claiming process (`Promise.allSettled`)
  before it reports a failure or removes the database. `cleanup-race.ts`
  removes its directories through the same rule.

Verification (real sandbox revision, read-only; the "survive" cases preload
`apps/cli/test/fixtures/survive-kill.mjs`, the PR #12 test fixture whose
worker ignores the kill for 120 s):

| Case | Windows | Linux (uid 65534) |
|---|---|---|
| `ownership.test.ts` | 5/5 pass | 5/5 pass |
| `generate --runs 3 --timeout-s 2`, worker survives the kill | exit 4 after 32 s; 1 run only; store kept with its lock and work directory | exit 4; store kept; the worker was still running when the script exited and 67 s later |
| `concurrent`, injected fault, normal workers | exit 1 after 4 s; waited for the generators; nothing left | exit 1; waited; nothing left |
| `concurrent`, injected fault, workers survive (`--timeout-s 2`) | waited 33 s for both generators (each exit 4); both stores kept with lock and work directory; exit 1 | not run |
| Happy paths: `generate`, `concurrent`, `browse`, `claim-sqlite`, `cleanup-race` | all exit 0, `kept` empty | all exit 0, `kept` empty |
| Left in the temp directory afterwards | only the kept stores (removed by hand after the workers had gone) | only the kept store |
| Revision 3: `generate --runs 3 --timeout-s 2`, worker survives | exit 4, 1 run; store (lock and work directory) **and probe directory** kept; no node process left (Windows ends the worker with its parent); removed by hand | exit 4; store and probe directory kept; the worker (found by `ps`) still alive at the script's exit; both removed only after it exited |
| Revision 3: happy paths | `generate` exit 0, `kept` empty; `publish-load` exit 0; nothing left | `generate` and `publish-load` exit 0; nothing left |

Notes:

- With an injected fault the script exits **1**, not 4, because the injected
  error is rethrown after cleanup; kept stores are still listed on stderr and
  set the exit code only when nothing else failed. Check stderr for
  `[measure] kept`.
- The revision 2 verification harness for the Linux run (a shell script
  outside the repository) failed to read the surviving worker's pid, which the generator
  logs into the JSON, not stderr. It therefore deleted the kept store while
  that worker was still alive (blocked in a wait, writing nothing), and the
  worker exited on its own afterwards. That was the harness's mistake, not the
  script's; the script kept the store as designed. The revision 3 harness
  found the worker with `ps` (today's generator writes no owner record in
  its work directory; that record is part of the proposed runner, design
  section 11) and waited for it to exit before removing anything.

## 10. Stage P: one revision tree per side (Synthetic)

`openRevision`'s `size()` used to open a storage handle and load a revision
tree for every file side, then close both (finding 1 of section 4). Since
stage P it keeps one storage handle and tree per revision (`revisionTrees`
in `packages/lore-client/src/tree.ts`), opened by the first lookup and
released by `close()`.

**Conditions.** Synthetic r2 (894 files; 204 `.uasset` compared, 408 size
lookups), `pipeline.ts generate --runs 5` with the real worker wrapped by
`worker-probe.ts`, default limits. Same machine, same local `loreserver`,
same day. "Before" is main `7b6ad78` (identical tree to `83a088b`, where it
was measured); "after" is the stage P commit. Linux ran in WSL2 as uid 65534
against the same server on the Windows host. **Size pre-check** is the sum
of the worker's storage open/close, tree load/close, resolve-path and
node-info call durations (`lore` in the probe's output). On this day the
Windows baseline was slower than in section 4 (size pre-check 14.4 s against
8.9 s; worker 24.3 s against 15.3–18.6 s); the comparison below uses only
runs made on the same day.

| Median of 5 (range) | Windows before | Windows after | Linux before | Linux after |
|---|---|---|---|---|
| Total (`generateReport`) | 24.9 s (24.6–25.3) | 6.6 s (6.4–6.6) | 10.4 s (10.1–10.5) | 4.5 s (4.5–4.6) |
| Worker | 24.3 s (24.0–24.7) | 6.0 s (5.8–6.1) | 10.0 s (9.7–10.0) | 4.1 s (4.0–4.1)¹ |
| **Size pre-check** | **14.4 s** (14.2–14.6) | **1.30 s** (1.26–1.34) | **5.8 s** (5.7–5.9) | **0.92 s** (0.88–0.96) |
| Storage opens / tree loads | 408 / 408 | 2 / 2 | 408 / 408 | 2 / 2 |
| Content writes (408) | 8.7 s | 3.3 s | 3.4 s | 2.4 s |
| Worker CPU user / system | 8.5 / 19.1 s | 3.3 / 3.0 s | 6.1 / 7.7 s | 3.0 / 2.3 s |
| Peak RSS (worker, incl. native) | 200 MiB (194–206) | 166 MiB (165–173) | 415 MiB (400–424) | 348 MiB (334–357) |
| Peak JS heap / external | 19.5 / 56–72 MiB | 16–17 / 48–80 MiB | 19.4 / 56–64 MiB | 16.8 / 56 MiB |
| Downloaded | 89 MiB | 89 MiB | 89 MiB | 89 MiB |

¹ Runs 1–4. Run 5's probe reported 2.3 s with an unchanged 4.5 s total; the
probe times the worker with `Date`, but its Lore calls alone (timed with
`performance.now`) add up to 3.7 s, so the wall clock stepped. Not used.

Per-operation medians after (Windows / Linux): 408 resolves 639 / 465 ms,
408 node infos 621 / 429 ms, the two storage opens 21 / 11 ms, tree loads
10 / 6 ms, tree and storage closes 3 + 3 / 2 + 2 ms. Content writes also
became faster on both platforms; the stage did not change them, and the
cause (possibly the removed handle churn) was not investigated.

**Why Windows stays above 1 s.** What remains is 816 native calls (resolve
and node info per side, per file), which `size()`'s per-file contract needs.
A scratch benchmark on the r2 trees, held open (3 runs, not committed):

| Windows | ms |
|---|---|
| resolve + node info for the 204 paths, both sides (warm trees) | 993–1,032 |
| 408 × node info of one node | 499–527 (1.2–1.3 ms per call) |
| 408 × resolve of one path | 495–519 |
| 408 × node info issued concurrently | 139–149 |
| resolve + list children of the 5 parent directories, both sides | 65–69 |

Each native call costs about 1.2 ms on Windows even for the same node, so
816 sequential calls cost about 1 s before any other work. Reaching under
1 s on Windows needs fewer or concurrent calls: listing each parent directory
once per side, or core asking for sizes concurrently. Both change more than
stage P's scope and are not implemented (see the stage P pull request).

**Same reports.** Stored reports generated before and after are identical
except `generation`, `generatedAt` and `durationMs` (key, processor, limits
and the whole report compared): synthetic r1, r2, r3, r2 with
`--max-file-mib 1` (4 × `size_limit`), and the sandbox repository's
revisions 1 and 2 (2 diffed).
