# Lore 0.15.0: migration and capability investigation

Stage 3.5. LoreHub moves from `@lore-vcs/sdk` 0.14.0 to 0.15.0. This document
covers what changed upstream, what LoreHub had to change, how both were
checked, and which new upstream capabilities were investigated. One was
adopted after review (F051, section 2.6): branch resolution is a single-branch
lookup through the revision graph API. Lore 0.15.0 is the development baseline;
0.14 servers stay supported where that is practical. Other investigation
results are findings, not approved architecture.

Labels used below:
**implemented** (in this branch's code), **verified** (observed in a run
listed here), **documented** (read in upstream sources, not exercised), and
**proposed** (needs an owner decision).

## 1. Versions

| Component | Before | After | Source |
|---|---|---|---|
| `@lore-vcs/sdk` (exact pin) | 0.14.0 | 0.15.0 | npm registry, official `@lore-vcs` scope |
| `@lore-vcs/sdk-<platform>` (prebuilt `lorelib`) | 0.14.0 | 0.15.0 | installed by the SDK's optional dependencies |
| Lore release | v0.14.0 | v0.15.0 | `EpicGames/lore` release notes and `changes/` entries |
| `lore-js` | 0.14.0 | 0.15.0 | one commit between the tags (scope id generator support) |

The lockfile changes only the six `@lore-vcs/*` entries and the
`packages/lore-client` dependency spec. `npm ci --ignore-scripts` installs
0.15.0. No unofficial or nightly package is used.

## 2. Upstream changes and their effect on LoreHub

### 2.1 Confirmed breaking change: branch list defaults to local

`lore_branch_list` lists only the instance's own (location 0) branches unless
the global `remote` flag is set; with it, only the server's (location 1). Lore
0.14 listed both by default, and with `remote` only the server's.

LoreHub keeps only location 1 entries (`browse.ts`), because a bare clone's own
pointers are never synced (docs/lore-sdk-browsing.md, Freshness). On 0.15
without a fix, the list was empty after filtering, and every branch-dependent
operation (branch list, branch resolve, the Files page entry point) failed with
`branch_not_found`. **Verified** in the live suite before the fix.

**Implemented:** `LoreSession.branches()` (`packages/lore-client/src/sdk.ts`)
calls `branchList` with `remote: true`. **Verified** to return exactly the
server's entries with both SDK versions on 0.14 and 0.15 servers, so the change
is backward compatible. A new live test asserts that a bare clone's branch list
is location 1 only and names the branch's real latest revision; it fails with
the fix reverted and passes with it.

### 2.2 Server-side change: branch lists can be about 1 s old

A 0.15 server answers `BranchList` from store reads shared between concurrent
calls (`[feature] branch_list_share_window_millis`, default 1000 ms; 0 shares
only reads in progress). Measured on two local 0.15 servers with the default
window (a probe pushes from a working copy, then reads every 50 ms from an
existing bare clone): the first branch-list read after a push named the old
head in 11 of 12 rounds, with either SDK, and the new head appeared after
523–906 ms. `revisionGraphBranchList` behaved the same. On a 0.14 server, and
on a 0.15 server with the window set to 0, the first read named the new head.
Single-branch lookups named the new head on the first read in every round:
`branchInfo` with `remote` (field `latestRemote`, either SDK, 6 of 6) and
`revisionGraphBranchResolve` (0.15 SDK, 6 of 6).

On a 0.15 server with the default window, the branch list can name a head up
to about a second old, and a branch created a moment ago can be missing from
it. Revision reads by hash are unaffected, so a listed head is always a real,
readable revision. As first submitted, `resolveBranch` read the list too, and
the strict live freshness test failed against a default-configured 0.15
server (review finding F051). The owner chose to follow Lore's default rather
than require the window to be set to 0 (decision D1, option B): section 2.6.

### 2.3 No effect on LoreHub

| Upstream change | Why it does not affect LoreHub | Evidence |
|---|---|---|
| `LORE_EVENT_ERROR` removed; failures only in `Complete.status`/`Complete.error` | `sdk.ts` already reads the return code and the `COMPLETE` status. The JS executor stopped relying on the Error event before 0.14. | 34-step call probe identical across SDKs except 2.1 |
| Error codes named; revision-tree per-item events report specific codes | LoreHub reads the per-call code. Codes it acts on are unchanged: missing path 3, unknown node 3, list children of a file 3, `fileWrite` missing path 82, unknown address 80, unknown hash 79, zero hash or unknown `branch@LATEST` 88, clone of unknown repository 79, unreachable server 28, storage handle closed twice 3. | call probe, both SDKs, 0.14 and 0.15 servers |
| `lore_storage_close` / `lore_revision_tree_close` wait for the store flush | LoreHub's handles are on bare clones that write only index entries. Close times stayed in the same range (single-digit ms). A close error is already treated as a release failure (mirror marked suspect), which is the safe reading of "flush failed on a released handle". | call probe |
| Clone args grow (`maxCapacity`, `maxSize`) | Zero/absent means the default. | clone in every live test |
| Lore service refuses a client of another build (code 32) | LoreHub does not relay through the Lore service. | no service runs on the test machine |
| `no_block`, `no_background_flush`, `fast_flush`, `skip_flush` | New, opt-in. Not used. | — |
| Auth refusals now report `NotAuthenticated` (16) / `NotAuthorized` (17) instead of `Internal` (-1) | `toBrowseError` maps both old and new codes to `lore_error`. Not exercised: no authenticated server (T003). | documented |
| Revision graph API, revision tree merge commits, storage put options | Additive. | — |

### 2.4 Existing clones and rollback (verified)

A browser data directory whose mirror was created by SDK 0.14.0 was reused by
SDK 0.15.0 without being recreated (same completion record), and every
browsing read worked. Running SDK 0.14.0 on the same directory afterwards
(rollback) also worked. The completion record still says `sdk: 0.14.0`; it is
informational and not compared. A 0.15 server also opened a store copied from
a 0.14 server and served it correctly.

### 2.5 Report compatibility

Reports record the SDK as metadata (`source.client`, `processor.client`,
`@lore-vcs/sdk <version>`); it is not part of the report key. Reports stored by
a 0.14 generator stay valid and are served unchanged; new ones say 0.15.0.

**Verified:** `lorehub-lore report --url … --revision <hash>` was run with
main (SDK 0.14.0) and this branch (SDK 0.15.0) on the same immutable
revisions: the seeded test repository (both revisions) on a 0.14 and a 0.15
server, the persistent 0.14 server's test repository, a synthetic repository
(894 changed files, 204 compared; and a one-file revision) on both servers,
and a staged move on a 0.15 server. In all 10 pairs the reports were
identical except `source.client`. For the same revision, reports from the
0.14 and the 0.15 server were identical except the server URL. File
classification (added, removed, modified, moved), statuses, warnings,
`contentChanged`, baselines and diff results did not change.

### 2.6 Branch enumeration and resolution (F051, implemented)

LoreHub now separates the two:

- **Enumeration** (`LoreBrowser.branches()`, `GET …/branches`, the Files
  page's branch selector): `branchList` with `remote`, as in 2.1. Its heads are
  documented as not authoritative and are not used for navigation.
- **Resolution** (`LoreBrowser.resolveBranch()`, `GET …/resolve`, every entry
  into a branch view and its "Check for newer revisions"): one
  `revisionGraphBranchResolve` call with the global `remote` flag, through a
  storage handle opened on the existing mirror clone with the server as
  remote, closed in `finally`. Nothing else in the mirror design changes.
  Each view resolves only the branch it shows; nothing resolves every listed
  branch.

**Choice of API.** Both single-branch lookups were probed on the
default-window 0.15 server against an existing bare clone, after pushing a new
`main` head and creating a branch the clone had never seen (SDK 0.15):

| | `branchInfo` with `remote` | `revisionGraphBranchResolve` with `remote` |
|---|---|---|
| Head after a push, first read | current (`latestRemote`; `latest` is the zero hash on a bare clone) | current (`latest` of the location-1 record) |
| Branch created after the clone | found | found |
| Missing or archived branch | 79, generic "Not found" (also used for unknown revisions) | 87, `branch not found: <name>` |
| Name case | compared regardless of case | compared regardless of case; the record has the branch's own spelling |
| Unknown repository id | not applicable (instance-bound) | 87 |
| Writes into the clone | **yes**: 6 files under `.lore` for a branch the clone didn't know | none (snapshot of `.lore` unchanged) |
| Time | 5–18 ms | 1–2 ms, plus storage open 4 ms and close 1 ms |
| 0.14 servers | works | works (existing RPCs; live suite against the persistent 0.14 server, below) |

`revisionGraphBranchResolve` was chosen: it is read-only, so the browser keeps
its rule that a mirror is never written after creation; its not-found code is
specific; and it answers the canonical name. It needs a storage handle and the
repository id, both of which the browser already has (tree reads use the same
handle setup).

**Semantics LoreHub relies on, and how they are handled:**

- *Unknown repository id → 87, the same code as a missing branch.* If a
  repository is deleted and recreated under the same name while the name map
  still has the old id, the lookup answers 87. `resolveBranch` then looks the
  name up again (as for other identity failures, `withRepository`); if it now
  maps to another id, the lookup is retried once against that repository,
  otherwise the answer is `branch_not_found`.
- *Archived branch → 87.* Kept as `branch_not_found` (archived branches were
  already excluded from the list); a defensive check also refuses an archived
  record.
- *A branch with no revisions* (an empty repository's `main`) resolves with
  code 0 and the zero hash. It is now reported as a new error code,
  `branch_empty` (HTTP 404), which the Files page shows as an empty state with
  "Check again". Previously such a head reached the tree read and failed as
  `revision_not_found`.
- *Case-insensitive names.* `?branch=MAIN` opens `main`; the response and every
  link use `main`. The web client checks that the answered name equals the
  requested one regardless of case.

**Web client.** `FilesAtBranch` reads the head from `/resolve`, keyed per visit
as before (F011). The branch list is fetched beside it for the selector only:
a branch the list doesn't show yet still opens and is offered in the
selector; a changed repository identity seen by either request replaces the
view (F012). "Check for newer revisions" resolves again (and refreshes the
selector's list). A missing branch shows "Open the default branch" and "Check
again".

**Verified** (Windows, Node 22.23.5, SDK 0.15; section 6): the strict live
freshness test, unchanged in what it asserts (resolve immediately after a
push, no sleep or retry), passes against a default-configured 0.15 server in
8 of 8 runs, and fails in 4 of 4 runs with the list-based `resolveBranch`
from the first submission put back. It also passes against 0.14. New offline
tests cover a stale list against a fresh lookup, a branch absent from the
list, case, missing, archived and empty branches, handle release on success
and failure, identity replacement, the API status, and the web flows.

## 3. Instance-free revision graph API (investigation; one verb adopted in 2.6)

Lore 0.15 adds `lore_revision_graph_*`: branch and revision verbs that take a
storage handle and a repository id, with no repository instance. Combined with
an in-memory storage handle (`storageOpen` with `inMemory: true` and a remote
URL) the whole read path below ran with no clone on disk. **Verified** with SDK
0.15 against a 0.15 server, a disposable 0.14 server and the persistent 0.14
server (read only; the probe calls no write verb).

| Need | Instance-free? | How (verified) |
|---|---|---|
| Repository list, id by name | yes (already) | `repositoryList` |
| Branch list (server) | yes | `revisionGraphBranchList` with `remote`: id, name, latest, creator, created, protect, archived |
| Branch name → latest | yes, current on first read | `revisionGraphBranchResolve`; unknown name → 87 (`BRANCH_NOT_FOUND`, as today) |
| Revision by hash / branch + number / latest | yes | `revisionGraphRevisionResolve` → hash and revision number; unknown hash → 88 |
| Branch metadata | yes | `revisionGraphBranchMetadataGet` |
| Revision message, timestamp, branch | yes | revision tree loaded on the in-memory handle, `revisionTreeMetadataGet` with `includeRevision` |
| Tree listing, path resolve, node info | yes | `revisionTreeLoad` on the in-memory handle; missing path → 3, as today |
| Content by address | yes | `storageGetFile` by address and partition; unknown address → 80 |
| Parents, history pages, first-parent walk | **no** | `revisionHistory`/`revisionInfo` need `repositoryPath` (89 without one). The graph API has no parent or history verb; history walks are listed as a later candidate upstream. |
| Changed files between revisions (diff, moves) | **no** | `revisionDiff`/`revisionInfo` delta need an instance. Comparing two trees by hand would re-implement Lore's move and change classification. |
| Repository description / default branch | **no** | `repositoryInfo` needs an instance; repository metadata verbs are an upstream candidate. |
| Cleanup | yes | `storageClose` releases the handle; later calls on it fail with 3. Nothing is written to disk except the content file asked for. |

Works against 0.14 servers because the verbs use existing RPCs.

**What it could simplify.** `resolveBranch` now uses
`revisionGraphBranchResolve` (implemented for F051, section 2.6), on the mirror
clone's storage handle rather than an in-memory one. The rest is a proposal,
not implemented: the branch list could use `revisionGraphBranchList`, and tree
browsing and content could use an in-memory handle. The report path and the History and
Revision pages still need parents and diffs, so `mirrors.ts`, `revision.ts`
and the runner's per-job clone stay necessary for now. The mirror architecture
is unchanged in this stage.

## 4. Resource management (investigation only)

All on Windows 11 with a local disposable 0.15 server, synthetic repositories.

| Item | Finding | Status |
|---|---|---|
| `LORE_FRAGMENT_BUDGET_MIB` | Bounds fragment data Lore holds for writes, streamed reads and reads into a file (LoreHub's `fileWrite`). Not reads returned in memory. Default 1024 MiB, clamped to 4…524287. It is a budget inside Lore, not a process memory limit. A 60 MiB `fileWrite` raised peak RSS by 10 MiB with budget 4, 14 MiB with 64, 12–13 MiB with 4096 or unset (0.14: 9–10 MiB): no measurable effect at this size. | verified (one size); documented |
| Clone `maxCapacity` / `maxSize` | Written into the clone's `[store]` config. A bare clone holds about 2.5–84 KB even after a 60 MiB read (content is not kept), so these do not bound anything LoreHub stores. | verified |
| `noBlock` | Fails a call with 55 (`WOULD_BLOCK`) only where opening the instance would wait for another process or command. Within one process a read issued while a 60 MiB `fileWrite` ran on the same clone waited and succeeded (514 ms), as the release notes' same-process exceptions describe. Not cancellation. | verified |
| Native cancellation | No cancel call for LoreHub's verbs in the JS SDK. 0.15 servers stop diffs, tree walks and history walks when the client goes away (server-side). A stuck native call in LoreHub's process still cannot be stopped except by ending the process. | documented |
| Storage and tree close | Now wait for the store flush: 3–5 ms per job for 2 + 2 closes, against 2–3 ms on 0.14. | verified |
| Background index flush after reads | After a 60 MiB `fileWrite`, deleting the bare clone in the same process failed until 387–487 ms later (0.14: 20–22 ms). After the report job's listing calls without content reads, both versions failed the first delete and succeeded after 140–152 ms. With `noBackgroundFlush` the immediate delete succeeded in 6 of 6 runs, but the 60 MiB write took 563–655 ms instead of 300–351 ms. | verified |
| Idle memory return (`lore-heap-reap`) | Documented upstream; not measured. | documented |

Effect on technical debt (assessment, not a status change):

- **T001** (memory): unchanged. The budget limits one part of Lore's native
  memory; RSS still grows with file size, and only an OS limit bounds a process.
- **T002** (native cancellation): unchanged. `noBlock` and server-side
  cancellation do not stop a native call in LoreHub's process. Ending the
  worker process remains the only hard stop.
- **T009** (clones): unchanged in this stage. The instance-free API (section 3)
  could remove clones for branch, tree and content reads but not for history
  and diffs. The report worker's own removal of its clone is best effort, and
  the generator removes the work directory after the worker has exited
  (stage 1), so the longer post-read flush on 0.15 does not leave anything
  after report generation (none left in this stage's runs). The CLI's
  one-shot `--url` mode removes its clone in-process and names a leftover
  folder on stderr; that happened once per SDK on the trivial synthetic
  revision in this stage's 20 report runs, as on main before (measurements
  section 7).

## 5. Other 0.15 features (documented only)

- **`unmergeable` repository metadata** (e.g. `uasset,umap,psd`): could feed a
  later "binary asset" hint; changing it needs `owner`/`admin` on the server.
- **Repository metadata, notifications, server metrics:** server-side; nothing
  in LoreHub reads them today.
- **`LORE_USER_AGENT`** now prefixes the application name; LoreHub does not set it.
- **Fixes relevant to future auth work (T003):** stored tokens with clock skew,
  `lore auth info --with-claims`, OIDC discovery stack overflow (RUSTSEC-2026-0592).
  Not exercised.

## 6. Verification

**Servers.** Disposable `loreserver` processes started for this stage on the
test machine, bound to 127.0.0.1 only, with fresh stores and synthetic
repositories: 0.15.0 with `branch_list_share_window_millis = 0` (two
servers), 0.15.0 with the default window (two; the F051 revision ran its
live suite on the second, seeded like the others), and 0.14.0+2389 (one). The
persistent 0.14.0+2389 server on the LAN was used read-only (clones, lists,
reads, report generation; no push) and was not upgraded or reconfigured.
Release binaries from the official v0.15.0 release; Node from nodejs.org,
checksums verified.

**Suites** (`node --experimental-strip-types --no-warnings --test
"packages/*/test/**/*.test.ts" "apps/*/test/**/*.test.ts"`, plus
`npm run typecheck` and `npm run test:web`):

| Run | Client | Server | Result |
|---|---|---|---|
| Live, before the fix | Windows, SDK 0.15 | 0.15 | browse suite setup failed: `branch not found`; every browse test cancelled |
| Full, live (test, move and scratch repositories) | Windows, Node 22.23.5, SDK 0.15 | 0.15, window 0 | 823 tests: 814 pass, 0 fail, 9 skipped |
| Full, live (test, move and scratch repositories) | Windows, Node 22.13.0, SDK 0.15 | 0.15, window 0 | 823: 813 pass, 1 fail, 9 skipped (see below) |
| Full, live (test and move; no scratch, read-only) | Windows, Node 22.23.5, SDK 0.15 | persistent 0.14 | 822: 813 pass, 0 fail, 9 skipped |
| Full, offline | Windows, Node 22.23.5, SDK 0.15 | — | 804: 782 pass, 0 fail, 22 skipped |
| Typecheck; web tests | Windows, Node 22.23.5 | — | pass; 75/75 |
| Full, offline | WSL2 Ubuntu 22.04, root, Node 22.23.5, SDK 0.15 (`sdk-amd64-unknown-linux`) | — | 806: 764 pass, 0 fail, 42 skipped |
| Full, live (test and move, read-only) | WSL2 as above | persistent 0.14 | 824: 794 pass, 0 fail, 30 skipped |
| Full, live (main, unchanged) | Windows, Node 22.23.5, SDK 0.14 | 0.15, window 0 | 822: 787 pass, 0 fail, 35 skipped (26 need local sample assets absent from that copy) |
| Freshness test only | Windows, SDK 0.15 | 0.15 default window / 0.14 / 0.15 window 0 | fail / pass / pass |
| New branch-list test with the fix reverted | Windows, SDK 0.15 | 0.15 | fails, as intended |
| F051 revision: full, live (test, move and scratch repositories) | Windows, Node 22.23.5, SDK 0.15 | 0.15, **default window** | 833 tests: 824 pass, 0 fail, 9 skipped |
| F051 revision: freshness test only, 8 runs; the same with the first submission's `resolveBranch` | Windows, SDK 0.15 | 0.15, default window | 8 of 8 pass; 4 of 4 fail |
| F051 revision: full, live (test and move; read-only) | Windows, Node 22.23.5, SDK 0.15 | persistent 0.14 | 832: 823 pass, 0 fail, 9 skipped |
| F051 revision: typecheck; web tests; production web build | Windows, Node 22.23.5 | — | pass; 81/81; built |

Windows skips are platform skips (POSIX permission bits, directory sync,
pipe and symlink cases) and, without a scratch repository, the push test.
WSL2 skips include tests that need a normal user (root ignores directory
permissions); the normal-user run was not repeated in this stage.

The single failure (Node 22.13.0 run) was the offline criterion 7 test of
`apps/cli/test/report-generate.test.ts`: its cleanup hook removed the
temporary store while the helper process holding a directory (killed, not
yet exited) still held it, `EBUSY`. The test makes no Lore call. It passed
in 6 of 6 isolated runs on this branch and 6 of 6 on main. A pre-existing,
intermittent teardown race under load; not changed here.

**Probes** (scratch scripts, not committed; each made its own temporary
directories and removed them):

- A 34-step call probe (every SDK call and error case LoreHub uses) with both
  SDKs against the two 0.15 servers, the disposable 0.14 server and the
  persistent 0.14 server: identical results except the default branch list
  (2.1). Covers repository list, clone, repository info, revision info with
  metadata, history, diff with moves, first-revision delta, storage open,
  tree load, resolve, list, node info, content by address and by path,
  missing resources, unknown hashes and addresses, double close, unreachable
  server.
- Branch freshness (2.2), mirror reuse and rollback (2.4), report comparison
  (2.5), the instance-free read path (3), resource probes (4), performance
  (7).

**Not verified:** authenticated servers and TLS verification (T003), target
Linux host (T004), a long-running API process on 0.15, the AWS store, and
the Lore service relay.

## 7. Performance, 0.14 vs 0.15

Windows 11, 16 logical CPUs, Node 22.23.5, local disposable servers on the
same machine (loopback), synthetic repositories. Same day, same machine;
small samples, so differences under about 10 % are not meaningful. "0.14" and
"0.15" are the SDK (main at `b4bfefe` and this branch); the server version is
given per column. Scripts: `scripts/measure/pipeline.ts` (unchanged from
PR #15/#17) and the probes listed in section 6.

**Browsing** (`pipeline.ts browse --runs 5`, seeded test repository; run 1
cold with a clone, runs 2–5 warm, medians, ms):

| | SDK 0.14, server 0.14 | SDK 0.15, server 0.14 | SDK 0.14, server 0.15 | SDK 0.15, server 0.15 |
|---|---|---|---|---|
| Process wall, cold / warm | 1,122 / 700 | 910 / 665 | 1,010 / 710 | 925 / 652 |
| Bare clone (cold run) | 91 | 96 | 91 | 83 |
| Repository list, warm first | 21 | 20 | 22 | 20 |
| Branches, cold first | 188 | 144 | 186 | 140 |
| Branches, warm first / again | 33 / 29 | 23 / 17 | 39 / 32 | 27 / 22 |
| History, warm first | 15 | 15 | 16 | 16 |
| Revision detail, warm first | 45 | 46 | 48 | 42 |
| Root tree, warm first | 21 | 20 | 22 | 20 |

The branch list is a little faster with 0.15, consistent with it listing one
location instead of two. Everything else is within noise.

**Report generation** (`pipeline.ts generate`, real worker; medians, ranges):

| Synthetic r2: 894 files, 408 content writes (89 MiB) | SDK 0.14 | SDK 0.15 |
|---|---|---|
| Round 1, 0.14 server (3 runs each): total | 8.1 s (8.0–8.2) | 9.4 s (8.3–10.0) |
| Round 1, 0.15 server (3 runs each): total | 8.0 s (7.9–8.3) | 9.6 s (9.2–10.8) |
| Round 2, 0.15 server, alternating 0.15, 0.14, 0.15, 0.14 (2 × 3 runs each): total | 5.6 / 5.5 s | 6.9 / 6.0 s |
| Content writes (408), round 1 / round 2 | 2.21–2.23 / 1.37 s | 2.63–2.82 / 1.61–1.87 s |
| Size pre-check (2 opens, 2 loads, 816 lookups, 4 closes), round 1 / 2 | 0.71–0.73 / 0.44–0.45 s | 0.78–0.84 / 0.46–0.57 s |
| Worker CPU user / system, round 1 | 2.6–3.0 / 2.7 s | 3.0–3.3 / 5.2–5.9 s |
| Peak RSS (worker, incl. native) | 153–163 MiB | 164–169 MiB |

| Seeded test repository r2: 9 files, 8 writes (5 runs) | SDK 0.14 | SDK 0.15 |
|---|---|---|
| Total, 0.14 / 0.15 server | 944 / 977 ms | 850 / 868 ms |
| Revision diff | 35–36 ms | 22–23 ms |
| Peak RSS | 97–98 MiB | 99–100 MiB |

The machine was faster during round 2 than round 1; compare columns only
within a round.

**Content writes in isolation** (`fileWrite` by address from one bare clone,
3 alternating runs per SDK):

| | SDK 0.14 | SDK 0.15 |
|---|---|---|
| 64 KiB file, 300 writes | 7.09–7.28 ms per write | 7.08–7.26 ms per write |
| 8 MiB file, 8 writes | 43.8–44.7 ms per write | 73.0–73.3 ms per write |
| CPU for the 8 MiB writes (user + system) | 0.58–0.79 s | 1.22–1.59 s |
| 60 MiB file, 1 write (2 runs) | 405–418 ms | 360–400 ms |

**Finding (potential regression, unexplained):** on Windows, writing an
8 MiB file's content was about 65 % slower with 0.15 and used about twice the
CPU, mostly system time. Small and 60 MiB files were not slower. In the
largest synthetic job this added 10–25 % to the total. The cause was not
investigated (release notes mention hole-preserving gets on Windows and a new
allocator behaviour; neither is confirmed as the cause). Not measured on
Linux.

**Instance-free reads** (0.15 SDK, 0.15 server): in-memory storage open
1–2 ms, graph branch list 8–19 ms, branch resolve 3–4 ms, revision resolve
1–13 ms, tree load 1–3 ms, small content by address 2–4 ms; no clone (a bare
clone takes 83–124 ms here).

**Not measured:** long history traversal (the repositories have at most a few
revisions), Linux performance, concurrent load, authenticated servers, the AWS
store's branch-list latency.

## 8. Open decisions and proposals

Item 1 is decided and implemented; the others are proposals, not implemented.

1. **Branch freshness on 0.15 servers: decided (D1, option B) and
   implemented** in section 2.6. Lore's default sharing window is kept; no
   server setting is required.
2. **Upgrading the persistent 0.14 server** is not done and needs explicit
   authorization. A 0.15 server served a copy of a 0.14 store correctly in a
   disposable test; SDK 0.15 works against the 0.14 server (section 6).
3. **Instance-free browsing** (section 3): a later design item could serve
   branch resolve, tree and content reads without clones, keeping clones for
   history, revision detail and reports.
4. **8 MiB content writes** (section 7): worth re-measuring on Linux and
   reporting upstream with a minimal reproduction before workloads with many
   multi-MiB assets.
5. **`noBackgroundFlush` for one-shot clones**: made in-process deletion
   succeed at once in every run, at the cost of slower large writes. Only
   relevant where a clone is removed in the process that used it (the CLI's
   `--url` mode); the report worker already removes clones after its exit.
