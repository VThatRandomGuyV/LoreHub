# Git history import (G1)

`lorehub-git-import` copies the history of **one branch of one local Git repository** into a
**new, empty native Lore repository**: one Lore revision per commit on the branch's first-parent
chain, oldest first, with the commit's message, author, dates and files. It keeps a durable Git
SHA → Lore revision mapping, can be stopped and continued at any point without creating a
revision twice, and verifies the result against Git. LoreHub then reports on the imported
history with its ordinary processing pipeline (below).

It is a local, one-shot tool for an operator. It is not a sync, not a Git backend for LoreHub, and
it has no web UI. Code: `packages/git-import` (no dependency on the asset differs or the web app)
and `apps/cli/src/lorehub-git-import.ts`.

## Before you start

- **Lore 0.16.0** (the pinned SDK). The importer builds each revision with the SDK's revision-tree
  API (`lore_revision_tree_*`, the route Epic points importers to in
  [EpicGames/lore#23](https://github.com/EpicGames/lore/issues/23)); it does not touch Lore's
  storage directly.
- **An empty target repository** on the Lore server, created the usual way (through LoreHub's
  self-service creation, or with Lore's own tools). The import is refused if the repository's
  default branch already has a revision.
- **A complete local clone.** Shallow clones are refused. Fetch the Git LFS objects you want
  imported first (`git lfs fetch --all` in the repository): the importer never fetches anything.
- **A new, private state directory** for this import alone (see *State*): a path that does not
  exist yet or an empty directory, outside the repository. It holds author email addresses: put it
  under your own user profile or home directory (not a shared or synced folder) so only your
  account can read it. On Linux and macOS it is created with mode `0700`; on Windows it inherits
  the parent folder's permissions.

## Commands

```sh
npm run git-import -- inventory --repo <path> --branch main
npm run git-import -- import    --repo <path> --branch main --target lore[s]://host:port/<repository> --state <dir>
npm run git-import -- verify    --repo <path> --state <dir> --content
npm run git-import -- map       --state <dir> [--json]
npm run git-import -- revisions --state <dir> > revisions.txt
```

| Command | What it does |
|---|---|
| `inventory` | The dry run. Reads the whole first-parent history and writes nothing anywhere. Prints commits, merges flattened, empty commits, date range, files, distinct contents and bytes to upload, LFS objects present and missing, unsupported entries, names that differ only in letter case, messages that are not valid in their encoding, signature headers that will be dropped, and the **blockers** that stop an import. `--json` for the full record. Exit 1 when there are blockers. |
| `import` | Imports, or continues an import from `--state`. `--limit <n>` imports at most `n` commits in this run. The target is `lores://host:port/<repository>` (TLS) or `lore://host:port/<repository>`. `--lore-token-file` for a server that needs a token: as for the API, a token is sent only over `lores://` (verified TLS) or to a loopback `lore://` server, and refused for plaintext `lore://` to any other host. |
| `verify` | Checks the state and, from a fresh clone of the target, the import: `commits.txt` is exactly the first-parent history of the pinned head as Git gives it, and the mapping is a gapless prefix of it (no missing, repeated or reordered record); the repository id; the branch tip is the last mapped revision; for every mapped revision, its Lore parent is the previous record's revision, its metadata is exactly what the importer writes for the Git commit (every key below), the mapping record's own provenance (parents, tree, author and committer with dates, subject) matches Git, and its file tree matches the commit with the omissions recorded when it was imported (paths, sizes, executable bit, content hashes). `--content` also downloads every distinct content once and compares its bytes with the Git blob or the LFS pointer's SHA-256 (the local LFS store is not needed). `--last <n>` checks only the newest `n` revisions (the continuity check covers all). An import still under way is reported as `INCOMPLETE` (exit 0 when nothing is wrong); any problem exits 1. Verify takes the state's lock. |
| `map` | Prints the mapping (index, Git SHA, Lore revision, subject, omissions). |
| `revisions` | Prints the imported Lore revisions, oldest first, one per line, for `lorehub-admin enqueue-revisions`. |

Exit codes: 0 done (with `--limit`: this run's share done); 1 refused; 2 usage; 3 a Git or Lore
failure.

## What is imported

- **Commits:** the branch's first-parent chain, `git rev-list --first-parent --reverse`, pinned
  when the import starts. Every commit becomes one revision, including commits that change no
  file (they become revisions with no file change). Commits are never skipped.
- **Merges are flattened.** A merge commit becomes one revision whose parent is its first parent's
  revision; its files are the merge result. The commits of the merged branch are not imported, and
  Lore does not record the merge. The merge's Git parents are kept in `git.parents`, and its
  merged commits and their authors in `git.merged` ([Merges](#merges)). LoreHub's report for that
  revision therefore shows the merged branch's whole change at once.
- **Files:** every tracked regular file (`100644`, `100755`; the old `100664` is read as
  `100644`), with exactly the blob bytes Git committed. No checkout happens, so no filters, no
  end-of-line conversion and no `.gitattributes` processing. The executable bit is kept (Lore mode
  `755`/`644`). Directories are the parents of files, as in Git. Names that change only in letter
  case: see [Letter case](#letter-case).
- **Git LFS:** a pointer file (spec v1) whose object is in the local LFS store is imported as the
  **object's bytes**, checked against the pointer's size and SHA-256 before and again after the
  upload (the source must not change during an import). A pointer is never imported as if it were
  the asset. A pointer whose object is missing is a blocker (below). A pointer of 0 bytes must name
  the empty object's SHA-256 (no file needed); any other is invalid. Pointers with extensions
  (`ext-…` lines: content transformed by other programs) are not supported. The LFS store is
  `.git/lfs` or `lfs.storage` from the repository's own config.
- **Metadata on each revision:** Lore's own `message` (the full message), `timestamp` (the Git
  **author** time, as `git log` shows it), `created-by` (author name) and `committed-by`
  (committer name), and:

  | Key | Value |
  |---|---|
  | `git.commit` | the Git commit id |
  | `git.parents` | all Git parent ids, space-separated |
  | `git.author-date`, `git.committer-date` | seconds and offset as Git stores them (`1712944800 +0200`) |
  | `git.message-raw-base64` | only when the message bytes are not valid in their declared encoding: the original bytes |
  | `git.merged` | only on a merge, in imports that record merges ([Merges](#merges)): its merged commits and where each changed file came from, as JSON |
  | `lorehub.import` | the import's random id |
  | `lorehub.import-index` | the commit's 1-based position in the chain |
  | `lorehub.omitted` | only when files were omitted (below): JSON list of `[path, reason]` |

  **Email addresses are not written to Lore**; they stay in the local mapping. GPG signatures and
  `mergetag` headers are not kept (the inventory counts them): they sign the Git commit, which a
  Lore revision is not.

## Letter case

Git tells `Grid.gd` from `grid.gd`. Lore keeps the spelling of a name but compares names without
their case (seen with Lore 0.16.0, whose comparison matched Unicode's lower-case mapping in every
pair tried: `É` is `é`, `ß` is not `SS`). So:

- **A name that changed only in case**, of a file or a folder, is renamed in place
  (`lore_revision_tree_move`). Deleting it and adding the new spelling in the same revision would
  bring the old name back. The files keep their Lore file ids, so their history goes on, and a
  renamed folder's files are not uploaded again. This applies when a commit has a path that is not
  in the last revision, and the last revision has the same path, in other letter case, that is not
  in the commit. Whether Git calls the change a rename does not matter.
- **Two paths of one commit that differ only in case**, files or folders, can't both be in Lore.
  That is a blocker (below): nothing is left out or renamed to make them fit.

## Merges

A merge revision carries the name of whoever made the merge, but its changes usually come from the
merged branch, written by other people. So that the merger isn't mistaken for the author of those
changes (owner walkthrough W1), the importer records in `git.merged`, for each merge commit:

- **The merged commits:** those reachable from a later parent and not from the first
  (`git rev-list --topo-order --reverse <p2>… ^<p1>`), oldest first: Git id, author **name**, author
  time, the first 100 characters of the subject, and the number of parents (a merge on the merged
  branch has two). At most 150 are listed; `total` counts them all.
- **Where each changed file came from:** for every file the merge changes against its first
  parent, whether the merge kept a later parent's version (`b`) or has a version none of its
  parents has (`m`: a combined result; Git may have merged both sides' edits to the file
  automatically, or the merge resolved a conflict or edited it, and the record does not tell these
  apart or say who wrote it); which listed merged commits changed the file; and for `b`, the merged
  commit that produced the exact version the merge kept. That source is recorded only when exactly
  one merged commit produced the version, it is reachable from a later parent that has the version,
  and every merged commit is listed; otherwise it is `-2` (several produced it, such as a version
  reintroduced) or `-1` (none established). A merged commit "changed" a file when its version
  differs from each of its own parents' versions. These are facts about whole file versions: the
  commit that produced a version did not necessarily write each of its lines.
- **Bounds:** the record is at most 48 KiB of JSON. Files are left out from the end first, then
  commits; `pathsTotal` and `total` still count them all.

```json
{ "v": 1, "total": 2, "pathsTotal": 2,
  "commits": [["<git id>", "Bea Example", 1765000000, "+0100", "Fix the build", 1], …],
  "paths": [["Assets/Scripts/Player.cs", "m", [1], -1], ["ProjectSettings/EditorBuildSettings.asset", "b", [0], 0]] }
```

Email addresses are never recorded. Everything is read from Git objects; the first-parent chain,
the revisions' files and their comparisons are unchanged.

**Older imports.** Imports started before LoreHub recorded merges (their `import.json` has no
`"provenance": 1`) are continued and verified exactly as before, without `git.merged`. Their merge
revisions still have `git.parents`, so LoreHub shows them as merges whose merged commits were not
recorded, and does not guess who wrote them. To get the record for an existing history, import it
again into a new repository; nothing is reimported automatically.

The browser shows the record on the revision page, and the [MCP tools](mcp.md#merges-imported-from-git)
give it to agents.

## What stops an import (blockers)

The inventory lists them, and `import` refuses to start while any remains:

| Blocker | Way forward |
|---|---|
| A shallow clone | Unshallow a copy (`git fetch --unshallow`). |
| Git LFS objects missing locally | `git lfs fetch --all`, or `--omit-missing-lfs`. |
| Symlinks, submodules, paths that are not valid UTF-8, LFS pointers with extensions, invalid 0-byte LFS pointers | `--omit-unsupported`. |
| Two paths in one commit that differ only in letter case ([Letter case](#letter-case)) | None in the importer: the history must be rewritten, in a copy, so that no commit has both. |

With `--omit-missing-lfs` / `--omit-unsupported` those files are **left out of the revision** and
**recorded**: in `lorehub.omitted` on the revision, in the mapping, and in the `import` output.
Never as a placeholder or a pointer. The options are fixed when an import starts; a continued run
must give the same ones.

**Omissions are fixed per revision**, within the import's options: a recorded omission those
options do not allow (an LFS omission without `--omit-missing-lfs`, any other without
`--omit-unsupported`) is refused on resume, adoption and verify. Whether an LFS object is present
is looked at only when its commit is imported. If you fetch a missing object between runs,
revisions already imported keep their omission (resume and verify plan them from the record, not
from the LFS store), and the commits imported after the fetch include the file. Removing an object
after its revision was imported changes nothing either: verify compares Lore's bytes with the
pointer.

## Safety

- **The Git repository is only read.** Only plumbing commands are run (`rev-parse`, `rev-list`,
  `cat-file --batch-command`, `check-ref-format`, `config --get`), with an argument array (no
  shell), so no checkout, hook, filter, `fsmonitor`, alias, pager or network access can run. The
  environment drops every inherited `GIT_*` variable and sets `GIT_NO_REPLACE_OBJECTS`,
  `GIT_NO_LAZY_FETCH`, `GIT_OPTIONAL_LOCKS=0`, `GIT_CONFIG_NOSYSTEM`, `GIT_ATTR_NOSYSTEM`,
  `GIT_TERMINAL_PROMPT=0`, with `-c core.fsmonitor=false -c protocol.allow=never`. The tests
  check that a repository's files are byte-for-byte unchanged after reading it.
- **Git content is untrusted data.** Branch names are validated (`git check-ref-format`) before
  use; object ids are validated; each blob's bytes are checked against its id, and each LFS object
  against its SHA-256, before upload.
- **One target, empty.** The import writes only to the named repository, which must be empty at
  the start and is then advanced one revision at a time by fast-forward pushes (no force).
- **Checked before publication.** Each revision's committed tree is read back and compared with
  the Git commit (paths, sizes, executable bit, content hashes) before the branch push. Lore has
  then stored the revision, but no branch names it; on a mismatch the import stops there and
  nothing is published.
- **The state is kept apart from the source.** Before anything is written, the state directory is
  compared, as a canonical path (links resolved, also for a path that does not exist yet), with
  the path given, the working tree, the git and common git directories and the LFS store: neither
  may lie inside the other. Only `lore/` and `verify/` inside an owned state directory are ever
  deleted, and never through a link.

## State and interruption

The state directory (`--state`):

| File | Content |
|---|---|
| `import.json` | the import: id, source path, branch, pinned head, target repository and id, options (written once) |
| `commits.txt` | the pinned chain (written once) |
| `mapping.jsonl` | one line per imported commit: Git SHA, Lore revision, its Lore parent, Git parents and tree, author and committer (name, **email**, time), subject, omissions |
| `contents.jsonl` | content key (`git:<blob id>` / `lfs:<sha256>`) → Lore content hash and size, so a content is uploaded once |
| `lock` | the process using the state (import or verify): its id, host and start time |
| `lore/` | the importer's own Lore instance; recreated each run |
| `verify/` | verify's own Lore instance; removed after each check |

A new import refuses a directory that is not empty; `import.json` then marks it as the import's.
Keep one state directory per import, and do not put other files in it. Before anything in an
existing state is changed or deleted, `import.json` must be a valid manifest, and every state file
must be a plain file with a single name: a symbolic link, a hard link or anything else is refused,
so no repair or append can write outside the directory. The state is assumed private to your
account; the importer does not defend against another local user changing it during a run.

**One process at a time.** `import` and `verify` take the lock; a second one is refused. A lock is
never taken over automatically, even when its process no longer runs (the message says whether it
does). After a crash: make sure no importer or verify is running on that state, delete the `lock`
file, and run the command again. `map` and `revisions` read without the lock and change nothing.

**Records.** A line of `mapping.jsonl` or `contents.jsonl` counts only once its newline is written
(each append is synced). An interrupted append leaves an unterminated last line, even one that is
complete JSON: readers ignore it (and say so), and the next `import` cuts it off before anything
else. A complete line that is not valid JSON is damage, not an interruption: every command refuses
the state; restore the file from a copy, or start again with a new state directory and a new
target repository.

Each commit is: upload the new contents → commit the revision → push the branch → append the
mapping line (synced). To continue, **run the same `import` command again**. Ctrl-C stops after
the commit in hand; a second Ctrl-C, a crash or a power cut can leave a revision pushed whose
mapping line is missing or unterminated. The next run cuts an unterminated last line off, checks
that `commits.txt` is exactly the first-parent history of the pinned head as Git gives it (every
entry; a shallow repository is refused) and that the mapping is a gapless prefix of it, then compares the server's branch tip
with the mapping: a revision it does not know is adopted only if it carries this import's id and
the next commit's `git.commit`, sits on the last mapped revision, has exactly the metadata the
commit gives (including the omissions it records) and a tree that matches Git (it is marked
`recovered`); anything else is refused. It also checks the last mapped revision's tree against Git,
with its recorded omissions, before going on. If the Git branch has moved since the import
started, the import continues with the pinned head and says so.

## Reports on the imported history

Imported revisions are processed like any others: one job per revision under the existing
immutable job key (revision, `first-parent:<parent>` or `root`, processor version), the same
runners, limits, report contract and publication rules. There is no second scheduler. How they
get enqueued depends on how the repository is followed (docs/discovery.md):

- **Repository created through LoreHub** (enrolled at creation): discovery's first sight of it
  enqueues every revision of the branch, oldest first, `revisionsPerPass` per pass, up to
  `historyLimit` (default 1000; raise it before importing a longer history).
- **Configured target or administrator enrollment:** first sight enqueues only the head; later
  revisions as they arrive. Backfill the rest, in bounded and repeatable batches:

  ```sh
  npm run git-import -- revisions --state <dir> > revisions.txt
  npm run admin -- enqueue-revisions <server id> <repository name> --file revisions.txt --limit 50
  ```

  `enqueue-revisions` sends one ordinary enqueue request per listed revision until it has created
  `--limit` new jobs (default 50), and prints `{listed, created, existing, notRequested}`. Jobs
  that already exist (from discovery, an earlier batch or by hand) are counted, not duplicated.
  Run the same command again to continue; it stops at the first refusal and prints it.

## Limitations

- First-parent history of one branch only; merges flattened (above). Other branches, tags and
  notes are not imported.
- Into a new, empty repository only; no incremental sync of later Git commits.
- Symlinks, submodules, non-UTF-8 paths and LFS pointers with extensions are not supported here:
  blockers, or omitted.
- The source repository and its LFS store must not change during a run; LFS objects are checked
  before and after their upload, Git objects by their ids.
- Recovery is manual where the importer cannot prove what happened: a lock left by a crash, a
  damaged (not just unterminated) state file, or a server branch moved by someone else.
- A history with two paths in one commit that differ only in letter case can't be imported
  ([Letter case](#letter-case)).
- Committed bytes only: content that Git filters other than LFS (e.g. `git-crypt`) would produce at
  checkout is imported as stored.
- LoreHub's revision pages show the original message, the recorded author and committer names
  (claims, not verified accounts) and the original Git times with their offsets
  ([revision-report.md](revision-report.md), "The change view").
- One push per commit: a history of thousands of commits takes a matching number of round trips.
- LFS objects are uploaded straight from the LFS store in small batches; histories much larger
  than a game-jam repository have not been measured.
