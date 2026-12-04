# Report processing: workload measurements

Evidence for [report-processing-pipeline.md](report-processing-pipeline.md).
Measured on main `2771a3b` (2026-12-03/04). These are measurements of one
workstation and one sandbox, not benchmarks or guarantees.

## 1. Setup and how to reproduce

| Label | What it is |
|---|---|
| **Real** | The sandbox Lore server (Lore 0.14.0, a separate machine on the local network, no authentication) and its existing seeded test repository: 2 revisions; revision 2 changes 9 files, 4 of them compared (Blueprint and Blackboard assets). Read-only: nothing was pushed to it. |
| **Synthetic** | Epic's `loreserver` 0.14.0 started locally with no configuration (loopback, ephemeral store), with repositories made by `scripts/measure/seed-scale.ts`: random bytes named `.uasset` and generated text. No real or private assets. Client and server share one machine, so the network cost is close to zero. |
| **Model** | Synthetic test of a pattern outside LoreHub (the SQLite claim test). |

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
| `seed-scale.ts` | Seeds a synthetic repository; refuses anything but a loopback server and a name ending in `-scale` |

```sh
node --experimental-strip-types --no-warnings scripts/measure/pipeline.ts generate \
  --url lore://<host>:<port>/<repo> --repository-id <32 hex> --revision <64 hex> --runs 5
LOREHUB_MEASURE_INSTANCE=1 …   # also records the clone's size after every download (slower)
node --experimental-sqlite --experimental-strip-types --no-warnings scripts/measure/claim-sqlite.ts
```

Each script's header lists its options. `pipeline.ts concurrent` pipes the
generator's stderr instead of discarding it (section 8.2).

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

### 8.3 What was not measured

- A real large repository or real large Unreal assets: the sandbox repository
  is small, and seeding the shared sandbox needs owner approval. Synthetic
  random `.uasset` files exercise sizing and download, not parsing.
- Linux at scale (the WSL2 environment can't reach the loopback-only local
  server), Linux under a cgroup memory limit, and the target runner host.
- Authenticated Lore (T003) and TLS verification.
- Browsing during a heavy (synthetic r2) generation, or with Lore on the same
  machine.
- PostgreSQL: not installed or measured; compared on requirements only.
- Criterion 28 (real repository recreation) remains unauthorized and unrun.
