# Lore SDK: what a repository browser can read

Findings from read-only experiments with `@lore-vcs/sdk` 0.14.0 (the pinned
version), for the repository browser milestone. Reproduce them with
`scripts/lore-sdk-probe.ts`:

```
node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts browse lore://<host>:<port> <repository> [path ...]
node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts concurrency lore://<host>:<port> <repository>
```

The script writes nothing to the server. It works in a bare clone in a new
temp directory, removes the clone afterwards and prints `<temp>` in place of
local paths.

**Conditions:** 2026-11-30. Windows client, Node 22.12. The server was
loreserver 0.14.0+2389 on a Linux host on the same LAN, with no authentication
configured. The repositories had 2 revisions each (`lorehub-test` and
`lorehub-move-test`, seeded as described in `docs/lore-integration.md`).
Timings are from those tiny repositories and say nothing about large ones.

## What each browser feature can use

| Feature | SDK calls | Verified result | Time |
|---|---|---|---|
| Repository list | `repositoryList({ url })`, needs no clone | `id` and `name` per repository. No description, visibility or owner. | 26–118 ms |
| Repository details | `repositoryInfo` on a clone | id, name, description, default branch id and name, created time (ms). `creator` was `<unknown>`. | 11 ms |
| Branches | `branchList`, `branchLatestList` | Per branch: id, name, latest revision hash, created time, archived flag. Each branch is listed per location: `0` local, `1` remote. | 12–28 ms |
| History | `revisionHistory({ branch, revision, length })` | Each entry (hash, number, parents) is followed by `METADATA` events with the keys `message` (string), `timestamp` (ms) and `branch`. One call is enough for a history page. | 21–26 ms for the whole history |
| Revision details | `revisionInfo({ revision, delta: true, metadata: true })` | Same metadata, plus the delta against the parent, directories included. | 26–50 ms |
| Author | `revisionTreeInfo` | `authorIdentity` was **empty**. Branch `creator` was `""` or `<unknown>`. No metadata key holds an author. | 2 ms |
| Folder listing | `storageOpen` → `revisionTreeLoad` → `revisionTreeResolvePath` → `revisionTreeListChildren` | Per child: name, `kind` (0 directory, 1 file), size, content address. A directory's hash changes whenever anything below it changes. | 0–7 ms per step |
| File content | `fileWrite` by path and revision, already used by `lore-client` | | |
| Per-path history | `fileHistory({ path, length })` | Works on files **and** directories. Each entry has revision, number, action, path, `fromPath`, size and address, followed by the same metadata. Follows moves: a moved file's history shows the move (action 3, with `fromPath`), then the older revision under its old path. Asking for the old path returns the same history. | 8–37 ms per path |

The author field is empty on a server without login. Whether a server that
requires login fills it in is untested. Until a real author is seen, the
browser should show it as unavailable rather than leave it blank or
substitute something else.

`revisionNumber` is shown per revision. Whether the latest number equals the
branch's revision count has not been checked, so "Revision N" is safe and
"N revisions" is not.

## Storage handles and concurrency

| # | Experiment | Result |
|---|---|---|
| 1 | One process opens two storage handles on the same clone | Both open at once (2 ms). |
| 2 | One process makes ordinary calls (`revisionHistory`, `fileHistory`) while it holds a storage handle | Not blocked. |
| 3 | One process loads 3 revision trees from one handle and runs 20 folder listings in parallel | 20/20 succeed in 7 ms, but only with the root node id taken from `revisionTreeResolvePath`. An earlier run that passed node id `0` without resolving had all 20 fail; the call ids also changed between runs, so the cause is not isolated. Always resolve the path. |
| 4 | One process: 20 `revisionHistory` calls in parallel versus one after another | 28 ms in parallel, 317 ms sequentially, all succeed. SDK calls run concurrently within a process. |
| 5 | **Another process** holds a storage handle on the clone for 6 s | This process's `revisionHistory` on the same clone **waits until the other process releases it** (6 s). |
| 6 | Another process closes its storage handle but keeps a revision tree open | A `storageOpen` here still waits for that process: an open tree keeps the claim, as the SDK documentation says. |
| 7 | The holding process is killed | The claim is released immediately; the next `storageOpen` takes 8 ms. |
| 8 | An exception is thrown while a tree is loaded, with handles released in `finally` | Clean: the clone can be deleted at once. Without releasing (an earlier run passed a wrong argument to `storageClose`), Windows kept the clone's files locked (`EBUSY`). |

Consequences for the browser:

- **One process per clone.** Within a process, calls and handles can be used
  concurrently. A second process using the same clone is blocked for as long
  as any handle or tree is open. The server must own its clones, in its own
  data directory, and must not share them with the CLI, a working copy or a
  second server process.
- **Release handles in `finally`.** Open a storage handle and its trees for one
  request only, and close the trees, then the storage handle, in `finally`. A
  handle left open blocks every other process and, on Windows, locks the clone's
  files.
- **Not tested:** whether an ordinary call (with no explicit handle) in one
  process blocks another process for the length of that call. Whether a bare
  clone sees revisions pushed after it was made, and which call refreshes it.

## What the SDK does not provide

- Visibility, owners or permissions for a repository.
- An author for a revision on this server, as described above.
- A "last change" for each entry of a folder listing. It is possible with one
  `fileHistory` call per entry, which costs about 8–37 ms each here. Deferred:
  the browser milestone leaves it out.
