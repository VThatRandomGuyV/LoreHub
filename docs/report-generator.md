# Semantic report generator

`lorehub-lore report --store` generates the semantic report for one Lore
revision in a separate worker process and publishes it to a report store on
disk. It is step 1 of section 15 in
[design/semantic-diff-integration.md](design/semantic-diff-integration.md)
(the approved design). The API reads the store ([report-api.md](report-api.md),
step 2), and the revision page shows it
([revision-report.md](revision-report.md), step 3).

This command makes one report by hand. With `processing` configured, LoreHub
makes them by itself: discovery finds the new revisions
([discovery.md](discovery.md)) and a runner produces their reports with the
same code ([runner.md](runner.md)); the [README](../README.md#turn-on-reports)
has a complete configuration. Opening a page never generates a report (SD-9 is
deferred).

```sh
npm run lore -- report --url lore://<host>:<port>/<repository> \
  --repository-id <32 hex> --revision <64 hex> --store <reports directory> \
  [--replace] [--max-files N] [--max-file-mib N] [--timeout-s N] [--heap-mib N]
```

- `--store` needs `--url` (not `--instance`), the repository's id and the
  revision's full hash. Short hashes and branch specifiers are refused (exit 2)
  before anything is touched. Store-only flags without `--store` are refused
  too.
- Without `--store`, the command prints the report to stdout exactly as
  before ([lore-integration.md](lore-integration.md)).
- `.lorehub-reports/` is git-ignored, for a store kept in the repository
  folder.

| Exit | Meaning |
|---|---|
| 0 | Published. The one stdout line names the file, generation id, status, file counts and duration. |
| 1 | Generation failed; nothing was published. The reason is on stderr. |
| 2 | Usage. |
| 3 | Refused before any work: the lock is held, a report exists without `--replace` (or appeared during the run), the store is untrusted, or there is too little free disk. |
| 4 | The run ended, published or not, and something needs the operator: a leftover lock or work directory, or a published report whose directory sync failed. The message and paths are on stderr. |

The stdout line `published …` is printed whenever the report was published and
stdout works, so with exit 4 it tells the two cases apart. Exit 1 is never used
after the report became visible.

## Packages

| Unit | Role |
|---|---|
| `packages/core` | Additive (SD-11): `buildCommitReport(input, handlers, { maxHandledFiles, maxFileBytes })`, `FileVersion.size()`, `read({ maxBytes })`, `ContentTooLargeError`, and `processing.code` on every outcome except `diffed`. Without options, core behaves as before. |
| `packages/lore-client` | `openRevision(target, { workDir, expectedRepositoryId, log })`, `size()` from the revision tree, the post-write size check, `RevisionOpenError`. `@lorehub/lore-client/server-url` is SDK-free (server key, URL parsing). |
| `packages/report-store` | New. The stored-report contract shared with the API: key layout, trust checks, bounded read, lock, publication, fixed messages, validation (section 7.3). Node filesystem only. |
| `apps/cli` | `report/generate.ts` (parent: store, lock, publication, cleanup), `report/produce.ts` (parent: the worker process and the envelope), `report/worker-environment.ts` (the worker's environment allow-list), `report/worker.ts` (worker), `report/protocol.ts`, `report/worker-runtime.ts`, `report/sanitize.ts`. |

The parent process never loads the Lore SDK and never parses asset bytes.
Only the worker does.

The parent is two halves (stage 1 of
[design/report-processing-pipeline.md](design/report-processing-pipeline.md)):

- **Produce** (`produceEnvelope`, `report/produce.ts`): one worker in a work
  directory the caller owns, its result read boundedly, validated, sanitized
  and checked for forbidden strings, wrapped in the envelope with the caller's
  generation. It never touches a store or a lock and never removes the work
  directory. It returns only once the worker has exited, or with
  `worker.state` `survived` (and the pid) when the worker did not exit after
  the kill; it doesn't throw once it has started a worker. A later runner
  calls this half and sends the bytes to the API.
- **Publish** (`generateReport`, `report/generate.ts`): the CLI composes the
  store checks, the key lock, the producer, publication under the lock and the
  cleanup, and behaves as before.

## Store layout

```text
<store>/
  .locks/<serverKey>-<repositoryId>-<revision>-<processorVersion>.lock
  .locks/<…same…>.lock.tmp-<generation>   a lock being created (PD-15); gone once linked
  .locks/api-publisher.json               the API that publishes here (stage 4a), if any
  .work/<generation>/                     the worker's clone, content files, report.json
  <serverKey>/<repositoryId>/<revision>/<processorVersion>.json
```

Every path segment is a pattern-checked id (`serverKey` 16 hex, repository id
32 hex, revision 64 hex, processor version decimal, generation 32 hex). The
server key is the browser's: SHA-256 of the canonical server URL, first 16 hex
characters. The store package checks this itself: every function that builds a
path, takes a lock, publishes, or checks or creates a directory refuses an
invalid key, generation id or directory with `InvalidKeyError` before it
touches the disk, whether or not the caller validated its input.

The stored file is a `lorehub.stored-report/v1` envelope: `key`,
`generation`, `processor` (`version`, `handlers`, SDK `client`), `limits`
(the profile it was generated under), `generatedAt`, `durationMs`, and the
`report` (`lorehub.commit-report/v1`).

`PROCESSOR_VERSION` (in `packages/report-store/src/key.ts`, now `11`, since unity-diff compares the build's scene list scene by scene;
the history is in [operations.md](operations.md#upgrading-the-processor-version)) must be bumped by hand when a code change could alter a report for the
same input and limits: handler behaviour, classification, report shape or outcome codes.
An installation upgrades the API and its runners together
([operations.md](operations.md#upgrading-the-processor-version)).

## Sequence

**Parent**

1. Parse and check the arguments; compute the key.
2. Open the store: create it if missing (mode 0700), refuse it if untrusted
   (below). Check `.locks`, `.work` and the key's existing directories.
3. Warn about leftover `.work` entries. They are never deleted
   automatically.
4. Refuse with less than 2 GiB free on the store's disk (`statfs`).
5. Take the key's lock, recording pid, host, start time and a new
   generation id. Since stage 4a the lock is created atomically (PD-15): the
   record is written to `<lock>.tmp-<generation>` (exclusive, 0600, fsynced)
   and hard-linked to the lock's name, so a lock file always holds a complete
   record; `link` fails with EEXIST exactly as `wx` did. A held lock is refused
   with exit 3, whether a CLI run or the API holds it (the API in turn defers on
   a CLI's lock). A stale lock (its process is gone) is reported as stale but
   never removed. A store on a file system without hard links can't take the
   lock: the run is refused and nothing is left behind.
6. An existing report without `--replace`: exit 3.
7. Create `.work/<generation>/` and fork the worker with IPC,
   `--max-old-space-size`, an allow-listed environment and its stdout and
   stderr on pipes (see "Worker process"). Start the wall-clock timer.

**Worker**

8. Bare clone into the work directory, keeping its data there instead of a
   machine-wide shared store.
9. `repositoryInfo`: the id must be `--repository-id`, else
   `identity_mismatch`. Then `revisionInfo`: the hash must resolve to itself,
   else `revision_not_found`. Nothing is listed or read before both checks.
10. List the changes; `buildCommitReport` with the budgets; try to remove the
    clone (best effort, below); write `report.json`. A failure writes
    `failure.json` with a code and exits 1. Details go to stderr only.

**Parent** (steps 11–13 are the producer; it also stops the worker and waits
for its exit, step 15)

11. Read `report.json` with the bounded read (at most 16 MiB).
12. Validate it as the API will (section 7.3): schema, key, base equal to
    the first parent, the shape of `source` and of the optional repository and
    revision fields, status `ok` or `partial`, coherent entries, well-formed
    handler output (for `uasset-diff`, also that the result's own status is the
    output's). Any problem: nothing is published. (The API instead downgrades a
    file whose handler output is malformed; `malformed` lists them.)
13. Build the stored report (diagnostic rules, below), wrap it in the
    envelope, validate the envelope, search it for forbidden strings, and check
    its size (16 MiB). This semantic envelope (`E0`) fails closed exactly as
    before graph views.
    **Graph views** (processor version 3; design/blueprint-graph-visualization.md
    section 5.4): only then are the worker's candidate views added. Each is
    rebuilt from an allow-list (`storedGraphViews` in `sanitize.ts`), validated,
    and searched for the same forbidden strings; a view that fails is left out
    (`invalid_view`, `withheld`). Views are added in report order within
    `B = max(0, min(8 MiB, maxStoredBytes − size(E0) − 64 KiB))`, stopping at the
    first that doesn't fit (`report_budget`); an entry whose section metadata
    doesn't fit gets no section, nor does any later one. The result goes through
    the same validation, forbidden check and size check; if any fails, `E0` is
    published instead (logged on the console). The worker bounds its own
    candidates the same way, so its `report.json` stays within the limit.
    Views never make a run fail.
14. Check that the lock file still holds this generation. Publish: write
    `<version>.json.tmp-<generation>` exclusively, `fsync`, check again under
    the lock that no report exists (without `--replace`), then rename. On
    Windows, a rename over a file that is open fails with `EPERM`, so it is
    retried up to 10 times, 100 ms apart. **The rename is the point of no
    return:** an error before it means nothing was published and any old
    report stays; nothing after it is reported as a failed generation. On POSIX
    the directory is then fsynced. If that fails, the new report is visible and
    the old one is gone, but a power loss could undo the rename: the generator
    prints the `published` line and a warning, and exits 4. On Windows Node
    can't sync a directory, so that step is skipped.
15. Always: stop the worker if it is alive, wait for its exit, remove the work
    directory, then release the lock if it still holds this generation. A lock
    file that can't be read at that point may still be this run's: it is left
    in place, and the run ends with exit 4 and the lock's path, like a lock
    that can't be removed. (Before stage 4a, release left such a lock without
    a message.)

SIGINT, SIGTERM and SIGHUP are handled from the lock's acquisition to its
release: while a worker runs they stop it ("Termination"); before the worker
starts they end the run without one; during publication and cleanup they are
ignored, so neither a Ctrl-C nor a closed terminal leaves the lock behind.

## Worker process

- **Environment: an allow-list.** The worker gets only `PATH`, `SystemRoot`,
  `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE` and `LANG` from the
  parent's environment (matched case-insensitively on Windows, keeping the
  parent's spelling), never `NODE_OPTIONS` (which could preload code) or
  anything else, such as tokens, Lore credentials or the API's
  configuration. Callers may add variables explicitly (`workerEnv`: the
  tests' fake-worker controls, the measurement probe's output file), never
  `NODE_OPTIONS`. **Windows exception:** libuv, under Node's
  `child_process`, adds `HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER`,
  `SYSTEMDRIVE`, `USERDOMAIN`, `USERNAME` and `WINDIR` from the parent to
  every child it starts when they are missing, and Node has no option to stop
  it (`WINDOWS_SPAWN_ADDS`). They are names and system folders, not
  credentials.
- **stdout and stderr: pipes.** The parent always drains both (see below for
  what it passes on). The worker
  never gets the parent's stderr: on Windows, a process that loaded the Lore
  SDK exits 127 when its stderr is the null device
  ([measurements, 8.2](design/report-processing-measurements.md)), which
  made `report --store … 2>NUL` (or a service manager that discards stderr)
  fail every generation. After the worker's exit the parent waits up to 2 s
  for the rest of its output, so the worker's last lines come before the
  `published` line.
- **Worker output goes only where a write can't wait on a reader (F039).**
  The parent always reads both pipes, so the worker never blocks on them. By
  default it passes the output on to its own stderr **only when that is a
  terminal or a regular file**, judged once per run from `isatty(2)` and the
  file type of fd 2, at most 32 KiB per run, and only while nothing it wrote
  earlier is still waiting (write errors ignored). When stderr is a pipe, a
  socket, the null device or anything else, **none of it is passed on**. The
  rest is dropped and counted in one line of the operator log:
  `N bytes of worker output were not shown (stderr is a pipe; worker output is
  passed on only to a terminal or a file)`, or, past the 32 KiB, `(more than
  32768 bytes in this run, or the output was not taken)`. A cut line is ended
  with a newline. Why: a pipe or socket may be full or never read, and its
  capacity is not known: the reviewer's 4 KiB pipe (`F_SETPIPE_SZ`) held the
  parent with 32 KiB. Measured with Node 22.12, a Windows process writing to a
  stdio pipe nobody reads **blocks its whole event loop** (writes there are
  synchronous; `write()` returns true and nothing is ever pending), and a
  Linux one keeps queuing and **can't exit** until the queue drains. A
  terminal can be paused by its operator, as for any program. Worker
  diagnostics no longer reach a supervisor or CI log that captures stderr
  through a pipe; the count does, and the worker's failure codes reach the
  log as before, through `failure.json`. The classification never touches
  `process.stderr`: on Windows, creating that stream queries the pipe, and the
  query waits while another process sharing the pipe is blocked writing to it.
- **The operator log is a separate, existing limitation.** The parent's own
  lines (`worker pid …`, `generation failed: …`, the leftover paths, the
  loss count) go to `log`, by default `console.error`, and `published …`
  goes to stdout. These are a few hundred bytes per run, independent of the
  worker. Like any program's output, they wait on a stdout or stderr that is
  full and never read. That was so before Stage 1 and is not changed here;
  the CLI does not add a forced exit after a bounded drain.
  On Windows, such a stderr pipe has a further effect when another process
  sharing it is blocked writing to it. A Node process then stalls on its
  first `console` use, which sets up the stderr stream, and once it starts a
  child with stdio pipes, as the generator does for its worker. Both were
  measured with probes. That is the platform, before any worker output.
- **Output callbacks can't break the lifecycle (F040).** Both callbacks are
  trusted code of the caller's, and both are synchronous where it matters:
  - `workerOutput` is called from the pipes' data listener. The producer
    limits how much it is given, not how long a call takes, so it must not
    block (a synchronous write to a pipe nobody reads would hold up the
    wall clock with everything else), and it must copy a chunk it keeps.
  - A sink that throws is not called again, and the throw never escapes the
    listener. Before the run's outcome is settled, it ends the run as a
    failure (`the worker's output could not be passed on (…); killing the
    worker`). After that, for example on the worker's last output during the
    2 s wait after its exit, the result stands and one line is logged:
    `the worker's output could not be passed on after the run had ended (…);
    the rest was dropped`. The outcome is first-come: a later event never
    changes it.
  - The sink is never called after the producer returns, even while a
    surviving worker still writes (its output is read and dropped).
  - `onWorkerStart` runs beside the worker: the wall clock, the abort signal
    and the worker's exit take effect whether or not its promise has settled.
    A throw or rejection before the outcome fails the run; a later one is
    handled (never unhandled) and changes nothing.
  - `onWorkerStart` must not block the event loop. After the producer
    returns it must not use the pid, which can be reused once the worker
    has exited, the work directory, which its owner removes then, or
    anything else of the run, nor keep handles open for it.
- **Clone removal: best effort.** `openRevision`'s `close()` never throws. On
  Windows, removing the clone right after the last Lore call races Lore's
  write to the clone's index, and keeps failing while the process lives
  ([measurements, 7](design/report-processing-measurements.md)). With a
  caller-owned work directory the worker tries once, prints
  `the temporary clone could not be removed yet (EBUSY); the work directory's
  owner removes it`, and goes on; the parent removes the whole work directory
  after the worker's exit, which works. Before this, 3 of 20 (sandbox) and
  11 of 20 (synthetic, larger clone) generations of a text-only revision
  failed with `internal_error` on Windows. Without a work directory (print
  mode), the temporary directory in the OS temp folder may be left behind; its
  path is printed on stderr.

## Limits: what is enforced, and how

| Limit | Default | Flag | Class | Enforced by | Does not bound |
|---|---|---|---|---|---|
| Wall clock | 10 min | `--timeout-s` | **Hard**, if the kill works | The parent kills the worker's process tree (Windows `taskkill /T /F`; POSIX `SIGKILL` to the worker's process group). No cooperation from the worker. | A worker that survives the kill (see "Termination"). |
| Worker JS heap | 1 GiB | `--heap-mib` | **Hard for JS** | V8 aborts the worker (`--max-old-space-size`). | Native (lorelib) allocations. |
| Files compared | 500 | `--max-files` | **Pre-check** before hydration | Core, in path order, before any `size()` or `read()` call. Over budget: `error`/`file_limit`. | The bare clone itself. |
| File size, before download | 64 MiB | `--max-file-mib` | **Pre-check** from metadata | Core asks `size()` for both sides before reading. lore-client gives the revision tree's size, and only if the tree's content hash equals the diff's. Over: `size_limit`. Missing, failing or invalid size: `size_unknown`. Nothing is read in either case. | A tree entry whose recorded size is wrong. |
| Download per report (PD-10) | 2 GiB | runner `limits.maxDownloadMiB` | **Pre-check** from metadata | Core adds both sides' sizes before reading a file; a file that doesn't fit what is left is `error`/`download_limit`, later files still run while they fit. | What is asked for, not network or disk usage. |
| File size, after download | same | | **Post-check** | lore-client checks the written file's size before reading it into memory (the file is deleted unread); core checks the length again. | The network, disk and native memory that download already used. |
| Worker report | 16 MiB | | **Check** | The worker refuses to write a larger `report.json`; the parent reads at most 16 MiB through one descriptor. | Worker memory used to build it. |
| Stored file | 16 MiB | | **Check** before publication | The serialized envelope's size. | |
| Free disk at start | 2 GiB | | **Pre-check** | `statfs` on the store. | Growth during the run. |
| Concurrency | one per key | | **Lock** | The key's lock. Different keys can run at once; the operator runs one at a time. | |
| Native memory | none | | **Open (R1)** | | lorelib allocations. Needs OS limits later. |
| Disk during a run | none | | **Open (R2)** | | The clone and temp files. |

Measured on the sandbox (Windows 11, Node 22.12): each `size()` costs one
storage open and tree load, 18–23 ms per side. 500 files would add about
20 s.

## Termination and cleanup

- **Kill.** The wall clock, SIGINT/SIGTERM/SIGHUP to the parent, or any message from
  the worker (the protocol is one-way) kills the worker's whole process tree.
  The parent then **waits for the worker's `exit`** (up to 30 s) before it
  touches the work directory.
- **Worker that will not die.** If the worker hasn't exited 30 s after the
  kill, the parent keeps the lock and the work directory (fail closed: that
  process may still use them), prints the worker's pid and both paths, lets go
  of the worker and exits 4, even while the worker is still running. The 30 s
  cover the kill command too, so one that fails or never returns changes
  nothing. Delete the lock and the work directory once the process is gone. The
  next run for that key is refused while the lock stays. Two limits:
  - The surviving worker's stdout and stderr are pipes to the parent, which
    stop being drained when the parent exits; the operator's own stderr is
    never the worker's, so a pipeline such as `… 2>&1 | tee log` ends with
    the generator process.
  - On Windows, the OS tries to kill the worker again when the parent exits
    (below). The kept lock and work directory don't depend on that working.
- **Cleanup.** After the worker's exit, the parent removes the work directory
  (`fs.rm` with up to 10 retries, linear backoff, about 5.5 s in all). If that
  fails, it prints the path and exits 4, but it still releases the lock,
  because the worker has exited.
- **Parent killed.** On Windows, the OS kills the worker when its parent
  exits, even a blocked one (seen in a probe with Node 22.12: Node's
  non-detached children die with their parent). Everywhere, a worker also
  exits when its IPC channel disconnects. On POSIX that is the only mechanism.
  That is a JavaScript callback: it fires
  while the worker's event loop is free (SDK calls are asynchronous), but not
  in the middle of synchronous work. A parent killed hard runs no cleanup: the
  lock and the work directory stay, and the next run reports them.
- **Not relied on.** No IPC message stops native work. The parent never
  assumes that a pending native call can be interrupted, only that the process
  can be killed.

Verified on Windows 11 with Node 22.12 (tests below, plus a manual run): a
worker killed in the middle of the clone, and killed with tree and file-write
calls in flight, exited within about 150 ms and its work directory was
removed, leaving no lock or work directory. Linux: see the PR report.

## Diagnostics: what is stored

Repository content may be stored: paths, asset/graph/node/pin/variable/key
names, event text, handler summaries and warnings derived from asset data, and
lore-client's templated warnings. Operational diagnostics are never stored:
Lore and filesystem error messages, exception text, server URLs, local paths.

- **Allow-list.** The stored report keeps `source.system/client/access`,
  `repository.id/name/defaultBranch` and `revision.id/number/parents/base`.
  Other fields, including the server URL and the repository URL, are dropped.
- **Fixed messages.** Every `reason` is replaced by the fixed message for its
  code (`PROCESSING_MESSAGES`). The worker prints the original reasons of
  `read_failed`, `size_unknown`, `handler_threw` and `no_content` to stderr.
- **Handler errors.** For `handler_error`, the summary becomes a fixed message
  ("The file could not be read as a supported Unreal package" for
  `uasset-diff`). The handler result's `error` text is dropped.
- **Fail closed.** The whole envelope (keys and values) is searched for the
  strings below. Any hit: nothing is published. The API repeats the search with
  its own directories before it publishes; both use
  `packages/report-store/src/forbidden.ts`.
  - **Server URLs:** the URL given, the canonical server URL and its
    `host:port`, anywhere, ignoring case. A host of one word without a port
    (`lore://lore`) is an ordinary word, so it is searched for as the host of a
    URL (`https://lore/x`, but not Godot's `res://lore/x.png`) and with Lore's
    port (`lore:41337`).
  - **Directories:** the work directory, the store, the home directory, the OS
    temp directory and LoreHub's own installation directory, each as given and
    as the real path behind any link.

  Directories are compared as paths, because game projects are full of folders
  named like a server's (#72): `/tmp` is in `Resources/TMP Settings.asset` when
  case is ignored. POSIX paths match with their letter case, Windows paths in any
  case and with either slash, and both on whole names (`/home/me` is not in
  `/home/melissa`). Then it depends on the directory:

  | Directory | Refused | Ordinary content |
  |---|---|---|
  | several names, `/home/me` | `/home/me` and anything below it, also in `-I/home/me/sdk` or `../../home/me` | where it goes on from a folder: `Assets/home/me/a.png` |
  | one name, `/config` | a path below it: `see /config/app.json` | `Assets/config/a.png`, `Button/config/Icon`, `/config` alone |
  | `/tmp` as the temp directory | what LoreHub puts there: `/tmp/lorehub…` | anything else in `/tmp`, which is the same on every machine |
  | `/root` as the home directory (LoreHub runs as root) | `/root/.ssh`, `/root/app/server.log` | Godot's node paths where its own syntax says so: `NodePath("/root/Global")`, `get_node("/root/Global")` |

  A path in quotes alone, `"/root/Global"`, can also come from an error message, so it is refused.
  This matters only when LoreHub runs as root, with `/root` as its home.

  What the search still gets wrong:
  - It refuses a neighbour whose name goes on after a `-`, `_` or `.`
    (`/home/me-laptop`), and an object path like `Button /config/Icon`, where a
    name ends in a space before a folder that is also the server's.
  - It refuses content that really holds a path below one of the directories,
    such as an import path from a developer's PC on which LoreHub also runs.
  - It does not know a directory in another system's spelling: a Linux home seen
    from Windows (`//wsl.localhost/Ubuntu/home/me`) or in Wine (`Z:/home/me`).
  - It does not find a directory of one name directly after a character that a
    name can end with: `-I/config/app.json`, `../../config/app.json`.

## Store trust

- The given store path must not be a link. It is resolved with `realpath` once.
- Every directory the generator uses below the root (`.locks`, `.work`, the
  key's directories) is checked with `lstat`: it must be a directory, not a
  link. Node reports Windows junctions as symbolic links, so junctions are
  refused too. The report path itself must be a regular file if it exists.
- **POSIX:** each of those directories must be owned by the current user and
  not group- or world-writable. Directories are created with mode 0700.
- **Windows:** owners and ACLs are not checked. Keep the store in a directory
  only your user can write (documented, not verified).
- A local attacker who can write the store can still race these checks (R4,
  accepted for the private prototype).

## Operator recovery

| Message | What to do |
|---|---|
| `refused: … being generated by process N … no longer seems to run` (exit 3) | A stale lock. Check that no generator runs for this revision, delete the lock file, run again. |
| a `.locks/<key>.lock.tmp-<generation>` file | A lock creation interrupted by a crash (PD-15). The API's recovery removes its own; one left by a CLI run is removed by hand once no generator runs for that revision. It blocks nothing. |
| `cannot make hard links … which the key lock needs` (exit 3) | Put the store on a local file system that supports hard links. |
| `warning: … work directories left from earlier runs` | Delete them once no generator runs. |
| `did not exit within 30 s of being killed` (exit 4) | Make sure that pid is gone, then delete the printed lock and work directory. |
| `cleanup incomplete` (exit 4) | Delete the printed work directory or lock. |
| `warning: the report was published, … syncing its directory to disk failed` (exit 4) | The report is in place. Check the disk, then run again with `--replace`. |
| `generation failed: identity_mismatch` | The URL's repository doesn't have that id: the name now belongs to another repository, or the id is wrong. |

## Tests

| File | Covers |
|---|---|
| `packages/core/test/budgets.test.ts` | Criterion 4: file budget and pre-read size before any `read()`; `size_unknown` for missing, failing or invalid sizes; codes match statuses. |
| `packages/lore-client/test/revision-read.test.ts` | Criterion 5: a written file over the limit is deleted and never read into memory. |
| `packages/lore-client/test/revision-close.test.ts` | Stage 1 (a): a clone that can't be removed is logged, not thrown, and `openRevision`'s own error is not hidden, even by a log that throws (F041). |
| `packages/report-store/test/store.test.ts` | Criteria 9, 10 and 13 at the store level: lock, publication, trust checks, bounded read; invalid keys, generations and directories (F027); directory sync failure (F029). |
| `packages/report-store/test/validate.test.ts` | Criterion 12 and the 7.3 rules the generator applies, including metadata and nested status (F028). |
| `apps/cli/test/report-args.test.ts` | Criterion 1; forbidden-string matching; path rule parity with the browser. |
| `apps/cli/test/report-generate.test.ts` | Criteria 6–13 with a fake worker (`test/fixtures/fake-worker.ts`): tree kill, fail-closed lock on a surviving worker, failing or hanging kill command, cleanup retries and leftovers, parent kill, locks, replacement, errors before and after the rename, diagnostics, key checks, store links. |
| `apps/cli/test/report-produce.test.ts` | Stage 1 (b)–(d): the environment allow-list (A36.1, with a `NODE_OPTIONS` preload that would mark the worker), stdout and stderr as drained pipes, a parent whose stderr is the null device, and the producer alone (envelope for the key and generation, no store or lock touched, abort, surviving worker, no throw); F039: a worker writing megabytes, or without end, with the parent's stderr (a pipe) unread or read slowly, or (POSIX) filled until it takes nothing more before the run (separate parent process): published or killed at the wall clock, the parent exits by itself, no worker byte in its stderr and the loss counted; a stderr that is a regular file gets at most 32 KiB; F040: a throwing output sink, before and after the outcome, a start hook that never settles or rejects late, no sink calls after the producer returns. Every test that starts processes kills them and waits for them to be gone before it removes their directories, also when it fails. |
| `apps/cli/test/graph-section.test.ts` | Graph views at the producer: constants shared with uasset-diff, sections that validate, E1 without views equals E0, byte-identical reruns, the budget (clamp, effective limit, prefix order, metadata drop), the final size check, the sanitizer, withheld and invalid views, the worker's own bounds; with the fake worker: `graphViews: false`, a caller's forbidden strings, forbidden semantic content still refused. |
| `apps/cli/test/report-exit.test.ts` | F026, with a real parent process and a blocked worker that survives the kill: the process exits 4 by itself and keeps the lock and work directory. One case runs the unmodified CLI with its 30 s wait. |
| `apps/cli/test/report-live.test.ts` | Live (`LOREHUB_LORE_URL`): criteria 2 and 3, budgets preventing downloads (counted with `observeLoreCalls`), kills mid-run, the real CLI with its stderr on the null device. |
