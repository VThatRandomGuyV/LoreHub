# lore-client browsing (`LoreBrowser`)

Step 2 of the repository browser milestone (`docs/design/repository-browser.md`,
section 9): the read-only Lore operations behind the browser, in
`packages/lore-client`. There is no HTTP API, web app, database or runner yet.
The SDK facts this code relies on are in `docs/lore-sdk-browsing.md`.

## Modules

| File | Role |
|---|---|
| `src/sdk.ts` | The only module that calls the SDK. Read calls for browsing were added: repository list, branch list, single-branch resolve (`revisionGraphBranchResolve`, stage 3.5), history with metadata, revision info with metadata, storage and revision-tree handles. |
| `src/limiter.ts` | Bounds running and queued Lore work and applies the per-request deadline. |
| `src/tree.ts` | `withRevisionTree`: the storage handle and tree lifecycle for one operation (browsing). `revisionTrees`: one storage handle and tree per revision kept for one opened revision, for `openRevision`'s `size()` lookups, released by its `close()` (stage P). |
| `src/merges.ts` | `mergedRevisions`: the revisions that merges brought in, found by a bounded walk of the history (issue #79). |
| `src/mirrors.ts` | The data directory lock and the server-owned bare clones. |
| `src/browse.ts` | `LoreBrowser`: the operations, input validation, the repository name to id map, and error mapping. |
| `src/errors.ts` | `BrowseError` with a stable `code`, and `OperationAbandoned`. |
| `src/revision.ts` | `listChanges` was extracted from `openRevision`, so the CLI report and commit details classify changes the same way. |

The differ, core and CLI are unchanged in behaviour.

## Operations

```ts
const browser = LoreBrowser.open({ dataDir, servers: [{ id: "local", url: "lore://127.0.0.1:41337" }], limits });
// ...
await browser.close();
```

`open` checks the whole configuration (data directory, server ids and URLs,
every limit) before it creates or locks anything, and throws on the first
problem.

| Method | Lore calls |
|---|---|
| `repositories(server)` | `repositoryList` (no clone) |
| `repository(server, name)` | `repositoryInfo` on the clone |
| `branches(server, name)` → `{ repositoryId, branches }` | Enumeration: `repositoryInfo` (default branch name, local) and `branchList` with the global `remote` flag, keeping server entries (location 1) only, archived excluded. Heads not authoritative (a 0.15 server may answer from a read up to about 1 s old) |
| `resolveBranch(server, name, branch)` → `{ repositoryId, branch, revision }` | Resolution: storage handle on the clone (with the server as remote), `revisionGraphBranchResolve` with `remote` (one branch, current, read-only), storage close. Name compared regardless of case; the answer has the branch's own spelling. 87 → the repository name is looked up again, and the lookup retried once if it now maps to another id, else `branch_not_found`; archived → `branch_not_found`; zero head → `branch_empty` |
| `history(server, name, anchor, { cursor, limit, newer })` | `revisionHistory({ revision: cursor ?? anchor, length: limit + 1 })`. With `newer` and a cursor also `previousCursor`: a few `revisionInfo` calls on `<anchor>~<count>` (a binary search, at most 2,000 revisions back; `newerPage`) |
| `merges(server, name, revision, { limit, commits })` | The same line of history as `history`, then for each merge on it more `revisionHistory` calls from its parents (4 revisions, doubling to 100 along a line) until the merged side has nothing of its own left, within `MERGE_LIMITS` ([browser-api.md](browser-api.md#merges)). All in one operation, two of them at a time (`MAX_CONCURRENT_MERGE_LOOKUPS`): the others wait without a place among the running operations. |
| `resolveRevision(server, name, short)` → `{ repositoryId, revision, complete }` | `repositoryInfo`, `branchList`, then `revisionHistory` along the default branch, every other branch and merged line, 2 to 256 at a time, at most 5,000 different revisions and 5 seconds in all (`revisionsStartingWith`); the shortened id is compared here and never passed to Lore. At most two at once (`MAX_CONCURRENT_ID_LOOKUPS`); the others wait outside the limiter's places |
| `fileHistory(server, name, hash, path, { limit })` | `fileHistory({ path, revision, length: limit + 1, depth: 500 })`, for a file or a folder. When the list ends at an addition: once more from the addition's first parent at the same path, for an earlier file there (82 → none). Then one tree lookup, as for `tree`, for `pathKind` |
| `revision(server, name, hash)` | `revisionInfo` with metadata, then `revisionDiff` against the first parent (`revisionInfo` with delta for a first revision). When a folder changed only its letter case, also the revision's tree, as in `tree`, for the files in it ([lore-sdk-browsing.md](lore-sdk-browsing.md#folder-case)). For a merge without any listed change, both revisions' trees, folder by folder, to prove that they are the same (`sameAsBase`). No content. |
| `tree(server, name, hash, path)` | storage handle (with the server as remote), tree load, `revisionTreeResolvePath`, `revisionTreeNodeInfo` (not for the root), `revisionTreeListChildren` |
| `blob(server, name, hash, path)` | the same up to `revisionTreeNodeInfo`, then, after the tree is closed, `fileWrite` by the node's content address into the data directory's temp folder |
| `download(server, name, hash, path)` → `{ repositoryId, size, stream }` | the same calls, up to `maxDownloadBytes`; the answer is a stream of the temp file, whose name is removed before the first byte is read. The caller reads the stream to its end or destroys it |

Any call may first make the clone (`repositoryClone`, bare, own store, then
`repositoryInfo` to check its id), and look up the name (`repositoryList`) when
the name map is stale.

- Every result carries the Lore repository id, so the API can bind cached
  responses to the repository rather than only its name. It is `id` on
  `repositories()` entries and on `repository()`, and `repositoryId` on every
  other result.
- Revisions are full 64-character hashes. Revision numbers repeat across
  branches and are for display only.
- Paths are relative and `/`-separated. Paths with a leading `/`, `\`, NUL, or
  empty, `.` or `..` segments are refused.
- **History cursor:** a page starts at the cursor, or the anchor, and includes
  it. `nextCursor` is the hash of the first revision of the next page. The page
  depends only on the cursor; the anchor is echoed back. A cursor is not checked
  to be an ancestor of the anchor: any valid cursor yields the true history of
  that revision, so a forged cursor shows nothing that isn't in the repository.
- No author is returned (`author: null`): Lore provides none.

## Data directory

```text
<dataDir>/
  lorehub.lock                       one owning process: pid, host, start time, token
  tmp/                               blob temp files; emptied at start
  clones/<serverKey>/<repositoryId>/ bare clone; lorehub-clone.json marks it complete
```

- The directory is created when it is missing, closed to other users: 0700 on
  POSIX, which report processing requires ([processing.md](processing.md)); on
  Windows its ACL decides. An existing directory's mode is not changed.
- `serverKey`: the first 16 hex characters of the SHA-256 of the canonical
  server URL (`lore://host:port`, host lower-cased). Server URLs with a path,
  credentials, query or fragment are refused.
- `repositoryId`: Lore's id, accepted only as 32 lower-case hex characters.
  Names and paths from callers never become filesystem paths.

### Lock

The lock file is created with `O_EXCL` and holds the owner's process id, host,
start time and a random token. The lock **fails closed**: an existing lock file
is never taken over automatically, whoever wrote it. Taking over a stale lock
can't be made race-free with the cross-platform file operations available, and
two owners would share LoreHub's temp files, clone deletion and completion
records, which Lore's own store locks don't protect.

When the lock is held, `open` fails with a message naming the holder (process,
host, start time) and the lock file. If the holder is on this host and no
longer seems to run, the message says so and tells the operator to delete the
lock file if no LoreHub server is using the directory. Otherwise it says to
stop that server first. An unreadable lock file is refused too. `close()`
removes the file only if it still holds this process's token.

### Clones

- **Serialized creation:** concurrent first uses of a clone share one creation.
- **Creation and timeouts:** an operation whose caller already timed out never
  starts a creation and never uses a clone (its guard is checked before each).
  Once started, a creation runs to completion: the clone, the identity check
  (`repositoryInfo` on the new clone, a local call) and the completion record.
  No single requester guards it, because others may be waiting for it, and
  stopping after the clone would only leave a directory to delete and clone
  again. Its native work stays counted: the operation that started it waits for
  it, keeping its limiter slot even after its own caller timed out, and
  shutdown waits for it.
- **Identity verified:** after cloning `<server>/<name>`, the clone's
  `repositoryInfo` id must equal the id the name was mapped to. Otherwise the
  clone is deleted and refused, because the name now belongs to another
  repository. Only then is `lorehub-clone.json` written (server URL, id, name,
  time, SDK version).
- **Interrupted creation:** a directory without a valid completion file for its
  key is deleted and cloned again. The lock guarantees nothing else uses it.
- **Never synced, never moved.** Branches are resolved from the server's branch
  list and every other read takes a hash (findings, Freshness).
- **Suspect clones:** if a tree or storage handle fails to close, the clone is
  marked suspect. No new operation starts on it, and its completion file is
  removed, so a restart recreates it too. Once its last operation ends it is
  deleted, and recreated on next use. If deletion fails (files still locked),
  it stays suspect, and each later use retries the deletion and answers
  `lore_error`. Restarting the process releases Lore's handles.
- Clones of repositories that were deleted, or replaced under the same name,
  stay on disk. Removing unused clones is not implemented.

### Name to id map

Each server's map comes from `repositoryList`. It is replaced by every
`repositories()` call, by a lookup of an unknown name, and when it is older
than `repositoryMapTtlMs` (default 30 s). If cloning reports the repository is
missing (code 79), an operation reports code 89, or the clone's id doesn't
match, the name is looked up once more. If it now maps to a different id, the
operation runs once on that repository; otherwise it fails with
`repository_not_found`.

## Bounded work and timeouts

`limits` (provisional defaults from the proposal, not benchmarks):

| Limit | Default |
|---|---|
| `maxConcurrentLoreCalls` | 8 operations running |
| `maxQueuedLoreCalls` | 32 waiting; one more fails at once with `busy` |
| `requestTimeoutMs` | 30,000, counted from arrival |
| `maxTreeEntries` | 5,000 entries per listing (counted after Lore returns them) |
| `maxBlobBytes` | 5 MiB, checked against the node's size before reading and again on the written file |
| `maxDownloadBytes` | 1 GiB for `download`, checked the same way. The bytes are on disk while they are sent, never in memory as a whole |
| `maxConcurrentDownloads` | 4, each counted from its request until its stream closes; one more fails at once with `busy`. With `maxDownloadBytes` it bounds the disk space |
| `repositoryMapTtlMs` | 30,000 |

A download is an operation until Lore has written the file; sending it isn't.

The limiter counts operations, each a short sequence of Lore calls, not single
calls. Native calls can't be cancelled. When an operation's deadline passes:

- while it waits: it is removed from the queue and never starts;
- right before a queued operation starts, its deadline is checked again, so it
  isn't started even if its timer hasn't fired yet;
- while it runs: the caller gets `timeout` at once, but the operation keeps its
  limiter slot, its clone's in-flight count, its handles and its temp file. Its
  guard then refuses to start any further Lore call, so it unwinds through
  its `finally` blocks once the current native call returns, closing the tree
  and storage handle and removing the temp file. Its result is discarded.
  `stats().timedOutStillRunning` counts such operations, and the log records
  when each times out and when it settles.

### Call durations (T002 diagnostics)

`observeLoreCalls(fn)` (from `sdk.ts`) reports every native Lore call in the
process: `{ phase: "started", id, operation }` when it is issued and
`{ phase: "finished", id, operation, durationMs, code }` when it completes or
fails (`code` 0 on success). A call that has started but not finished is the
one holding an operation past its deadline. One observer per process; it
returns the previous one, and anything it throws is ignored. Operation names
are fixed strings such as `repository clone` or `branch list`, never paths.
The API logs these durations; the live tests print them when the first
operations on a fresh clone fail. The point is to find which call is slow on
a fresh clone (the intermittent live timeout) rather than raise the timeout.

## Shutdown

`close()` returns a promise and can be called any number of times; every call
returns the same promise.

1. New operations are refused at once with `busy` ("LoreHub is shutting down").
2. Queued operations are rejected with `busy` and never start.
3. Running operations finish, including those whose callers already timed out
   and whose native Lore calls are still running. Each releases its tree,
   storage handle, clone use and temp file as usual.
4. Any clone creation still running completes.
5. Only then is the data directory lock released.

A download's stream is its reader's to close, not `close()`'s: the API ends those it still sends
before it calls `close()`.

A shutdown therefore takes as long as the slowest outstanding native call.
Nothing bounds that wait: native calls can't be cancelled, and process
isolation is out of scope for this milestone.

## Errors

`BrowseError.code` is one of the API error codes in the proposal (section 4).
Lore's own message, which may contain local paths, is kept in `detail` for
logs and never put in `message`.

| Cause | Code |
|---|---|
| Lore code 28 (server unreachable) | `lore_unavailable` |
| Code 89, code 79 when cloning, a name missing after a fresh lookup, a replaced repository | `repository_not_found` |
| Code 79 for a revision (history, revision info, tree load) | `revision_not_found` |
| Code 87 from the branch lookup (after the name re-check), or an archived branch | `branch_not_found` |
| A branch whose head is the zero hash (no revisions yet) | `branch_empty` |
| A shortened revision id that fits more than one revision, or none | `ambiguous_revision`, `revision_not_found` |
| Path does not resolve (Lore code 3 from resolve), or nothing had it (code 82 from the file history) | `path_not_found` |
| Wrong node kind | `not_a_directory` / `not_a_file` |
| Limits, or shutting down | `too_large` (`reason: "downloadable"` when `download` gives the file), `busy`, `timeout` |
| Invalid input; unknown server id | `bad_request`; `unknown_server` |
| Anything else | `lore_error` (Lore's code in `loreCode`) |

## Tests

```sh
npm test                                   # unit tests; live tests skip
LOREHUB_LORE_URL=lore://<host>:<port>/lorehub-test \
LOREHUB_LORE_MOVE_URL=lore://<host>:<port>/lorehub-move-test \
  npm test                                 # plus live, read-only
LOREHUB_LORE_SCRATCH_URL=lore://<host>:<port>/<name>-scratch \
LOREHUB_LORE_URL=... npm test              # plus the freshness test: PUSHES one revision
```

- **Unit tests:**
  - `limiter.test.ts`: concurrency cap, immediate `busy`, a queued timeout never
    starts (including a deadline that passed before its timer fired), a running
    timeout keeps its slot, no new work after a timeout, and shutdown (refuses
    new work, rejects queued work, waits for timed-out work, idempotent).
  - `sdk-observer.test.ts`: call durations and codes reported to the observer,
    nothing for a call its guard stopped, and an observer that throws changes
    nothing.
  - `tree.test.ts`: release order, release on exception and on a failed load,
    failed closes reported; comparing the files of two trees.
  - `merges.test.ts`: what a merge brought in, over made-up histories: nested and criss-cross
    merges, random ones against a full search, and every limit.
  - `mirrors.test.ts`: URL canonicalization, the lock failing closed (stale,
    foreign-host, live and unreadable locks), serialized creation, interrupted
    creation, identity mismatch, invalid ids, suspect recovery, shutdown waiting
    for operations and creations, and creation under requester timeouts.
  - `browse.test.ts`: parsers fed with event shapes recorded live, paging,
    validation before any Lore call, error mapping without paths, name
    remapping, map TTL, the page before a cursor, shortened ids, folder histories, downloads
    (size, places, clean-up after a failure or timeout), timeout cleanup through a
    fake session, shutdown with a timed-out operation still running, configuration validated before the data
    directory is touched, and a clone creation that outlives its requester.
- **Live tests** (`browse-live.test.ts`):
  - On the seeded repository: list, details, branches, resolve, history pages,
    revision details, pinned listings, file bytes, unknown
    revision/repository/server, the unreachable server (code 28), concurrent
    operations, and a second process refused.
  - If the first operations on the suite's fresh clone fail, the error lists
    each native call's duration, or how long it had been running.
  - On fresh clones: nested reads first, the data directory deletable right
    after failed tree operations, reuse across restarts, and recreation after
    an interrupted creation.
  - With `LOREHUB_LORE_MOVE_URL`: a Lore-staged move in revision details.
  - With `LOREHUB_LORE_SCRATCH_URL`: freshness after a push. It only runs
    against an existing repository whose name ends in `-scratch`, never
    creates one, and pushes one small text file under `revs/`. Use only scratch
    repositories the owner approved.

## Known limitations

- The live tests ran against servers without authentication (T003): first from a Windows
  client, since Lore 0.16 also on Linux ([lore-0.16.md](lore-0.16.md)).
- The tree-entry limit is checked after Lore returns the whole listing, so a
  huge folder is still read into memory once.
- How much tree data a remote storage handle fetches and keeps on a large
  repository is unmeasured.
- Cross-process ordinary calls (Q-2) remain untested. Merge history (Q-6):
  [lore-sdk-browsing.md](lore-sdk-browsing.md#merges).
- Release of a handle by an operation that outlived its deadline is tested
  with fakes; no live call was slow enough to exercise it.
