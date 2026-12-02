# lore-client browsing (`LoreBrowser`)

Step 2 of the repository browser milestone (`docs/design/repository-browser.md`,
section 9): the read-only Lore operations behind the browser, in
`packages/lore-client`. There is no HTTP API, web app, database or runner yet.
The SDK facts this code relies on are in `docs/lore-sdk-browsing.md`.

## Modules

| File | Role |
|---|---|
| `src/sdk.ts` | The only module that calls the SDK. Read calls for browsing were added: repository list, branch list, history with metadata, revision info with metadata, storage and revision-tree handles. |
| `src/limiter.ts` | Bounds running and queued Lore work and applies the per-request deadline. |
| `src/tree.ts` | `withRevisionTree`: the storage handle and tree lifecycle for one operation. |
| `src/mirrors.ts` | The data directory lock and the server-owned bare clones. |
| `src/browse.ts` | `LoreBrowser`: the operations, input validation, the repository name to id map, and error mapping. |
| `src/errors.ts` | `BrowseError` with a stable `code`, and `OperationAbandoned`. |
| `src/revision.ts` | `listChanges` was extracted from `openRevision`, so the CLI report and commit details classify changes the same way. |

The differ, core and CLI are unchanged in behaviour.

## Operations

```ts
const browser = LoreBrowser.open({ dataDir, servers: [{ id: "local", url: "lore://127.0.0.1:41337" }], limits });
```

| Method | Lore calls |
|---|---|
| `repositories(server)` | `repositoryList` (no clone) |
| `repository(server, name)` | `repositoryInfo` on the clone |
| `branches(server, name)` | `repositoryInfo` (default branch name, local) and `branchList`, keeping server entries (location 1) only, archived excluded |
| `resolveBranch(server, name, branch)` | `branchList`, location 1 |
| `history(server, name, anchor, { cursor, limit })` | `revisionHistory({ revision: cursor ?? anchor, length: limit + 1 })` |
| `revision(server, name, hash)` | `revisionInfo` with metadata, then `revisionDiff` against the first parent (`revisionInfo` with delta for a first revision). No content. |
| `tree(server, name, hash, path)` | storage handle (with the server as remote), tree load, `revisionTreeResolvePath`, `revisionTreeNodeInfo` (not for the root), `revisionTreeListChildren` |
| `blob(server, name, hash, path)` | the same up to `revisionTreeNodeInfo`, then, after the tree is closed, `fileWrite` by the node's content address into the data directory's temp folder |

Any call may first make the clone (`repositoryClone`, bare, own store, then
`repositoryInfo` to check its id), and look up the name (`repositoryList`) when
the name map is stale.

- Every result carries `repositoryId`, so the API can bind cached responses to
  the repository rather than only its name.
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

- `serverKey`: the first 16 hex characters of the SHA-256 of the canonical
  server URL (`lore://host:port`, host lower-cased). Server URLs with a path,
  credentials, query or fragment are refused.
- `repositoryId`: Lore's id, accepted only as 32 lower-case hex characters.
  Names and paths from callers never become filesystem paths.

### Lock

The lock file is created with `O_EXCL`. Another live process on the same host,
or a lock from another host, is never taken over: the open fails, and the
message names the holder. A lock whose process no longer runs on this host is
stale and is recovered. So is an unreadable lock file older than 10 s.
Recovery renames the stale file aside, checks that the renamed file is the
one judged stale, then creates a new lock. If two processes recover the same
stale lock at the same moment, both can still pass. Lore's own store claims
then make the second wait rather than corrupt anything (findings, experiment 5).

### Clones

- **Serialized creation:** concurrent first uses of a clone share one creation.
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
| `repositoryMapTtlMs` | 30,000 |

The limiter counts operations, each a short sequence of Lore calls, not single
calls. Native calls can't be cancelled. When an operation's deadline passes:

- while it waits: it is removed from the queue and never starts;
- while it runs: the caller gets `timeout` at once, but the operation keeps its
  limiter slot, its clone's in-flight count, its handles and its temp file. Its
  guard then refuses to start any further Lore call, so it unwinds through
  its `finally` blocks once the current native call returns, closing the tree
  and storage handle and removing the temp file. Its result is discarded.
  `stats().timedOutStillRunning` counts such operations, and the log records
  when each times out and when it settles.

## Errors

`BrowseError.code` is one of the API error codes in the proposal (section 4).
Lore's own message, which may contain local paths, is kept in `detail` for
logs and never put in `message`.

| Cause | Code |
|---|---|
| Lore code 28 (server unreachable) | `lore_unavailable` |
| Code 89, code 79 when cloning, a name missing after a fresh lookup, a replaced repository | `repository_not_found` |
| Code 79 for a revision (history, revision info, tree load) | `revision_not_found` |
| Code 87, or a branch missing from the server's list | `branch_not_found` |
| Path does not resolve (Lore code 3 from resolve) | `path_not_found` |
| Wrong node kind | `not_a_directory` / `not_a_file` |
| Limits | `too_large`, `busy`, `timeout` |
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
    starts, a running timeout keeps its slot, no new work after a timeout.
  - `tree.test.ts`: release order, release on exception and on a failed load,
    failed closes reported.
  - `mirrors.test.ts`: URL canonicalization, lock exclusion and stale
    recovery, serialized creation, interrupted creation, identity mismatch,
    invalid ids, suspect recovery.
  - `browse.test.ts`: parsers fed with event shapes recorded live, paging,
    validation before any Lore call, error mapping without paths, name
    remapping, map TTL, timeout cleanup through a fake session.
- **Live tests** (`browse-live.test.ts`):
  - On the seeded repository: list, details, branches, resolve, history pages,
    revision details, pinned listings, file bytes, unknown
    revision/repository/server, the unreachable server (code 28), concurrent
    operations, and a second process refused.
  - On fresh clones: nested reads first, the data directory deletable right
    after failed tree operations, reuse across restarts, and recreation after
    an interrupted creation.
  - With `LOREHUB_LORE_MOVE_URL`: a Lore-staged move in revision details.
  - With `LOREHUB_LORE_SCRATCH_URL`: freshness after a push. It only runs
    against an existing repository whose name ends in `-scratch`, never
    creates one, and pushes one small text file under `revs/`. Use only scratch
    repositories the owner approved.

## Known limitations

- Not run on Linux (T004). The live tests ran on a Windows client against the
  sandbox server, which has no authentication (T003).
- The tree-entry limit is checked after Lore returns the whole listing, so a
  huge folder is still read into memory once.
- How much tree data a remote storage handle fetches and keeps on a large
  repository is unmeasured.
- Merge history (Q-6) and cross-process ordinary calls (Q-2) remain untested.
- Release of a handle by an operation that outlived its deadline is tested
  with fakes; no live call was slow enough to exercise it.
