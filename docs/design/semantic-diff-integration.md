# Proposal: semantic diff reports on revision pages

Status: **Approved by the owner on 2026-12-01: SD-1–SD-8 and SD-10–SD-12.
SD-9 (HTTP-triggered generation) stays deferred.** Revised after the review of
PR #11 (F018–F025). Step 1 of section 15 (the generator) is implemented; see
section 16 and [../report-generator.md](../report-generator.md). Step 2 (the
API) is implemented; see section 17 and [../report-api.md](../report-api.md). Step 3
(the web page) is implemented; see section 18 and
[../revision-report.md](../revision-report.md).

- Code baseline: main `324420e` (PR #9), plus the browser follow-ups in PR #11.
- Decisions marked **SD-n** are requested in section 13. They are not approved
  by being written here.

**Changes since the first version (`5e9ec7f`)**

| Finding | Change | Sections |
|---|---|---|
| F018 | Reports are replaceable by an explicit command, and every stored report carries a generation id. The UI treats a lookup as per-visit data (fetched on entry, fixed during the visit, "Reload report"), not as immutable revision data. | 4, 5.6, 9.4 |
| F019 | The file budget and the size check run *before* content is read: core options plus a lazy size from the revision tree. The parent owns the work directory, kills and *waits for* the worker, then cleans up. Limits are classed as hard, pre-checks or post-checks, and native-memory and disk risks are stated as open. | 3, 5.3, 5.4, 8 |
| F020 | Report lookups resolve the name to an id with a fresh `repositoryList` (no TTL map). The page reconciles the lookup's id with the revision detail's. A test covers recreation inside the 30 s map TTL. | 4.2, 7.1, 14 |
| F021 | Bounded reads through a file descriptor; trusted store ownership; no links at any level; an aggregate response-byte budget; a global parse semaphore; byte-budgeted caches. Identity fields are never truncated. | 5.7, 7.2, 7.4, 8 |
| F022 | A validation table: unique entries, coherent kind, `contentChanged`, move and copy sources, processing and handler status. Events report the original count and the shown count. Events keep the graph id. | 6, 7.3 |
| F023 | Text diffs tell apart identical bytes, BOM changes, line-ending-only changes and final-newline changes. Myers is bounded in lines, edit distance, trace memory and wall time. | 9.5 |
| F024 | Operational diagnostics never enter a stored report: outcomes carry codes with fixed messages. Repository content and diagnostics are separated. Publication fails closed if a forbidden string appears. | 5.5, 7.5, 11 |
| F025 | The expected repository id is given up front. The lock is taken before any Lore call. The worker verifies identity before listing or reading, and the parent rechecks it before publishing. Processor version and limit profile are separate, and limits only ever produce explicit limit-coded outcomes. | 4.3, 5.2, 5.6 |

## 1. Goal and scope

Show the existing semantic diff of a revision on its revision page:

- **Report:** a per-file summary of what changed, with Blueprint and
  Blackboard change events.
- **Coverage:** clear statements where LoreHub could not, or did not, compare
  a file.
- **Text:** a basic line diff for text files.

**In scope**

- Reports produced by the **existing** report code: `loreReport` in
  `apps/cli`, which runs `openRevision` (lore-client), `buildCommitReport`
  (core) and `uassetHandler` (uasset-diff).
- Small, additive options in core and lore-client so that the limits apply
  before content is read (section 3).
- Generation only by an explicit local command, in its own process. A page
  request never generates a report.
- One read-only API endpoint, the revision page UI, and client-side text
  diffs over the existing blob endpoint.

**Out of scope**

- PostgreSQL, Drizzle, durable job queues, remote runners.
- Automatic revision discovery, authentication.
- New Unreal parser features, and any second differ.
- Any HTTP endpoint that writes or starts work (SD-9, deferred).

**Unchanged**

- The loopback-only rules and no-store responses.
- The package boundaries of `docs/design/repository-browser.md`, section 2.

The design is sized for a private, manually operated prototype on one
machine. Where a hard guarantee would need OS-level infrastructure (cgroups,
job objects, quotas), the design says so and leaves the risk open rather than
building that infrastructure now.

## 2. What exists today

| Piece | Where | Relevant behaviour |
|---|---|---|
| `CommitReport` v1 | `packages/core/src/index.ts` | Repository id, revision, parents, `base`, files sorted by path with `kind`, `previousPath`, `contentChanged`, `before`/`after`, `processing` (`diffed`, `skipped`, `unsupported`, `error`) and the handler output. Free-text `reason`s include exception messages (`could not read the previous version: ${message}`). |
| `processChange` | core | Picks the handler by path, **then reads both versions whole** (`before.read()`, `after.read()`), then calls the handler. A wrapper around a handler therefore runs only after content is in memory (F019). |
| `openRevision` | `packages/lore-client/src/revision.ts` | Makes its own `mkdtemp` directory, a temporary bare clone inside it, `close()` removes it. `read()` writes the content with `fileWrite` and reads the file whole. No size is known before the write. |
| `classify` | `packages/lore-client/src/classify.ts` | `added`/`removed` always have `contentChanged: true`. `moved`/`copied` always have a source path. `modified` can have `contentChanged: false`. |
| `withRevisionTree` + `treeResolve`/`treeNodeInfo` | `packages/lore-client/src/tree.ts`, `sdk.ts` | Give a file's size before reading. The blob endpoint already refuses oversized files this way. The same `LoreSession` class backs `openRevision`. |
| `uassetHandler` / `DiffResult` | `packages/uasset-diff` | Typed events (`events.ts`) with `text`. `graph` is `{ id, name }`. `error` is a message from decoding bytes. |
| Name→id map | `LoreBrowser.idFor` | Cached per server for `repositoryMapTtlMs` (30 s). `repositories()` refreshes it. |
| `decodeText` | `apps/web/src/lib/text.ts` | `TextDecoder` with the default `ignoreBOM: false`, which strips a UTF-8 BOM silently (F023). |
| Identity registry | `apps/web/src/lib/identity.ts` | Every response's repository id is checked against the tab's first id. A mismatch replaces every view of the repository. |

## 3. Architecture

```text
operator ──▶ npm run lore -- report … --store <dir>
               parent process (no SDK): args, store checks, lock, work dir, publication
               │  fork (IPC), --max-old-space-size
               └─▶ worker process: openRevision({ workDir, size checks }) + buildCommitReport({ budgets })
                                  └──▶ Lore server (temporary bare clone in the work dir)
                                  │ writes report.json into the work dir, exits
               parent: kill/wait, bounded read, validate, sanitize check, envelope, atomic rename
                                  ▼
                 <reportsDir>/<serverKey>/<repositoryId>/<revision>/<processorVersion>.json
                                  │ read only
Browser ──/api──▶ apps/api ─ reports.ts: fresh id, bounded fd read, validate, project, budget
   └── text diffs: two existing /blob reads, diffed in the browser
```

| Unit | Change (additive) | May import | Must not import |
|---|---|---|---|
| `packages/core` | `buildCommitReport(input, handlers, options?)`: `maxHandledFiles`, `maxFileBytes`. `FileVersion.size?()`. `processing.code` (section 5.5). Existing behaviour without options is unchanged. | nothing new | a VCS, a parser |
| `packages/uasset-diff` | none | | |
| `packages/lore-client` | `openRevision(target, { workDir, expectedRepositoryId })`. `FileVersion.size()` from the revision tree. A post-write size check in `read()`. | (as today) | |
| `apps/cli` | `report --store`: parent and worker, store, publication (section 5). | core, lore-client, uasset-diff (as today) | apps/api |
| `packages/api-types` | `ReportLookup` and related types (section 6). | nothing | |
| `apps/api` | `reports.ts`, a route, configuration (`reportsDir`, report limits). The fresh id resolution uses the existing `LoreBrowser.repositories()`. | api-types, lore-client, core (types). **SD-6:** `@lorehub/uasset-diff` type-only. | uasset-diff at runtime, the SDK, apps/cli |
| `apps/web` | Report panel, file summaries, events, `lib/textdiff.ts`. | api-types | anything else |

The API never parses binary assets and never runs a handler. The differ stays
independent of Lore and UI. The API's clones and data-directory lock are
untouched, because generation uses its own clone in another process.

## 4. Identity

### 4.1 Report key and generation

```
key        = (serverKey, repositoryId, revision, processorVersion)
generation = random 128-bit id, assigned by the parent at publication
```

- **`serverKey`**: `serverKey(canonicalServerUrl(url))`. The API computes it
  from the configured server's URL. Pointing a server id at another URL makes
  its old reports unmatched.
- **`repositoryId`**: the Lore repository id (32 hex), given by the operator
  and verified on the clone (section 4.3). Never the name.
- **`revision`**: the full 64-hex hash (SD-2). The hash fixes the parents, so
  the base is not part of the key. The base is still checked (section 7.3).
- **`processorVersion`**: a decimal constant in the generator. It is bumped
  when code changes could alter a report for the same input and limit profile:
  handler behaviour, classification, report shape or outcome codes (SD-8).
- **`generation`**: identifies one stored file. Replacing a report (section
  5.6) gives it a new generation. The API's cache and every response carry it,
  so "which report am I looking at" is always answerable (F018).

### 4.2 Lookup identity (F020)

- **Fresh resolution.** A lookup resolves the repository name through a fresh
  `repositoryList` (`LoreBrowser.repositories(server)`), never through the
  30-second map. Within the TTL, a repository recreated under the same name
  would otherwise still map to its old id, and that old id's report would be
  served under the new repository. This is one listing call per lookup,
  through the existing limiter. Lookups happen once per revision-page visit
  (section 9.4).
- **Exact key.** The report file is found by the freshly resolved id. The
  stored report's own `repository.id` must equal it (section 7.3).
- **Reconciliation in the browser.** The lookup's `repositoryId` is checked by
  the tab's identity registry, like every response. The revision page also
  requires `lookup.repositoryId === revisionDetail.repositoryId`, because
  `/revisions/{rev}` is still served through the TTL map and a clone.
  - **They differ:** the registry records a conflict (or has one already), and
    `RepoGuard` replaces the page. No report is shown next to the other
    repository's changed paths.
  - **The registry has no id yet** (the report lookup is the tab's first
    response): the explicit equality check is what catches the race.

### 4.3 Generation identity and ordering (F025)

Identity is fixed before any expensive work and verified twice:

1. **Up front.** The operator passes `--repository-id <32 hex>` with
   `--store` (SD-12). The web page's "how to generate" text fills it in from
   the id the page shows. The full key is therefore known before any Lore call,
   and the lock (section 5.2) can be keyed by it.
2. **In the worker, before listing or reading.** Right after the clone,
   `session.repository().id` must equal the expected id, and
   `session.revision(hash)` must return that hash. Otherwise the worker stops
   with `identity_mismatch` or `revision_not_found`. No changes are listed and
   no content is read.
3. **In the parent, before publication.** The worker's report must have
   `repository.id`, `revision.id` and `base === parents[0] ?? null` matching
   the key. Otherwise nothing is published.

## 5. Generating reports

### 5.1 Command

```sh
npm run lore -- report --url lore://<host>:<port>/<repository> \
  --repository-id <32 hex> --revision <64 hex> --store <reports directory> \
  [--replace] [--max-file-mib N] [--max-files N] [--timeout-s N] [--heap-mib N]
```

- **`--store` requires** `--repository-id` and a full hash, and refuses
  `--instance`. Stored reports must come from a server whose key the API can
  compute.
- **Without `--store`**, the command prints to stdout exactly as today.
- **Exit codes:**
  - `0` published;
  - `1` generation failed (nothing published);
  - `2` usage;
  - `3` refused: lock held, report exists without `--replace`, or the store is
    untrusted;
  - `4` published or failed, but cleanup is incomplete (the leftover work
    directory is printed).

### 5.2 Sequence

**Parent** (no SDK import):

1. Validate the arguments and compute the key. Check the store (section
   5.7).
2. **Lock before any Lore call.** Create
   `<reportsDir>/.locks/<serverKey>-<repositoryId>-<revision>-<processorVersion>.lock`
   with `wx`. It records the parent's pid, start time and generation id. A held
   lock exits 3. A stale lock (its pid no longer running) is *reported, not
   removed*: the operator deletes it, as with the browser's data-directory
   lock (D016).
3. If the report exists and `--replace` was not given, release the lock and
   exit 3, before any heavy work.
4. Create a work directory `<reportsDir>/.work/<generation>/` (section 5.3).
5. Fork the worker with IPC, `--max-old-space-size`, the work directory, the
   key and the limits. Start the wall-clock timer.

**Worker:**

6. `openRevision(target, { workDir, expectedRepositoryId })`: a bare clone
   into `workDir`, then the identity checks of section 4.3 step 2.
7. `buildCommitReport(changes, [uassetHandler], { maxHandledFiles, maxFileBytes })`
   (section 5.4).
8. Write `workDir/report.json` and exit 0. Errors are written as
   `workDir/failure.json` with a code from section 5.5, and the worker exits 1.
   The worker also exits as soon as its IPC channel disconnects, so it never
   outlives a parent that was killed.

**Parent:**

9. Wait for the worker's `exit` (section 5.3). Read `report.json` with the
   bounded read of section 7.2 (at most `maxStoredBytes`).
10. Validate it as the API would (section 7.3), plus the key, and status `ok`
    or `partial`.
11. Apply the diagnostic rules (section 5.5). Then search the serialized
    report for forbidden strings: the server URL, the work directory, the home
    directory, the OS temp directory. Any hit means nothing is published (exit
    1).
12. **Publish.** Wrap the report in the envelope (section 5.8). Write it to
    `<final dir>/<processorVersion>.json.tmp-<generation>` and `fsync`.
    - **Check under the lock.** Without `--replace`, the target must still be
      absent. The per-key lock is what makes this check safe against other
      generators: rename itself replaces an existing file on both platforms
      (libuv uses `MOVEFILE_REPLACE_EXISTING` on Windows).
    - **Rename** the temporary file onto the target. On `EPERM` or `EBUSY`,
      retry up to 10 times, 100 ms apart. On Windows, a rename over a file
      that any process has open fails with `EPERM`: Node doesn't open files
      for shared deletion (checked with Node 22.12 on Windows 11). The API
      holds a report open only for one bounded read (section 7.2), so a short
      retry is enough. If it still fails, the temporary file is removed and
      the old report, if any, stays. On POSIX, a reader with the old file open
      keeps reading the old content.
13. **Finally, always:** stop the worker if it is alive, wait for its exit,
    remove the work directory, and remove the lock *only if it still holds this
    generation id*.

### 5.3 Process ownership, termination and cleanup (F019)

- **The parent owns the work directory.** It creates it, passes it to the
  worker, and removes it.
  - `openRevision` gains a `workDir` option. With it, `openRevision` makes no
    `mkdtemp` of its own, and `close()` removes only what it created inside.
  - The work directory lives under `<reportsDir>/.work/`, so leftovers are
    found in one known place and are never served (the API reads only the
    pattern-checked key path).
- **Termination.** On the wall-clock limit, SIGINT/SIGTERM to the parent, or
  a worker IPC protocol error, the parent kills the worker's whole process
  tree:
  - **Windows:** `taskkill /PID <pid> /T /F`.
  - **POSIX:** the worker is spawned as a process-group leader (`detached`) and
    killed with `process.kill(-pid, "SIGKILL")`.
- **Waiting.** The parent then waits for the worker's `exit` event, up to
  30 s. A native call can't be interrupted, but process exit releases its
  memory and file handles (to be verified, risk R5).
- **Cleanup.** Only after exit does the parent remove the work directory,
  with `fs.rm` and `maxRetries` for Windows file-handle lag.
  - If the worker doesn't exit within 30 s, or removal fails, the parent
    prints the leftover path, releases the lock and exits 4.
  - The next run warns about leftover `.work` entries but doesn't delete them
    automatically: a still-running orphan could own them.

### 5.4 Limits: what is hard and what is a check (F019)

The file budget and the size check run before content is read, in core's
`processChange`. Both are additive options; without them core behaves as
today.

| Order in `processChange` | Step | Outcome when hit |
|---|---|---|
| 1 | Kind added/removed, or content unchanged → `skipped` | as today |
| 2 | No handler accepts the path → `unsupported` | as today |
| 3 | **File budget:** this is file number `maxHandledFiles + 1` that a handler would compare | `error`, code `file_limit`; nothing read |
| 4 | **Pre-read size:** `before.size()` / `after.size()` (lore-client: the tree entry's size at the base and at the revision) is over `maxFileBytes` | `error`, code `size_limit`; nothing read |
| 5 | `read()`: `fileWrite` to the work directory, then a **post-write check** of the written size before reading it into memory | over: `error`, code `size_limit`; the file is deleted, nothing read into memory |
| 6 | Handler | as today |

Limit classes:

| Limit | Class | What it bounds | What it does not bound |
|---|---|---|---|
| Wall clock (default 10 min) | **Hard**: the process tree is killed | total time | |
| Worker JS heap (default 1 GiB) | **Hard for JS**: V8 aborts the worker | JS heap | native allocations by lorelib |
| Files compared (default 500) | **Pre-check**, before hydration | number of downloads and parses | the bare clone's own size |
| File size, pre-read (default 64 MiB) | **Pre-check** from tree metadata, before download | per-file download, disk and memory, when the tree size is right | a tree entry whose size is wrong |
| File size, post-write | **Post-check**, after download | memory (the file is never read into the heap) | network, disk and native memory already used by that download |
| Stored report (default 16 MiB) | **Check** at the parent before publication | store and API input | worker memory used to build it |
| Native memory | **None** in-process | | lorelib allocations; needs OS limits (job object, cgroup) in a later deployment |
| Disk | **None** in-process; a free-space pre-check (`fs.statfs`) refuses to start below 2 GiB free | starting on a nearly full disk | growth of the bare clone and temporary files during the run |

### 5.5 Diagnostics: content versus operational text (F024)

Two kinds of text are kept apart:

- **Repository-authored content** may be stored and shown, as text, through
  `visibleName`/`visibleMessage`:
  - paths and previous paths;
  - asset, graph, node, pin, variable and key names;
  - event `text` and handler `summary`/`warnings` derived from asset data;
  - lore-client's report warnings (fixed templates plus a path or hash).
- **Operational diagnostics** are never stored:
  - Lore error messages and codes;
  - filesystem and exception messages, stacks;
  - server URLs, local paths, process details.

  The worker writes them to the generator's stderr (the operator's console)
  and nowhere else.

The mechanism is codes, not string substitution:

- **Core sets `processing.code`** on every outcome that isn't `diffed`. These
  codes are generic, not Lore-specific:

  | Group | Codes |
  |---|---|
  | `skipped` | `added`, `removed`, `unchanged` |
  | `unsupported` | `no_handler`, `handler_unsupported` |
  | `error` | `no_content`, `read_failed`, `file_limit`, `size_limit`, `handler_threw`, `handler_error` |

- **The generator replaces every `reason`** with the fixed English message for
  its code. Today's reasons carry exception text, and those exceptions are
  printed to stderr instead.
- **`handler_error`.** For the uasset differ, the stored summary becomes the
  fixed message "The file could not be read as a supported Unreal package".
  `DiffResult.error` is dropped. It comes from decoding bytes, not from the
  environment, but it is free text and isn't needed to show the outcome.
- **Fail closed (section 5.2, step 11).** The forbidden-string check is a
  last line of defence. Publication fails rather than substituting.
- **The API never echoes stored free text it didn't project** (section 7.5).

### 5.6 Replacement, processor versions and limit profiles (F018, F025)

- **One current report per key.** `--replace` publishes a new generation
  atomically. The old file is gone. There is no history.
  - Typical uses: after a transient `read_failed`, or with higher limits after
    `file_limit` or `size_limit` outcomes.
  - Without `--replace`, an existing report is never overwritten.
- **Processor version versus limit profile.**
  - `processorVersion` is about code: same input + same code = same outcome
    for every file not stopped by a limit.
  - The limit profile (`maxHandledFiles`, `maxFileBytes`, wall clock, heap) is
    *not* part of the key. It is recorded in the envelope, because limits can
    change a report in only two explicit ways:
    - files stopped by a limit carry `file_limit` or `size_limit` instead of a
      comparison;
    - wall clock, heap and stored-size limits publish nothing at all.

  So two reports for the same key that differ because of limits differ only
  in limit-coded files, which the UI labels, plus the envelope's profile.
  Nothing silently changes meaning.
- **Bump rule.** A code change that changes outcomes or adds an outcome code
  bumps `processorVersion`. Old reports then show as "from another version"
  (section 9.1) until regenerated.
- **The frontend never assumes a report is immutable** (section 9.4). A
  replacement is seen on the next visit or on "Reload report".

### 5.7 Store layout and ownership (F021)

```text
<reportsDir>/
  .locks/<key>.lock
  .work/<generation>/                     worker clone, content files, report.json
  <serverKey>/<repositoryId>/<revision>/<processorVersion>.json
```

| Segment | Pattern |
|---|---|
| `serverKey` | `^[0-9a-f]{16}$` |
| `repositoryId` | `^[0-9a-f]{32}$` |
| `revision` | `^[0-9a-f]{64}$` |
| `processorVersion` | `^[1-9][0-9]{0,5}$` |

No other string ever becomes part of a path.

- **Location.** `reportsDir` defaults to `.lorehub-reports/` next to the API
  configuration file and is git-ignored. It is resolved with `realpath` once,
  at generator start and at API startup.
- **Ownership (trust model).** The store is written only by the generator,
  running as the same OS user as the API.
  - **POSIX:** both refuse a store whose root, or any directory below it, is a
    link, isn't owned by the current user, or is group- or world-writable. The
    generator creates directories with mode `0700`.
  - **Windows:** ownership and ACLs are not checked; the store must be under a
    directory only that user can write. This is documented, not verified.
- **No links anywhere below the root.** Every path component is `lstat`ed:
  - it must be a directory (or the final regular file);
  - Node reports Windows junctions as symbolic links (checked with Node 22.12
    on Windows 11), so they are refused too;
  - a link gives `invalid` with reason `store_link` in the API, and exit 3 in
    the generator.
- **What the trust model doesn't cover.** A local attacker who can write the
  store can still race the path checks. This proposal doesn't defend against
  that.

### 5.8 Stored file

```jsonc
{
  "schema": "lorehub.stored-report/v1",
  "key": { "server": "<16 hex>", "repositoryId": "<32 hex>", "revision": "<64 hex>", "processorVersion": "1" },
  "generation": "<32 hex>",
  "processor": { "version": "1", "handlers": ["uasset-diff"], "client": "@lore-vcs/sdk 0.14.0" },
  "limits": { "maxHandledFiles": 500, "maxFileBytes": 67108864, "timeoutMs": 600000, "heapMiB": 1024 },
  "generatedAt": 1796183137576,
  "durationMs": 8123,
  "report": { "schema": "lorehub.commit-report/v1", "...": "source.server and repository.url removed; reasons replaced per 5.5" }
}
```

The `CommitReport` stays `lorehub.commit-report/v1`, with
`processing.code` as an additive optional field (SD-11).

## 6. API contract

| Method and path | Response | Lore calls | Errors |
|---|---|---|---|
| `GET /api/repos/{server}/{repo}/revisions/{rev}/report` | `ReportLookup` | one `repositoryList` (fresh) | `bad_request`, `unknown_server`, `repository_not_found`, `busy` (Lore limiter **or** report-read queue full), `timeout`, `lore_unavailable`, `lore_error` |

Headers are as everywhere else: `no-store`, loopback checks, no body. "No
report" and "unusable report" are normal states, answered 200.

```ts
export type ProcessingStatus = "diffed" | "skipped" | "unsupported" | "error";
export type ProcessingCode =
  | "added" | "removed" | "unchanged" | "no_handler" | "handler_unsupported"
  | "no_content" | "read_failed" | "file_limit" | "size_limit" | "handler_threw" | "handler_error"
  | "malformed_output";            // set by the API (7.3) when stored handler output fails validation

export type InvalidReason =
  | "too_large" | "not_regular_file" | "store_link" | "store_untrusted" | "changed_while_reading"
  | "malformed_json" | "wrong_schema" | "key_mismatch" | "baseline_mismatch" | "status_not_storable"
  | "inconsistent_entries" | "too_large_to_show" | "unreadable";

export type ReportLookup =
  | { state: "available"; repositoryId: string; revision: string; report: RevisionReport }
  | { state: "missing"; repositoryId: string; revision: string; otherProcessorVersions: string[] }
  | { state: "invalid"; repositoryId: string; revision: string; reason: InvalidReason };

export interface RevisionReport {
  generation: string;                       // 32 hex; changes when the report is replaced
  base: string | null;
  processor: { version: string; handlers: string[]; generatedAt: number; durationMs: number };
  limits: { maxHandledFiles: number; maxFileBytes: number };
  status: "ok" | "partial";
  warnings: string[];                       // repository content (5.5); display-truncated
  coverage: { diffed: number; partial: number; skipped: number; unsupported: number; error: number; limited: number };
  files: ReportFile[];                      // sorted by path; every stored file is present (never dropped)
  /** True when events, summaries or display strings were cut to the response budget (8). */
  limited: boolean;
}

export interface ReportFile {
  path: string;                             // identity: never truncated
  previousPath?: string;                    // identity: never truncated
  kind: ChangeKind;
  contentChanged: boolean;
  processing: ProcessingStatus;
  code: ProcessingCode | null;              // null only for diffed; the UI words outcomes by code
  handler: string | null;
  semantic: SemanticDiff | null;
}

export interface SemanticDiff {
  status: "ok" | "partial" | "unsupported" | "error";
  assetClass: string | null;
  summary: string[];
  warnings: string[];
  events: SemanticEvent[];
  /** Events in the stored report for this file (the differ's count). */
  eventCount: number;
  /** events.length; less than eventCount when the response budget cut them. */
  eventsShown: number;
  identical: boolean | null;
}

export interface SemanticEvent {
  op: string;
  kind: string;
  name: string;                             // display: may be truncated
  graph: { id: string; name: string } | null; // id groups (identity: never truncated), name labels
  text: string;                             // display: may be truncated
}
```

Projected out: `source`, URLs, content ids, raw property values, snapshot
details, and the free-text `reason`. The UI words each outcome from its
`code`.

## 7. Lookup and validation (API)

### 7.1 Order

1. Validate the parameters. Resolve the id with a fresh `repositoryList`
   (section 4.2).
2. Check the store's root and path components (section 5.7). If there is no
   report file: `missing`, plus `otherProcessorVersions` from the revision
   directory (names matching the version pattern only).
3. Read it boundedly (section 7.2). Look in the cache by
   `(key, dev, ino, size, mtimeMs)` from `fstat`. On a miss: parse, validate
   (section 7.3), project (section 7.4), and cache it (section 8).
4. Answer. Detail of any `invalid` goes to the server log only.

### 7.2 Bounded read (F021)

1. `lstat` the final path: a regular file, not a link.
2. `open` with `O_RDONLY | O_NOFOLLOW` where the platform defines
   `O_NOFOLLOW` (POSIX). On Windows the `lstat` and the trust model stand in
   for it.
3. `fstat` the descriptor. `dev`/`ino` must equal the `lstat`'s, or the file
   was replaced in between: retry once, then `changed_while_reading`. It must
   be a regular file of at most `maxStoredBytes`.
4. Read through the descriptor into a buffer of `size + 1` bytes until EOF.
   Reading more than `size` bytes, or more than the limit, gives
   `changed_while_reading` or `too_large`. The file is never read by path
   (`readFile`).
5. Close the descriptor in `finally`.

The generator reads `report.json` with the same function.

### 7.3 Validation (F022)

Two levels of failure:

- **Whole report `invalid`:** structure or identity can't be trusted.
- **One file downgraded:** only that file's handler output is bad. It becomes
  `error`/`malformed_output` and the report `partial`.

**Envelope and report**

| Rule | On failure |
|---|---|
| `schema` is `lorehub.stored-report/v1`; `key` equals the lookup key exactly; `processor.version` equals `key.processorVersion`; `generation` is 32 hex | `wrong_schema` / `key_mismatch` |
| `report.schema` is `lorehub.commit-report/v1` | `wrong_schema` |
| `report.repository.id`, `report.revision.id` equal the key | `key_mismatch` |
| `parents` is a list of 0–2 full hashes, no duplicates; `base === parents[0] ?? null` | `baseline_mismatch` |
| `status` is `ok` or `partial`, and is `partial` if any file is `error`, `malformed_output` or handler `partial` | `status_not_storable` / `inconsistent_entries` |

**Files**

| Rule | On failure |
|---|---|
| `files` sorted by path. `path` and `previousPath` are valid repository paths (browser path rules) of at most 4,096 UTF-8 bytes. | `inconsistent_entries` |
| No two entries with the same `(kind, path, previousPath)`. No two non-removed entries with the same `path`. No two removed entries with the same `path`. A removed and a non-removed entry may share a path (file↔directory replacement). | `inconsistent_entries` |
| `added`: `contentChanged` true, no `previousPath`, `after` only. `removed`: `contentChanged` true, no `previousPath`, `before` only. `modified`: no `previousPath`, both sides. `moved`/`copied`: `previousPath` present and ≠ `path`, both sides. Matches `classify` (section 2). | `inconsistent_entries` |
| `processing` coherent with `kind`: `skipped` only with code `added`/`removed` for those kinds, or `unchanged` with `contentChanged: false`. `diffed` only with `contentChanged: true`, a `handler` and output status `ok`/`partial`. `unsupported`: `no_handler` without handler output, or `handler_unsupported` with output status `unsupported`. `error`: one of the error codes. Output only where the code implies a handler ran. | `inconsistent_entries` |
| `code` present and in the enumeration (SD-11) | `inconsistent_entries` |

**Handler output, per file (uasset-diff)**

The output is downgraded to `malformed_output` when any of these fail:

- `result.changes` is an array;
- every event has string `op`/`kind`/`name`/`text`;
- `graph` is absent, or `{ id: string ≤ 128 chars, name: string }`;
- `summary` and `warnings` are string arrays.

Unknown `op` or `kind` values are kept: they are shown by their `text`.

### 7.4 Projection and the response budget (F021, F022)

The response is built against a byte budget (`maxResponseBytes`, default
4 MiB, counted as UTF-8 of the serialized JSON while building):

1. **The identity part first:** every file entry's path, previous path, kind,
   status, code, handler, counts and `eventCount`, and every graph id.
   - It is never truncated.
   - If it alone exceeds half the budget, the lookup is `invalid` with reason
     `too_large_to_show`. Identity is not cut to make it fit.
2. **Display data** fills the rest, file by file in path order:
   - summaries, warnings and events, up to 1,000 events per file;
   - each display string (`name`, `text`, summary or warning lines) cut to
     2,000 characters with `…`;
   - when the budget runs out, later files get no events (`eventsShown: 0`,
     `eventCount` kept);
   - `limited: true` whenever anything was cut.

### 7.5 What the API returns as text

- **Stored repository content:** only the projected fields above.
- **Its own conditions:** fixed `InvalidReason` codes. The UI owns the
  wording.
- **Never:** filesystem errors, parse errors or stored free text outside the
  projection. Those go to the server log.

## 8. Limits and budgets (provisional, SD-10)

| Where | Limit | Default | Kind |
|---|---|---|---|
| Generator | wall clock / worker heap | 10 min / 1 GiB | hard (kill) / hard for JS |
| Generator | files compared / file size | 500 / 64 MiB | pre-checks before reading (section 5.4) |
| Generator | stored file | 16 MiB (`maxStoredBytes`) | check before publication |
| Generator | free disk at start | 2 GiB | pre-check |
| Generator | concurrency | one per key (lock); the operator runs one at a time | lock |
| API | stored file read | 16 MiB (`maxStoredBytes`) | hard: bounded descriptor read |
| API | reads and parses across all keys | 1 at a time, 4 waiting, then `busy` (503, `Retry-After: 1`); single-flight per key | hard |
| API | transient memory of one parse | ≈ 16 MiB buffer + parsed object (estimate ≤ 10×) | bounded by the size limit × concurrency 1; to be measured |
| API | projection cache | 32 MiB of serialized projections, LRU, entries ≤ `maxResponseBytes` | hard (byte-accounted) |
| API | response | 4 MiB (`maxResponseBytes`); 1,000 events per file; 2,000 characters per display string | hard (budgeted build) |
| Browser | report data | per visit only (section 9.4): at most the reports of mounted pages | |
| Browser | events rendered at first | 200 per file, then "Show all" | |
| Browser | text diff | section 9.5 | hard (abort) for bytes, lines, edits and search memory; time is a budget the diff checks itself (section 18) |

## 9. UI behaviour (revision page)

The existing page stays: message, metadata, warnings, and changed paths
grouped by kind. The report adds a panel, an inline summary per changed path
and expandable details. Changed paths never wait for the report.

### 9.1 Report panel

| State | Shown |
|---|---|
| Loading | "Looking for a semantic report…" in the panel only. |
| `available` | "Semantic report · processor v1 · generated <time> · <first 8 of generation>", the coverage line, report warnings, and a "Reload report" button. If any file is limit-coded: "N files were not compared because of this report's limits (500 files, 64 MiB per file)". A partial badge explains that a short list is not proof that nothing changed. |
| `missing` | "No semantic report for this revision", plus "a report from processor version X exists" if any. "How to generate one" shows the command with server id, repository name, `--repository-id` and hash filled in, and the Lore URL and reports directory as placeholders. "Check again" button. |
| `invalid` | Amber note with the wording for the `InvalidReason`. Changed paths are shown without summaries. |
| API error | The existing `ErrorView` inside the panel. |
| Identity conflict, or `lookup.repositoryId ≠ revisionDetail.repositoryId` | `RepoGuard` conflict view (section 4.2). |
| `report.base ≠ revisionDetail.base` | Treated as `invalid`: "The report compared against a different revision". |

### 9.2 Per-file summary (worded by code, never by free text)

| Entry | Text |
|---|---|
| `diffed`, handler `ok`, `eventCount` > 0 | "N changes" (expandable). |
| `diffed`, `ok`, 0 events, `identical: false` | "No semantic changes (bytes differ in data LoreHub does not compare)". |
| `diffed`, `ok`, 0 events, `identical: true` | "No changes". |
| `diffed`, handler `partial` | "Partial: N changes found; some data could not be decoded" plus warnings. Never "no changes". |
| `no_handler` | "Not compared: no semantic diff for this file type" (text diff offered if text). |
| `handler_unsupported` | "Not supported: <assetClass>" plus whether the bytes differ. Since #77: "Not compared:" and the typed reason ([revision-report.md](../revision-report.md#why-a-file-is-not-supported)). |
| `file_limit` / `size_limit` | "Not compared: over this report's file limit" / "… larger than this report's size limit". Never "Failed". |
| `read_failed` / `no_content` | "Not compared: the content could not be read when the report was made". |
| `handler_threw` / `handler_error` / `malformed_output` | "Failed: the file could not be read as a supported Unreal package" / "… the stored result is malformed". |
| `added` / `removed` | "Added" / "Removed", with a link to the file at the revision or the base. |
| `unchanged` with kind moved/copied | "Moved (or copied) from <previousPath>, content unchanged". |
| No report entry | "Not in the report". Report entries that match no changed path are listed in a warning, never merged (match key `(kind, path, previousPath)`). |

### 9.3 Semantic events

- **Grouping and order.** Events keep the differ's order and are grouped for
  reading only, by kind. Graph groups are keyed by `graph.id` and labelled
  with `graph.name`: two graphs with the same name stay separate, and a
  repeated name is labelled with a short id (F022).
  - **Blueprint:**
    - "Class": `blueprint`, `interface`, `asset`, `default`, `property`;
    - "Variables";
    - "Components";
    - one group per graph.
  - **Blackboard:** "Keys", then "Properties".
  - **Unknown kinds:** "Other changes".
- **Op markers.** Text markers (`+`, `−`, `→`, `~`) per `op`, so the meaning
  doesn't rely on colour.
- **Text only.** Everything is rendered as text through
  `visibleName`/`visibleMessage`.
- **Limits.** "Showing 200 of N" with "Show all". When
  `eventsShown < eventCount`: "The page received N of M events; the stored
  report has M".

### 9.4 Caching and refresh (F018)

- **Per-visit lookups.** A report lookup is mutable data. It can appear, be
  replaced or turn invalid. It is cached like branch lists:
  - key `["repo", server, repo, "live", "report", rev, visit]`;
  - `staleTime: Infinity` within the visit, `gcTime: 0`;
  - fetched on every entry to the revision page, back and forward included;
  - fixed while the page is open, with no polling;
  - refetched only by "Reload report" or "Check again".
- **Start-over** drops it with the rest of the repository (`["repo", server,
  repo]`).
- **Generation id on screen.** The page shows the report's generation id, so
  a replacement is visible as a different id after reload.
- **Text diffs** use the existing immutable blob queries. They don't depend on
  the report.

### 9.5 Text diffs (F023)

- **When offered.** On demand ("Show text diff"), for `modified` files and for
  `moved`/`copied` files with changed content, when the base isn't null.
- **Data.** Two existing blob queries: `(base, previousPath ?? path)` and
  `(rev, path)`. Only the opened file's two blobs are fetched.

Pipeline, in `apps/web/src/lib/textdiff.ts` (pure, unit-tested):

1. **Bytes.** If the two sides are byte-identical: "Identical bytes" and no
   diff. A modified file normally differs, but the case is explicit.
2. **BOM.** A leading UTF-8 BOM (`EF BB BF`) is detected and removed on each
   side, and its presence recorded. The text is then decoded with
   `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`; the default
   `decodeText` would strip the BOM silently. A NUL byte or invalid UTF-8
   gives "Binary file; no text diff". UTF-16 BOMs fall here.
3. **Lines with their terminators.** Each line is `{ text, eol }`, with `eol`
   one of `"\n"`, `"\r\n"`, `"\r"` or `""`. Only the last line can have `""`,
   which means no final newline.
4. **The diff runs on `text` only**, so terminators never become changes in
   the hunks. Non-content differences are reported separately, above the
   hunks:
   - **BOM:** "Byte order mark added" / "removed".
   - **Line endings:** for lines matched as equal, a differing `eol` (other
     than the final-newline case) is counted: "Line endings changed on N lines
     (CRLF → LF)", or "(mixed)", with up to 5 example line numbers.
   - **Final newline:** a final-newline difference is shown on the last line
     pair as git does, with "\ No newline at end of file" on the side lacking
     it, and is counted as a change.
   - **Only non-content differences:** "No changes to the text: only line
     endings / the final newline / the byte order mark changed".
5. **Bounded Myers diff:**
   - **Preparation:** the common prefix and suffix are trimmed, and lines are
     interned to integers.
   - **Size:** at most 10,000 lines per side after trimming. Over that: "Too
     large for an inline diff", with links to both files.
   - **Edit distance:** `D ≤ 2,000`. Over that: "Too many changes for an
     inline diff".
   - **Trace memory:** one `Int32Array(2d + 1)` per step `d`, so at most
     `(D + 1)²` entries: 4,004,001 × 4 bytes ≈ 16 MiB at `D = 2,000`. This is
     the backtracking trace, freed after the script is built.
   - **Time:** at most `(N + M) · D` snake steps (≤ 4·10⁷), plus a wall-time
     budget of 150 ms checked every 32 `d` steps (`performance.now()`). Over
     budget: "Too many changes for an inline diff". The main thread is never
     held much past the budget.
   - **Determinism:** ties prefer deletions before insertions, so the same
     inputs always give the same script.
6. **Output.** A unified diff with 3 lines of context, both line numbers, and
   `+`/`−` markers as text. A bidi warning appears if either side has bidi
   controls.

## 10. Security

- **No new attack surface over HTTP.** The only new route is a read-only GET
  under the existing loopback peer and Host checks. Store paths are built only
  from pattern-checked ids. No links, and a trusted store (section 5.7).
- **Stored reports are untrusted input.** Everything is read boundedly,
  validated and projected (section 7). No `eval`, no HTML.
- **Diagnostics stay local** (sections 5.5 and 7.5). Stored text is
  repository content or fixed messages. The API adds only enumerated codes.
- **Asset bytes are parsed only in the worker process.**
- **Private sandbox only.** Reports contain repository names, paths and
  identifiers. The reports directory is git-ignored. No real project data
  until the operational gates (T005).

## 11. Risks and limitations

| # | Risk | Status |
|---|---|---|
| R1 | Native (lorelib) memory is unbounded during generation | **Open.** The JS heap limit doesn't cover it; per-file pre-checks reduce it. OS-level limits belong to a later deployment. |
| R2 | Disk use of the bare clone and temporary files is unbounded during a run | **Open.** Free-space pre-check only. Files over the pre-read size are never downloaded. |
| R3 | A tree entry's size can disagree with the content written | Post-write check keeps memory bounded; that download's disk and network are already spent. |
| R4 | The trust model doesn't stop a local attacker who can write the store | Accepted for a single-user private prototype (section 5.7). Windows ACLs not checked. |
| R5 | Killing the worker leaves native threads or open handles | Tree kill and wait for exit; verify on Windows and Linux in the generator PR (report-pipeline Q-2). Cleanup failures surface as exit 4. |
| R6 | One fresh `repositoryList` per lookup adds latency (first call per process ~10 s, T002) | Accepted for per-visit lookups; measure. Lookups that are cached at the server still pay it, by design (F020). |
| R7 | Parse memory per lookup | Concurrency 1 and a 16 MiB cap bound it. Measure the real multiplier with large Blueprint reports. |
| R8 | Report and Lore listing disagree (different lore-client versions) | Match by `(kind, path, previousPath)`, warn, never merge. Bump `processorVersion` on classification changes. |
| R9 | Text diff on the main thread | A budget of about 150 ms per diff that the diff checks itself; not a hard limit (section 18). A Web Worker would need a CSP `worker-src` change and is not proposed. |
| R10 | Formats limited (UE 5.8.4 tested) | Shown as unsupported; no parser work. |
| R11 | Linux and authenticated Lore untested (T003, T004) | Unchanged. |

## 12. Not changed by the review

- **SD-1** (manual command only), **SD-2** (full hash), **SD-4** (lookup
  states) and **SD-6** (type-only import) keep their direction. The reviewer
  recommended them.
- The three-PR order (generator, API, web) is kept.

## 13. Decisions requested

| ID | Decision | Proposal | Revised? Rationale and trade-off |
|---|---|---|---|
| SD-1 | Report source | Explicit local command; the API only reads; no HTTP trigger. | Unchanged. |
| SD-2 | Stored reports for full hashes only | Yes. | Unchanged. |
| SD-3 | Store and key | Key `(serverKey, repositoryId, revision, processorVersion)` plus a generation id. Envelope around `CommitReport` v1. Trusted store, no links. One current report per key; explicit `--replace`. | **Revised (F018, F021).** A generation id instead of claiming immutability. *Trade-off:* no report history. Keeping replaced files would need retention rules and isn't needed for a manual prototype. |
| SD-4 | Lookup answers 200 `ReportLookup` (available, missing, invalid) | Yes. `invalid` carries an enumerated reason. | Clarified (F024): reasons are codes, not text. |
| SD-5 | Text diff | In-house bounded Myers in `lib/textdiff.ts`, with the BOM, line-ending and final-newline rules and the line, distance, memory and time limits of section 9.5. | **Revised (F023).** *Trade-off:* about 200 lines to maintain versus the `diff` (jsdiff) package. jsdiff 5.1+ offers `timeout` and `maxEditLength`, which would cover the time and distance bounds. But its line mode treats terminators as content (`stripTrailingCr` drops them without reporting the difference), so the BOM, line-ending and final-newline rules would still be ours, around a dependency. |
| SD-6 | `apps/api` imports uasset-diff types only | Yes. | Unchanged. |
| SD-7 | Size limits | Pre-read size check from the revision tree plus a post-write check. Outcomes coded `size_limit` (status `error`, no new status). | **Revised (F019).** The pre-check bounds download and disk per file; the post-check alone only guarded memory. *Trade-off:* two extra tree resolutions per compared file (a few ms each in the probe). |
| SD-8 | Processor version | A code-behaviour version, bumped by hand. Limits are a recorded profile, not part of the key, and can only produce limit-coded outcomes. | **Revised (F025).** *Trade-off:* reports under different limits share a key. That's acceptable because the differences are explicit per file and in the envelope. |
| SD-9 | HTTP trigger for generation | Deferred. | Unchanged. |
| SD-10 | Limits and budgets (sections 5.4 and 8) as provisional defaults | Yes; measure in the generator and API PRs. | **Revised (F019, F021):** adds response, cache, concurrency and free-disk budgets, and classes every limit as hard or a check. |
| SD-11 | *New.* Core additions: `buildCommitReport` options (`maxHandledFiles`, `maxFileBytes`), `FileVersion.size?()`, and `processing.code`, kept in `commit-report/v1` as optional additive fields | Yes, additive in v1. | Needed for F019 (budgets before hydration) and F024 (controlled diagnostics). *Alternative:* a v2 schema with a dedicated `limited` status. That's cleaner for future consumers but needs a version migration with no consumer asking for it yet. |
| SD-12 | *New.* `--repository-id` required with `--store` | Yes. | Needed for F025: the lock key and the identity check are fixed before any Lore call. *Trade-off:* the operator must supply the id (the UI's command text includes it). The alternative is an extra `repositoryList` in the parent, which imports the SDK into the parent and still needs a recheck. |

## 14. Acceptance criteria

The finding each criterion covers is in brackets.

**Generator** (PR 1; unit tests unless marked live):

1. `--store` refuses a short hash, a branch specifier, `--instance`, or a
   missing or invalid `--repository-id` (exit 2), and writes nothing.
2. **Live:** against the seeded `lorehub-test` revision 2, the stored report
   is `partial`, with:
   - the corrupted asset `handler_error`;
   - the material `handler_unsupported`;
   - the readable assets `diffed` with typed events;
   - the text file `no_handler`;
   - the added and removed files `added` and `removed`.

   The path matches the key. [F025]
3. **Live:** a wrong `--repository-id` stops the worker with
   `identity_mismatch` before any change listing or content read; this is
   observed through `observeLoreCalls`. Nothing is published. [F025]
4. Core: with `maxHandledFiles: 1` and two handled files, the second is
   `error`/`file_limit` and its `read()` is never called. With `maxFileBytes`
   below `size()`, the file is `size_limit` and `read()` is never called.
   [F019]
5. lore-client: a `size()` under the limit but a written file over it gives
   `size_limit`. The written file is deleted and never read into memory.
   [F019]
6. A test worker that never finishes is killed at the wall-clock limit (tree
   kill). The parent waits for its exit, removes the work directory and
   releases the lock. Exit 1, nothing published. [F019]
7. A test worker that keeps a file open in the work directory after the kill:
   cleanup retries. A leftover gives exit 4 with the path printed. [F019]
8. Killing the parent (IPC disconnect) makes the worker exit. [F019]
9. A held lock gives exit 3 before any Lore call. A stale lock is reported,
   not removed. A finishing run doesn't remove a lock holding another
   generation id. [F025]
10. An existing report without `--replace`: exit 3 before any Lore call. A
    report that appears while a run is in progress (a test creates it under
    the run's feet) is not overwritten without `--replace`. With `--replace`:
    a new generation id, and the old content is gone. [F018, F025]
11. Every stored `reason` is the fixed message for its code. No stored file
    contains the server URL, the work, home or temp directory, or an injected
    Lore error message. A report containing such a string is not published.
    [F024]
12. A worker report whose `repository.id`, `revision.id` or `base` disagrees
    with the key is not published. [F025]
13. A store with a link, or (POSIX) a group-writable directory, is refused
    with exit 3. [F021]

**API** (PR 2; route tests with committed synthetic fixtures, no private
assets):

14. `missing` with `otherProcessorVersions`. `available` with a correct
    projection, coverage including `limited`, the generation id and
    `limited: false`.
15. **Recreation inside the TTL:** the fake browser's `repositories()`
    returns a new id for the same name within 30 s of a listing that returned
    the old one. The lookup uses the new id and never returns the old id's
    report. The route calls the fresh listing on every lookup. [F020]
16. Each `InvalidReason` has its own test. [F021, F022]
    - **Store:** link file, link or junction directory, a file over the limit,
      a file that grows during the read (`changed_while_reading`), a file
      replaced between `lstat` and `open`.
    - **Content:** malformed JSON, wrong schema or key, base not equal to the
      first parent, status `error`, status `ok` with an error file.
17. `inconsistent_entries` for each of these:
    - duplicate keys and duplicate paths;
    - `added` with `previousPath` or `contentChanged: false`;
    - `moved` without `previousPath` or with `previousPath === path`;
    - `skipped` with `contentChanged: true` on `modified`;
    - `diffed` without a handler;
    - an unknown code;
    - an invalid or over-long path.

    Malformed handler output (including an over-long graph id) downgrades only
    that file to `malformed_output`. [F022]
18. **Response budget.**
    - A report whose events exceed the budget keeps every file entry with
      untruncated path, previous path and graph ids, keeps `eventCount`, sets
      `eventsShown` and `limited`, and serializes within `maxResponseBytes`.
    - A report whose identity part alone exceeds half the budget is
      `too_large_to_show`.
    - Display strings are cut at 2,000 characters.

    [F021, F022]
19. Concurrency: with one parse in progress and 4 waiting, the next lookup of
    another key gets `busy`. Two lookups of the same key share one parse. The
    cache never exceeds its byte budget. Replacing the file (new ino or mtime)
    is not served from the cache. [F021, F018]
20. No response contains `source`, a URL, a fixture path, or a filesystem or
    parse error text. Every response is `no-store` and passes the loopback
    checks. [F024]

**Web** (PR 3; Vitest component tests over the fake API, `docs/web-app.md`):

21. Every panel state and every per-file wording row of section 9 renders as
    specified. Limit codes never read as "Failed". Partial and unsupported
    never read as "No changes". [F019, F022]
22. A report lookup is fetched on every entry to the page (also back and
    forward) and fixed within the visit. "Reload report" shows a replaced
    report (new generation id). Start-over drops it. [F018]
23. `lookup.repositoryId ≠ revisionDetail.repositoryId`, with no id recorded
    beforehand, shows the conflict view, not the report. [F020]
24. Two graphs with the same name are grouped separately by id. "N of M
    events" appears when `eventsShown < eventCount`. Bidi and zero-width
    characters in names are made visible. HTML in event text is shown
    literally. [F022]
25. `lib/textdiff.ts` unit tests [F023]:
    - identical bytes;
    - CRLF→LF only, and mixed line endings;
    - a final newline added and removed;
    - a BOM added and removed;
    - an edit with a line-ending change on other lines;
    - insertions at the start and end;
    - determinism;
    - the 10,000-line, `D`, and wall-time aborts. The time abort is forced with
      an injected clock; the trace size is checked at `D`.
26. Text diff component: only the opened file's two blobs are fetched. Moves
    use the previous path at the base. Binary, too-large and
    only-non-content-changes states render. [F023]

**End to end** (live, sandbox):

27. Generate the `lorehub-test` revision 2 report, start the API with
    `reportsDir`, and open the revision page in the built app. The panel,
    coverage, events, failed and unsupported files, and a text diff of the
    edited text file are shown. Then `--replace` and "Reload report" show the
    new generation. Record lookup latency, parse time and report size, to
    calibrate SD-10.
28. **Optional, with owner approval for a scratch repository:** recreate a
    scratch repository under the same name and check that its old report is
    no longer shown. [F020]

## 15. Implementation order (unchanged sequence)

Each step is its own PR, reviewed before the next.

1. **Generator.** Core options and codes (SD-11), lore-client `workDir`,
   `size()` and post-write check, the CLI parent and worker, lock, store
   checks, publication and diagnostics. Criteria 1–13. Verify termination and
   cleanup on Windows; on Linux when available (T004).
2. **API.** Configuration (`reportsDir`, `maxStoredBytes`,
   `maxResponseBytes`, read concurrency, cache budget), `reports.ts` (fresh
   id, bounded read, validation, projection, cache), the route and api-types.
   Criteria 14–20.
3. **Web.** `lib/textdiff.ts`, the report panel, summaries, events, text
   diffs and per-visit lookups. Criteria 21–26, then 27 (and 28 if approved),
   with measurements for SD-10.

SD-9 (an HTTP trigger), report history, durable jobs and runners stay for
later milestones.

## 16. Implementation notes (step 1, generator)

Where the generator differs from, or adds to, the text above. Each is reported
in the generator PR for review.

- **A worker that does not exit keeps the lock (section 5.3, 5.2 step 13).**
  If the worker has not exited 30 s after the tree kill, the parent keeps the
  lock *and* the work directory, prints both with the worker's pid, and exits
  4. Section 5.3 said the lock is released in that case. Keeping it follows the
  second review's checkpoint (do not release ownership while a process that may
  use it could still run). When the worker has exited but the work directory
  can't be removed, the lock is released and the exit is 4, as designed.
- **`size_unknown` (section 5.5).** A new `error` code: a size limit is set,
  but a side's size is missing, failing or invalid. Nothing is read. The
  review asked for an explicit outcome; the alternatives (`read_failed`, or
  reading anyway) would misdescribe it or hydrate content the budget should
  have stopped.
- **`packages/report-store` (section 3).** The store layout, trust checks,
  bounded read, lock, publication, fixed messages and validation are in a new
  package, so the API can reuse them instead of duplicating the contract.
  `processorVersion` lives there too. `@lorehub/lore-client/server-url` exports
  the SDK-free server key, so the parent never loads the SDK.
- **Exit 3 for too little free disk.** Section 5.1 lists exit 3 for refusals;
  the free-disk pre-check (section 5.4) is treated as one.
- **Ownership check before publication.** The parent checks that the lock
  file still holds its generation right before publishing; otherwise nothing is
  published (exit 1) and that lock is left alone.
- **Windows identity check in the bounded read (section 7.2).** `lstat`
  reports `dev` 0 on Windows while `fstat` reports the volume serial (Node
  22.12), so only `ino` is compared there; POSIX compares both.
- **Worker stdout.** The SDK writes to stdout, so the worker's stdout goes to
  the operator's stderr (the parent doesn't buffer it). The worker never sends
  IPC messages: one from the worker is a protocol error.
- **The process exits even if the worker lives (section 5.3; F026).** After a
  failed kill the parent drops its reference to the worker, so it really exits
  4. The lock and the work directory stay. One 30 s wait covers both the kill
  command and the worker's exit.
- **Store functions check their own input (section 5.7; F027).** Invalid keys,
  generation ids and directories are refused inside `packages/report-store`,
  not only by the CLI.
- **More fields validated (section 7.3; F028).** `source.system`, `client` and
  `access`; `repository.name` and `defaultBranch`; `revision.number` (failure:
  `wrong_schema`). For `uasset-diff`, per file: `result.status` must equal the
  output's status, and `identical` and each side's `class` must have the right
  type (failure: `malformed_output`).
- **Exit 4 also covers "published, sync failed" (sections 5.1 and 5.2 step 12;
  F029).** Section 5.1 defines exit 4 as incomplete cleanup. A directory sync
  that fails after the rename, or any other error after it, is now also exit 4,
  with the `published` line and a warning, because the new report is already
  visible. Exit 1 keeps its meaning: nothing was published.

## 17. Implementation notes (step 2, API)

Where the API differs from, or adds to, the text above. Each is reported in the
API PR for review.

- **`size_unknown` (section 6).** In `ProcessingCode`. It counts as `error` in
  the coverage, not as `limited`: a higher limit would not help.
- **`graphIds` (sections 6 and 7.4).** A new field of `SemanticDiff`. Section 7.4
  says every graph id is identity and never cut, but the contract only had ids
  inside events, which can be cut.
- **Coverage (section 6).** Every file is counted exactly once, so `error` does
  not include `limited`.
- **Status and malformed output (section 7.3).** Validation has two modes. For
  reading, a stored status `ok` with a malformed file is accepted, the file is
  downgraded and the report becomes `partial`. For publishing, the default, it
  is still `inconsistent_entries`.
- **Cache key (section 7.1).** Also the change time, and both times in
  nanoseconds. The file is identified before it is read, so a cached report costs
  no read.
- **Single flight (section 8).** Shared per key *and* file identity. Sharing per
  key alone would hand a replaced report to a lookup that started after the
  replacement.
- **Limits (section 15, step 2).** The configuration can lower a limit, not raise
  it. One read at a time is fixed; only the number waiting can be set.
- **Summary and warning lines (section 8).** At most 1,000 per list, like events.
- **`op`, `kind` and the asset class** are display strings (2,000 characters).
- **Failed handlers (section 5.5).** The API replaces the summary of a
  `handler_error` by the fixed message itself, and does not rely on the store.
- **A missing or untrusted store (section 5.7)** does not stop the server from
  starting.
- **Other processor versions (section 7.1).** At most 256 folder entries are
  looked at and 20 versions returned.
- **Encoding (section 7.2).** Invalid UTF-8 or a byte order mark is
  `malformed_json`.
- **Two repositories listed under one name**, or an id that is not 32 hex, is
  `lore_error`.

## 18. Implementation notes (step 3, web)

Where the page differs from, or adds to, the text above. Each is reported in the
web PR for review.

- **Cache key (section 9.4).** Keyed by the entry to the page instead of the
  visit alone. A back step that came before the unused query was dropped could
  show the earlier lookup.
- **Failed reload (section 9.1).** What was loaded before stays, with the error
  and a note that it may be out of date.
- **Reload message (section 9.4, review finding F032).** The message after a
  reload compares the reports the page can use, before and after. A report with
  a different baseline counts as none. If the report shown before can't be used
  any more, the message says so.
- **Contradicting entries (section 9.2).** An entry that matches a changed path
  but disagrees about `contentChanged`, or whose path the details list twice, is
  not used, and the file says so.
- **Response checks.** The client refuses a lookup whose coverage, counts, codes
  or graph ids don't fit each other, or that lists an entry twice.
- **Wording added (section 9.2).** `size_unknown`; `unchanged` for a modified file;
  `diffed` with no events and `identical: null`, which claims nothing.
- **Preview (section 9.3).** The first three events and warnings of a file are
  shown before it is opened.
- **Graphs (section 9.3).** Events about a graph itself carry no graph id in the
  response, so they share one "Graphs" group. `object` events are "Other changes".
- **Op markers (section 9.3).** `rewired` is `→`. An unknown op is `•`.
- **Command (section 9.1).** A repository name with any character beyond
  letters, digits, `.`, `_` and `-` becomes a placeholder.
- **Matching lines (section 9.5).** Two lines are the same if their text is the
  same *and* both or neither end the file without a line break. The result is
  what section 9.5 describes, without a special case for the last pair.
- **Trace memory (section 9.5).** `d + 1` numbers per step instead of `2d + 1`:
  8 MB at `D = 2,000` instead of 16.
- **New text limits (section 9.5).** 2 MiB and 50,000 lines per side before
  decoding; 4,000 rows, 1,000,000 characters and 2,000 characters per row of
  output; 500 rows on the page at first.
- **Time (section 9.5).** A budget the diff checks itself, not a hard
  guarantee. Every loop of every step counts its work and reads the clock,
  including merging changes into blocks. The clock is read once more before
  the result is returned. Built-in calls, garbage collection and drawing the
  rows are not covered ([../revision-report.md](../revision-report.md)).
- **Diff lines (section 9.5).** Invisible characters are written out, as in
  names.
- **Text diffs check identity** against the details on screen, besides the
  registry.
