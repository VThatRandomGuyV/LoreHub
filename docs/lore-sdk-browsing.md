# Lore SDK: what a repository browser can read

Findings from experiments with `@lore-vcs/sdk` 0.14.0 (the pinned version),
for the repository browser milestone. Reproduce them with
`scripts/lore-sdk-probe.ts`:

```
P="node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts"
$P browse      lore://<host>:<port> <repository> [path ...]   # read-only
$P concurrency lore://<host>:<port> <repository>              # read-only
$P history     lore://<host>:<port> <repository>              # read-only
$P scratch-push lore://<host>:<port> <name>-scratch --allow-push <count> [branch]
$P freshness    lore://<host>:<port> <name>-scratch --allow-push
```

The read-only modes work in a bare clone in a new temp directory. The two
pushing modes refuse any repository whose name doesn't end in `-scratch`, and
refuse to run without `--allow-push`. Every mode removes its temp directory
and prints `<temp>` in place of local paths.

**Conditions.** The client was Windows with Node 22.12. The server was
loreserver 0.14.0+2389 on a Linux host on the same LAN, with no authentication.
- **2026-11-30:** `browse` and `concurrency` ran on `lorehub-test` and
  `lorehub-move-test`, 2 revisions each, seeded as in `docs/lore-integration.md`.
- **2026-12-01:** a corrected `concurrency` ran on `lorehub-test`. `history`
  and `freshness` ran on `lorehub-history-scratch`, a scratch repository made
  for this with the owner's approval: `main` with 9 revisions and `feature`
  with 2 revisions, branched after `main`'s revision 6.

Timings come from these tiny repositories and say nothing about large ones.

## What each browser feature can use

| Feature | SDK calls | Verified result | Time |
|---|---|---|---|
| Repository list | `repositoryList({ url })`, needs no clone | `id` (32 hex characters) and `name` per repository. No description, visibility or owner. | 26–118 ms |
| Repository details | `repositoryInfo` on a clone | id, name, description, default branch id and name, created time (ms). `creator` was `<unknown>`. | 11 ms |
| Branches | `branchList` | Per branch: id, name, latest revision hash, created time, archived flag. Each branch is listed per location: `0` the clone's own pointer, `1` the server's. **Only location 1 is current** (see Freshness). | 12–28 ms |
| History | `revisionHistory({ revision, length })` or `({ branch, length })` | Each entry (hash, number, parents) is followed by `METADATA` events with the keys `message` (string), `timestamp` (ms) and `branch`. One call covers a page. Paging is described below. | 21–26 ms |
| Revision details | `revisionInfo({ revision, delta: true, metadata: true })` | Same metadata, plus the delta against the parent, directories included. | 26–50 ms |
| Author | `revisionTreeInfo` | `authorIdentity` was **empty**. Branch `creator` was `""` or `<unknown>`. No metadata key holds an author. | 2 ms |
| Folder listing | `storageOpen` **with the server as `remoteConfig`** → `revisionTreeLoad` → `revisionTreeResolvePath` → `revisionTreeListChildren` | Per child: name, `kind` (0 directory, 1 file), size, content address. A directory's hash changes whenever anything below it changes. Without a remote, a fresh bare clone can't list or resolve anything below the root (see [Reading trees from a bare clone](#reading-trees-from-a-bare-clone)). | 0–8 ms per step |
| File content | `fileWrite` by path and revision, already used by `lore-client` | | |
| Per-path history | `fileHistory({ path, length })` | Works on files **and** directories. Each entry has revision, number, action, path, `fromPath`, size and address, followed by the same metadata. Follows moves: a moved file's history shows the move (action 3, with `fromPath`), then the older revision under its old path. Asking for the old path returns the same history. | 8–37 ms per path |

The author field is empty on a server without login. Whether a server that
requires login fills it in is untested, so the browser does not use it.

Revision metadata can still carry names: whoever pushes a revision may write `created-by`
(author) and `committed-by` (committer), and LoreHub's Git importer writes the Git author and
committer names there (never email addresses), with `git.author-date` and
`git.committer-date` as `<seconds> <±hhmm>`. From G1.5 PR 2 the browser API sends exactly
these: `author` and `committer` (trimmed, 1 to 256 characters, no control characters or bidi
overrides, not shaped like an email address; otherwise null) and `gitDates` (both times, when
both are valid; otherwise null), under the same authorization as the revision's message. They
are recorded claims, not verified identities (docs/design/replay-findings-bulk-plan.md,
section 9). The importer's Git provenance is also read: `git.commit`, `git.parents` and, on a
merge, `git.merged` (docs/git-import.md, "Merges"), checked field by field and sent as `git` (on
every revision) and `mergeDetail` (on a revision's details). A merge without `git.merged` is sent
as `not_recorded`, one whose record can't be read as `unreadable`. No other metadata key is sent.

## History paging, branches and revision numbers

From `history` on the scratch repository:

- **The start revision is included.** `revisionHistory({ revision: X, length: n })`
  returns X followed by its ancestors, newest first. For example, starting at
  r6 with length 3 gives 6, 5, 4.
- **How to page.** Ask for `limit + 1` entries, return `limit` and use the
  extra entry's hash as the next cursor. On `main`, the first page was 8, 7, 6
  and the second page, starting from cursor r5, was 5, 4, 3. Each page depends
  only on its start hash, so pages stay stable when someone pushes. After a
  push, history from the earlier head still returned 8, 7.
- **Branch name and revision can't be combined.** Passing both fails with
  "cannot specify both revision and branch in history options". To anchor a
  branch's history, look up the branch's latest hash first and page by hash.
- **History crosses branch points.** `feature`'s history is 8, 7 (its own
  revisions), then 6 down to 1 (`main`'s). The same happens when starting from
  `feature`'s latest hash. With `onlyBranch: true` it stops at the branch point:
  8, 7, 6.
- **Revision numbers are not unique within a repository.** `feature`'s two
  revisions are numbered 7 and 8, the same numbers as `main`'s revisions 7 and
  8, with different hashes. A number is a position in one line of history. URLs
  and identifiers must use hashes; numbers are for display only.
- **Errors:** an unknown revision hash gives code 79 ("Not found"); an unknown
  branch name gives code 87 ("branch not found").
- **A merge's second parent is not followed** ([Merges](#merges)).
- **`<hash>~<count>`** names the revision `count` steps back along first parents. `revisionInfo` took
  6 ms for the next revision and 47 ms for one 1,300 back. Past the first revision: code 88.
- **No lookup by the start of an id:** code 9, "partial revision hash signature". A text of digits
  only is read as a revision number, and an empty one as the head.

## Merges

Lore 0.16.0, 2026-12-23: merges made by `lore sync` and `lore branch merge` in five repositories,
on a disposable server and a test server (issue #79).

- **History follows the first parent** at every merge. The second parent's line is not in it; the
  merge's entry names both parents. A revision has at most two.
- **Which one is first:** `lore sync` makes the server's revision the first parent and the person's
  own commits the second; `lore branch merge` makes the current branch's revision the first.
- **Numbers:** a revision's number is one more than the highest number among its parents. A parent's
  number is therefore always lower, and numbers along a line of first parents can skip: the
  difference of two is at least the distance between the revisions, not always equal to it.
- **No message:** `lore sync` stores an empty `message`. The title that `lore history` prints
  ("Merge main into main") is made up by the command line.
- **A branch without commits of its own** still gives a merge, whose second parent is an ancestor of
  the first.
- **There is no call** for a common ancestor, or for the revisions between two others. LoreHub works
  out what a merge brought in from the revisions (`packages/lore-client/src/merges.ts`).
- **No hash tells whether two revisions have the same files.** The root folder's address is all
  zeros in every revision, and `treeHash` in `repositoryDump` differs even when nothing else does.
  Any other folder's hash covers everything below it, but also changes with the files' ids. Equal
  hashes therefore prove equal content, and different ones prove nothing (`sameFiles` in `tree.ts`).
- **Cost** on a local server: 4 to 5 ms for a history call and 0.35 to 0.5 ms for each revision in
  it; about 4 ms to load a revision's tree and list its root.

## Per-path history

`fileHistory` from a bare clone, on a disposable 0.15 server (W6, 2026-12-20):

- **By hash.** `revision` takes a full hash. An answer can hold one entry more than `length`.
- **Moves recorded in Lore are followed.** An entry's path is the path as of that revision.
- **It stops at the latest addition**, even when an earlier file had the same path. LoreHub asks
  again from the addition's first parent to find that file.
- **A path with no file at the start revision is looked for only 10 revisions back**, unless
  `depth` says more. Beyond that the answer is code 82, the same as for a path that never
  existed. Code 82 therefore doesn't prove that there was no such file. LoreHub passes 500. Lore
  reads each of those revisions, about 1 ms each on a local server.
- **Lore merges.** A file that existed on the first parent's side and was changed by the merge is
  listed once, at the merge; the merged branch's own revisions of it are left out. A file the
  merged branch added is listed by that branch's revisions, and the merge is left out.
- **Git imports.** The importer writes a rename as a removal and an addition, so the history
  under the old name isn't connected (except a name that changed only in letter case,
  [git-import.md](git-import.md#letter-case)). A Git merge is one ordinary revision with one Lore parent
  ([git-import.md](git-import.md#what-is-imported)), so the rule above doesn't apply: the merge is
  always listed, and a file its branch added is listed as added by the merge. The branch's own
  commits aren't in Lore.
- **Asked by a path the file was moved away from**, the list starts at that move; changes after it
  are only in the new path's history.
- **Folders** (0.16.0, 2026-12-23). The path may be a folder's: every revision that changed something
  below it is listed. In 112 folders of two imported public repositories the list was the same as
  `git log --first-parent`'s. Nothing says that the path is a folder. The entry in which a folder is
  moved away has an empty path. A folder that a merged branch added is listed as added by the merge.
- **Errors:** 82 no file found, 79 unknown revision, 4 an absolute Windows path.

## Folder case

Lore keeps the case of a name but compares names without it (Lore 0.16.0, disposable server,
2026-12-23). So when a folder is renamed only in letter case, `props` to `Props`, `revisionDiff`
pairs its files by path as if nothing had moved:

- The folder is one entry: a move (action 3) with `fromPath`, neither side a file. A folder inside
  it whose case changed too has its own.
- A file in it whose content did not change is **not listed at all**. A changed one is listed as
  kept (action 0) under its new path, without the old one. Added and removed files are listed as
  usual, removed ones under their old path.
- `revisionInfo` with delta does list the files, with `fromPath`, but not for a merge. LoreHub
  therefore reads the moved folder's files from the revision's tree: one `revisionTreeListChildren`
  for each folder below it (`listChanges` in `packages/lore-client/src/revision.ts`).

Any other folder rename is listed as a removed and an added folder, with a move for each file. A
renamed file is listed as a move, also when only its case changed.

## Freshness of a bare clone

From `freshness`: a bare clone is made, then a separate working copy pushes one
revision.

| Read on the bare clone, after the push | Without refresh | With `remote: true` in the call's globals | After `revisionSync({})` |
|---|---|---|---|
| `revisionHistory` without a revision (the clone's branch) | old head | **new head** | new head |
| `branchList`, location 0 | old head | (not listed) | new head |
| `branchList`, location 1 | **new head** | new head | new head |
| `revisionInfo`, history, tree load **by the new hash** | **works** | works | works |
| History from the old head | unchanged | unchanged | unchanged |

- Calls by hash fetch what they need from the server on demand. The bare clone
  never has to be refreshed to read a revision pushed after it was made.
- Only "what is a branch's latest revision" can be stale. Location 1 of
  `branchList` answers it from the server without changing the clone.
- `revisionSync({})` (49 ms) and `branchSwitch({ branch, bare: true })`
  (26 ms) both move the clone's own pointer, but they change local state, and
  nothing in a read-only browser needs them.
- After a sync, `branchLatestList` listed two entries for the clone (old and
  new head). It reflects local state and isn't reliable for "latest"; use
  `branchList` location 1.
- **Lore 0.15** (stage 3.5, [lore-0.15.md](lore-0.15.md)): `branchList` lists
  only location 0 unless the call's globals set `remote`, which lists only
  location 1. LoreHub sets it. A 0.15 server can also answer the list from a
  shared read up to `branch_list_share_window_millis` old (default 1000 ms),
  so since F051 LoreHub resolves a branch with `revisionGraphBranchResolve`
  (`remote`, through a storage handle on the clone), which is current on the
  first read, and uses the list for enumeration only.

## Reading trees from a bare clone

Found on 2026-12-01 while implementing the browser (step 2), with a fresh bare
clone of `lorehub-test` for each run.

| Before loading the tree | Storage handle | Root resolves | Root lists | `Content/AI/BB_Exp.uasset` resolves |
|---|---|---|---|---|
| nothing | plain | yes (node 0) | **no** (code 3, "parent node id is unknown or not a directory") | **no** (code 3, "path does not resolve to a node") |
| `revisionInfo` without delta or metadata | plain | yes | no | no |
| `revisionInfo` with metadata, or with delta | plain | yes | yes | yes |
| nothing | `hasRemoteConfig: true`, `remoteConfig: { remoteUrl: "lore://host:port" }` | yes | **yes** | **yes**, first revision too (about 40 ms in all) |
| nothing | `remoteUrl: "http://host:port"` | yes | no | no: "protocol http was not recognized", after 4.6 s |

- **A storage handle without a remote reads only the local store.** A bare
  clone holds almost no tree data, so trees loaded from such a handle fail
  below the root until some other call has fetched that revision's tree.
  `revisionInfo` with metadata or delta does so as a side effect, on this tiny
  repository. That is why the probe and the first runs of the live tests
  passed: a listing or `revisionInfo` call always came first. It also explains
  the unreproduced failure in experiment 3b.
- **The browser opens storage with the server as its remote** (`lore://host:port`).
  The tree then fetches what it needs on demand. This was verified for nested
  folders, files and an older revision on a brand-new clone. The handle is
  closed exactly as before; deleting the data directory right after operations
  that failed inside an open tree still works.
- Not measured: how much tree data a remote handle fetches on a large
  repository, and whether the local store keeps it. Lore's `cache` global says
  that without it only "state fragments" fetched from the server are kept.

## Other observations during implementation (2026-12-01)

- **Unreachable server:** `repositoryList` against a closed port or an unknown
  host fails with code **28** ("Disconnected from server"): after 2 s for a
  closed port on the local host, at once for an unknown host. A failed connection
  did not slow later calls to a working server (4 runs).
- **Unknown repository name when cloning:** code **79** ("Not found"), not 89.
- **Path that doesn't exist:** `revisionTreeResolvePath` fails with code 3
  ("path does not resolve to a node"). `revisionTreeListChildren` on a file
  node also fails with code 3, so the browser checks the node's kind with
  `revisionTreeNodeInfo` first. `fileWrite` by a missing path gives code 82.
- **One slow clone:** one bare clone of `lorehub-test` took 30 s, right after
  two failed connections in the same process. It did not reproduce in 6 later
  attempts (52–88 ms). The cause is unknown. Clones run inside the browser's
  limiter and timeout like any other call.
- **Shared store:** the browser clones with `useSharedStore: DISABLED`, so a
  clone keeps its data in its own directory whatever the machine's shared-store
  setting. On this machine cloning takes the same time either way (81–88 ms).

## Storage handles and concurrency

Corrected run of 2026-12-01. Every tree close and storage close result is now
checked, roots are resolved per tree, and a call that outlives its deadline
still releases what it opens when it completes.

| # | Experiment | Result |
|---|---|---|
| 1 | One process opens a second storage handle on a clone while the first is open | Opens at once (1–2 ms). |
| 2 | One process makes ordinary calls (`revisionHistory`, `fileHistory`) while it holds a storage handle | Not blocked. |
| 3 | One process loads 3 trees of the same revision from one storage handle, resolves the root on each tree and runs 21 listings in parallel | 21/21 succeed in 8 ms. The root was node 0 on every tree. All 3 trees and the storage handle closed successfully. |
| 3b | The same listing with call id 0 or 7, and with the resolved root or an unresolved node 0 | All four succeed. The very first run (2026-11-30), with unresolved node 0 and call ids 0 to 19, had every listing fail. That failure did not reproduce in the probe; it is explained in [Reading trees from a bare clone](#reading-trees-from-a-bare-clone). Always resolve the path and check each result. |
| 4 | One process: 20 `revisionHistory` calls in parallel versus one after another | 29 ms in parallel, 335 ms sequentially, all succeed. SDK calls run concurrently within a process. |
| 5 | **Another process** holds a storage handle on the clone for 6 s | This process's `revisionHistory` on the same clone **waits until the other process releases it** (6,044 ms). |
| 6 | Another process closes its storage handle but keeps a revision tree open | `storageOpen` here still waits for that process (6,031 ms): an open tree keeps the claim, as the SDK documentation says. |
| 7 | The holding process is killed | The claim is released at once; the next `storageOpen` takes 7 ms. |
| 8 | An exception is thrown while a tree is loaded, with handles released in `finally` | The tree and the storage handle close successfully and the clone can be deleted at once. In an earlier run a wrong argument to `storageClose` left the handle open, and Windows kept the clone's files locked (`EBUSY`). |

No call outlived its deadline in these runs, so the release of late handles is
implemented but hasn't been exercised.

Consequences for the browser:

- **One process per clone.** Within a process, calls and handles can be used
  concurrently. A second process using the same clone is blocked for as long
  as any handle or tree is open. The server must own its clones, in its own
  data directory, and must not share them with the CLI, a working copy or a
  second server process.
- **Release handles in `finally`, and check the results.** Open a storage
  handle and its trees for one operation only, then close the trees and the
  storage handle in `finally`. A handle left open blocks every other process
  and, on Windows, locks the clone's files.
- **These are observations, not guarantees.** They come from a few runs on one
  Windows client against tiny repositories. Linux, large repositories and
  sustained load are untested.
- **Not tested:** whether an ordinary call in one process blocks another
  process for that call's duration.

## What the SDK does not provide

- Visibility, owners or permissions for a repository.
- An author for a revision on this server, as described above.
- A unique revision number within a repository: numbers repeat across branches.
- A "last change" for each entry of a folder listing. It's possible with one
  `fileHistory` call per entry, which costs about 8–37 ms each here. The
  browser milestone defers it.
