# Proposal: semantic diff reports on revision pages

Status: **Proposed, not approved.** For independent review and owner decision
before any API or UI implementation. Code baseline: main `324420e` (PR #9),
plus the browser follow-ups in the same PR as this document. Choices marked
**SD-n** are decisions requested in section 12. They are not approved by being
written here.

## 1. Goal and scope

Show the existing semantic diff of a revision on its revision page:

- **Report:** a per-file summary of what changed, with Blueprint and
  Blackboard change events.
- **Coverage:** clear statements where LoreHub could not, or did not, compare
  a file.
- **Text:** a basic line diff for text files.

**In scope**

- Reading reports produced by the **existing** report code. That code is
  `loreReport` in `apps/cli`, which runs `openRevision` (lore-client),
  `buildCommitReport` (core) and `uassetHandler` (uasset-diff).
- Generating reports only by an explicit, bounded local command, run in its
  own process. A page request never generates a report.
- One read-only API endpoint, the revision page UI, and client-side text
  diffs over the existing blob endpoint.

**Out of scope** (owner restrictions)

- PostgreSQL, Drizzle, durable job queues, remote runners.
- Automatic revision discovery, authentication.
- New Unreal parser features, and any second differ.
- Any HTTP endpoint that writes or starts work, in the first implementation.
  SD-9 describes an optional later trigger.

**Unchanged**

- The loopback-only rules (bind, peer address, Host header).
- No-store HTTP responses.
- The package boundaries in `docs/design/repository-browser.md`, section 2.
- The `lorehub.commit-report/v1` schema.

## 2. What exists today

| Piece | Where | What it gives this design |
|---|---|---|
| `CommitReport` v1 | `packages/core/src/index.ts` | Repository id, revision, parents, `base` (first parent), files sorted by path with `kind`, `previousPath`, `contentChanged`, `processing.status` (`diffed`, `skipped`, `unsupported`, `error`) and the handler output. Report `status` is `ok`, `partial` or `error`. |
| `HandlerOutput` | core | `status` (`ok`, `partial`, `unsupported`, `error`), `summary` lines, `warnings`, and `result`: for `.uasset`/`.umap`, the differ's `DiffResult`. |
| `DiffResult` | `packages/uasset-diff/src/files.ts` | `before`/`after` asset (`path`, `class`, `engine`), `changes`: typed events (`events.ts`) each with its `text`, `warnings`, `identical`. |
| `loreReport(target)` | `apps/cli/src/lorehub-lore.ts` | A complete report for a URL and revision specifier, via a temporary bare clone. It reads content lazily: only files a handler accepts, only when content changed. |
| `openRevision` | `packages/lore-client/src/revision.ts` | The same change listing that `GET /revisions/{rev}` uses (`listChanges`), so a report's file list matches the revision page's changed paths when made by the same lore-client. |
| Blob endpoint | `apps/api` | File bytes at a revision, up to `maxBlobBytes` (5 MiB), identity-checked by the web client. |
| `serverKey(url)` | `packages/lore-client/src/mirrors.ts` | A stable 16-hex key for a canonical server URL, already used for clone directories. |

Gaps this design closes:

- Reports exist only on stdout.
- Nothing bounds a report run's memory, file size or time (T001, T002).
- `source.server` and `repository.url` carry the Lore server address, which the
  browser API never exposes.
- Nothing ties a report to the immutable revision, its baseline and the
  processing version.

## 3. Architecture

```text
operator ──▶ npm run lore -- report … --store <dir>        (explicit, local)
               │ parent: limits, kill on timeout
               └─▶ worker process: loreReport() ──▶ Lore server (temporary bare clone)
                                  │
                                  ▼
                       reports directory (JSON files, one per key)
                                  │ read only
Browser ──/api──▶ apps/api ── reports.ts: locate, bound, validate, project
   │                  └── LoreBrowser.repositoryId(): name → Lore repository id (repositoryList)
   └── text diffs: two /blob reads (existing), diffed in the browser
```

| Unit | Change | May import | Must not import |
|---|---|---|---|
| `packages/core` | none | | |
| `packages/uasset-diff` | none | | |
| `packages/lore-client` | `openRevision` gains an optional `maxFileBytes` (section 8). `LoreBrowser.repositoryId(server, name)` exposes the existing name→id map. | (as today) | |
| `apps/cli` | `report --store` writes a stored report through a bounded worker process (section 5). | core, lore-client, uasset-diff (as today) | apps/api |
| `packages/api-types` | `ReportLookup` and related types (section 6). | nothing | |
| `apps/api` | `reports.ts`: read, validate and project stored reports. A new route and the `reportsDir` configuration. | api-types, lore-client, core (types). **SD-6:** `@lorehub/uasset-diff` as a type-only import, to detect drift in the event shape at compile time. | uasset-diff at runtime, the SDK, apps/cli |
| `apps/web` | Report panel on the revision page, per-file summaries, event lists, text diffs. | api-types | anything else (as today) |

The API never parses binary assets and never runs a handler. The differ stays
independent of Lore and UI. The API's own clones and lock are untouched,
because generation uses its own temporary clone in another process (rule 1 of
the browser design: clones are not shared across processes).

## 4. Identity: repository, revision, baseline, processor

A stored report is identified by:

```
(serverKey, repositoryId, revision, processorVersion)
```

- **`serverKey`**: `serverKey(canonicalServerUrl(url))` of the Lore server the
  report was made from. The API computes it from its configured server's URL.
  If a configured server id is pointed at another URL, its old reports no
  longer match.
- **`repositoryId`**: the Lore repository id (32 hex) the report's clone
  actually had (`report.repository.id`), not the name. A repository deleted
  and recreated under the same name gets a new id, so old reports never match
  it.
- **`revision`**: the full 64-hex hash. Revision numbers and branch specifiers
  are refused (**SD-2**). A revision hash is immutable, and so are its parents.
- **`processorVersion`**: a decimal string constant in the generator, `"1"` to
  start. It is bumped whenever a change could alter a report for the same
  input: handler behaviour, classification, report shape or limits that change
  outcomes. The API reads only the current version. It names other versions
  present, so the UI can say a report exists from another version (**SD-8**).

**Baseline.** The comparison base is the revision's first parent, as everywhere
else (D006, T014). It is recorded as `report.revision.base` and checked twice:

- the API requires `base === parents[0] ?? null` within the report;
- the web app requires the report's `base` to equal `RevisionDetail.base` from
  Lore.

Any mismatch makes the report `invalid` (section 7). Merge revisions keep the
existing warning: changes are listed against the first parent. A first
revision has `base: null`, and every file is `added`.

**Repository identity in the browser.** The lookup response carries
`repositoryId`. The web client checks it against the tab's recorded id like
every other response (F012): a mismatch shows the existing conflict view, and
start-over drops cached reports with the rest of the repository's data.

## 5. Generating reports (explicit, bounded, out of process)

**SD-1:** in this milestone, reports are made only by an explicit command. No
HTTP request generates one.

```sh
npm run lore -- report --url lore://<host>:<port>/<repository> --revision <64-hex hash> --store <reports directory>
```

The command reuses `loreReport` unchanged in a worker process. It adds only
the following.

1. **Arguments.** With `--store`, `--revision` must be a full hash. Without
   `--store`, the command prints to stdout exactly as today. `--instance` and
   `--store` cannot be combined: stored reports must come from a server whose
   key the API can compute.
2. **Worker process.** The parent spawns itself as a worker with
   `--max-old-space-size` and kills it on the wall-clock limit. This is the
   only reliable stop for native SDK calls (T002). Each worker gets a fresh
   temporary directory, removed by the parent whatever happens.
3. **Limits** (section 8): file size per version, number of files handed to a
   handler, wall clock, heap, output size.
4. **Sanitizing.** The command removes `source.server` and `repository.url`
   from the stored report. It replaces its temporary directory and the user's
   home directory, wherever they occur in `reason`, `warnings` and `error`, by
   `<temp>` and `<home>`. A test checks that no such path survives.
5. **Only `ok` and `partial` are stored.** An `error` report (the changes could
   not be listed: unreachable server, unknown revision) is printed and exits 1,
   with nothing stored. It describes the attempt, not the revision.
6. **Atomic, immutable writes.** The command writes `<key>.json.tmp-<random>`
   and renames it to `<processorVersion>.json`. An existing report for the same
   key is kept, and the command says so, unless `--replace` is given. One
   writer at a time per key: an exclusive `<key>.lock` file is created with the
   `wx` flag. A stale lock is reported and needs manual removal, like the
   browser's data-directory lock (D016).

### Store layout

```text
<reportsDir>/<serverKey>/<repositoryId>/<revision>/<processorVersion>.json
```

Every path segment is checked by pattern before use:

| Segment | Pattern |
|---|---|
| `serverKey` | `^[0-9a-f]{16}$` |
| `repositoryId` | `^[0-9a-f]{32}$` |
| `revision` | `^[0-9a-f]{64}$` |
| `processorVersion` | `^[1-9][0-9]{0,5}$` |

No name, path or other string from a request or a report becomes part of a
filesystem path. `reportsDir` defaults to `.lorehub-reports/` next to the
configuration file and is git-ignored. Reports contain repository paths and
names, so they are never committed.

### Stored file

The `CommitReport` is wrapped unchanged (schema `lorehub.commit-report/v1`), so
no report schema version bump is needed:

```jsonc
{
  "schema": "lorehub.stored-report/v1",
  "key": { "server": "<serverKey>", "repositoryId": "<32 hex>", "revision": "<64 hex>", "processorVersion": "1" },
  "processor": {
    "version": "1",
    "handlers": ["uasset-diff"],
    "client": "@lore-vcs/sdk 0.14.0"
  },
  "generatedAt": 1796183137576,          // ms
  "durationMs": 8123,
  "limits": { "maxFileBytes": 67108864, "maxHandledFiles": 500, "timeoutMs": 600000, "heapMiB": 1024 },
  "report": { "schema": "lorehub.commit-report/v1", "...": "source.server and repository.url removed" }
}
```

## 6. API contract

### Endpoint

| Method and path | Response | Lore calls | Errors |
|---|---|---|---|
| `GET /api/repos/{server}/{repo}/revisions/{rev}/report` | `ReportLookup` | `repositoryList` only when the name→id map is stale (the existing map with its TTL). No clone, no content. | `bad_request` (hash), `unknown_server`, `repository_not_found`, `busy`, `timeout`, `lore_unavailable`, `lore_error` |

- **No report is not an error.** A missing or unusable report is a normal
  page state, answered 200 with `state: "missing"` or `"invalid"`. The web
  client therefore doesn't retry it or show it as a failure, and it stays
  separate from real errors.
- **Headers and checks as everywhere else:** `Cache-Control: no-store`,
  loopback peer and Host checks. There is no request body.

### Types (`packages/api-types`)

```ts
export type ProcessingStatus = "diffed" | "skipped" | "unsupported" | "error";

/** One stored report lookup. Every variant carries the repository id it was looked up for. */
export type ReportLookup =
  | { state: "available"; repositoryId: string; revision: string; report: RevisionReport }
  | { state: "missing"; repositoryId: string; revision: string; otherProcessorVersions: string[] }
  | { state: "invalid"; repositoryId: string; revision: string; reason: string };

export interface RevisionReport {
  /** First parent the report compared against; null for a first revision. */
  base: string | null;
  processor: { version: string; handlers: string[]; generatedAt: number; durationMs: number };
  /** ok: everything listed was processed as far as handlers allow. partial: see files and warnings. */
  status: "ok" | "partial";
  warnings: string[];
  /** Files per processing status; partial counts diffed files whose handler output was partial. */
  coverage: { diffed: number; partial: number; skipped: number; unsupported: number; error: number };
  /** Sorted by path, as in the report. */
  files: ReportFile[];
  /** True when the API cut events or strings to its response limits (section 8). */
  limited: boolean;
}

export interface ReportFile {
  path: string;
  previousPath?: string;
  kind: ChangeKind;
  contentChanged: boolean;
  processing: ProcessingStatus;
  handler: string | null;
  /** Why the file was skipped, unsupported or failed; null when diffed. */
  reason: string | null;
  /** Present when a handler produced output (diffed, and handler-reported unsupported or error). */
  semantic: SemanticDiff | null;
}

export interface SemanticDiff {
  status: "ok" | "partial" | "unsupported" | "error";
  /** Asset class after the change (before it, if only that side decoded), e.g. "Blueprint", "BlackboardData". */
  assetClass: string | null;
  /** The handler's text lines (one per change, or why there is none). */
  summary: string[];
  warnings: string[];
  /** Typed events, projected; at most the per-file limit. */
  events: SemanticEvent[];
  /** All events in the stored report for this file. */
  eventCount: number;
  /** Whether the two versions are byte-identical; null if unknown. */
  identical: boolean | null;
}

/** A change event (uasset-diff events.ts), reduced to what the page groups and shows. */
export interface SemanticEvent {
  op: string;        // added | removed | renamed | changed | rewired (unknown values are shown, not dropped)
  kind: string;      // asset | blackboard | key | blueprint | interface | variable | component | graph | node | pin | link | default | property | object
  name: string;
  graph: string | null;
  text: string;      // the differ's own rendering; the page never re-derives it
}
```

The projection deliberately leaves out several things:

- `source`;
- `before`/`after` content ids;
- raw property values (they are in `text`);
- snapshot details.

The contract stays narrow, and nothing that might identify the server or a
local path reaches the browser.

### Additions to existing contracts

- `RepositoryBrowser` (`apps/api`) gains `repositoryId(server, name)`.
- `ApiConfig` gains `reportsDir` (string, default `.lorehub-reports`, resolved
  against the configuration file) and `limits.maxReportBytes`. Unknown keys
  stay refused.
- No new `ErrorCode`.

## 7. Validation (API, on every lookup)

In order. The first failure gives `state: "invalid"` with a client-safe
`reason`, and the full detail goes to the log only.

1. Resolve `repositoryId` for (server, name) via the name→id map. Build the
   directory from the four checked segments. No file there gives `missing`,
   with `otherProcessorVersions` from the directory listing (names matching the
   version pattern only).
2. Check the file with `lstat`: a regular file (no link), size at most
   `maxReportBytes`. Otherwise `invalid` ("larger than the report size
   limit").
3. Parse the JSON. Then check the envelope:
   - `schema` is `lorehub.stored-report/v1`;
   - `key` equals the lookup key exactly;
   - `processor.version` equals `key.processorVersion`.
4. Check the report:
   - `schema` is `lorehub.commit-report/v1`;
   - `status` is `ok` or `partial`;
   - `repository.id` and `revision.id` equal the key;
   - `parents` is a list of full hashes;
   - `base` equals `parents[0] ?? null`.
5. Check the shape of every file: `path` is a valid repository path (the
   browser path rules), `kind` is known, `previousPath` appears only for moves
   and copies, `processing.status` is known.
6. Project and bound handler output by handler id:
   - **`uasset-diff`:** `result.changes[]` entries must have string
     `op`/`kind`/`name`/`text` and an optional `graph.name`. Unknown `op` or
     `kind` values are kept: they are shown by their `text`.
   - **Other handlers:** `summary` and `warnings` only.

   Malformed handler output for one file makes that file `processing: "error"`
   with reason "stored handler output is malformed". The report becomes
   `partial` rather than wholly invalid.
7. Apply the response limits (section 8) and set `limited`.

The web client checks the response like any other (F014): shape first, then
that it answers the request (revision), then `identities.check` with
`repositoryId`. Finally it compares `report.base` with `RevisionDetail.base`
(section 4).

**Reconciling with the revision page.** The page's changed paths come from Lore
(`RevisionDetail.changes`). Report files are matched to them by
`(kind, path, previousPath)`:

- **Matched entries** get their summary inline.
- **Changed paths with no report entry** say "Not in the report".
- **Report entries with no changed path** are listed in a warning ("The report
  lists N paths that Lore does not list for this revision"). They are never
  merged into the path list.

Mismatches are expected only when the report and the API ran different
lore-client versions; the `processorVersion` bump rule should prevent them.

## 8. Processing and memory limits

All provisional, configurable, and to be measured on the sandbox before they
become defaults (as B-6).

| Where | Limit | Proposed default | Enforced by | On excess |
|---|---|---|---|---|
| Generation | Wall clock per report | 10 min | parent kills the worker process (tree on Windows via `taskkill /T`, process group on Linux) | nothing stored; exit 1, "timed out" |
| Generation | Worker JS heap | 1 GiB | `--max-old-space-size` | worker dies; nothing stored; exit 1 |
| Generation | Native memory (lorelib) | none in-process | not enforceable from Node; container or OS limits in later deployment | documented risk |
| Generation | Bytes of one file version read into memory | 64 MiB | `openRevision({ maxFileBytes })`: size checked after `fileWrite`, before reading (**SD-7**) | that file `error` "over the file size limit"; report `partial` |
| Generation | Files handed to a handler per report | 500 | generator wrapper around the handler list | later files `error` "over the report's file limit"; report `partial` |
| Generation | Stored file size | 16 MiB | generator, before writing | nothing stored; exit 1 |
| Generation | Concurrency | 1 per key (lock); the operator runs one at a time | lock file | second run refused |
| Generation | Disk | a temporary bare clone per run (T009) | none in-process | documented; `--instance` stays CLI-only |
| API | Stored report read | `maxReportBytes` 16 MiB | `lstat` before reading | `invalid` |
| API | Parse and validate cost | about 16 MiB of JSON per lookup at most | size limit; one lookup at a time per key (single-flight) | |
| API | Parsed reports kept in memory | 32 MiB of projections, least recently used, keyed by key plus file size and mtime | `reports.ts` cache | evicted; re-read on demand |
| API | Events per file in a response | 1,000 (`eventCount` keeps the total) | projection | `limited: true` |
| API | Events per response | 10,000 | projection | `limited: true`, later files' events cut |
| API | One string (name, text, reason, warning) | 2,000 characters | projection | cut with `…` |
| Browser | Events rendered per file at first | 200, then "Show all" up to the response limit | component | |
| Browser | Text diff input | each side ≤ 1 MiB and ≤ 10,000 lines | `lib/textdiff.ts` | "Too large for an inline diff", with links to both files |
| Browser | Text diff work | at most 2,000 changed lines (edit distance) | bounded Myers algorithm after trimming the common prefix and suffix | "Too many changes for an inline diff" |
| Browser | Text diffs computed at once | only the one the user opens | on demand, never for every file | |

Two cost notes:

- **Lookups are cheap.** A page request does at most one cached `repositoryList`
  call, one `lstat`, one bounded read and parse, and a projection. A cache hit
  needs only the `lstat` and the name→id map.
- **Diffs run in the browser.** A text diff reuses the existing blob reads, so
  the API process does no diffing. The diff runs on the main thread: a Web
  Worker would need a CSP `worker-src` change. With the limits above, the worst
  case is roughly 20,000 × 2,000 steps, about 0.1–0.3 s. This is to be
  measured.

## 9. UI behaviour (revision page)

The existing page stays as it is: message, metadata, warnings, and changed
paths grouped by kind. The report adds:

- one panel above the changed paths;
- an inline summary on each changed path;
- an expandable detail per path.

Changed paths never wait for the report.

### Report panel states

| State | Shown |
|---|---|
| Loading | "Looking for a semantic report…" (`role="status"`) inside the panel only. |
| `available` | "Semantic report · processor v1 · generated <time>" and the coverage line, e.g. "3 compared (1 partial) · 2 not supported · 1 failed · 4 not compared". Report warnings follow in a list. A "partial" badge explains that some changes may be missing: an empty or short list is not proof that nothing changed. |
| `missing` | "No semantic report for this revision." It names `otherProcessorVersions` if any. A collapsible "How to generate one" shows the command with the server id, repository name and full hash filled in, and `<Lore URL of server "id">` and `<reports directory>` as placeholders: the browser never learns them. A "Check again" button looks again. |
| `invalid` | Amber note: "A stored report exists but can't be used: <reason>." Changed paths are shown without summaries. |
| API error | The existing `ErrorView` inside the panel, with "Try again" for transient codes. |
| Identity conflict | Handled by `RepoGuard`, as for every response. |
| Base mismatch | Treated as `invalid`: "The report compared against a different revision". |

### Per-file summary (inline badge, from processing and handler status)

| Report entry | Badge and text |
|---|---|
| `diffed`, handler `ok`, events > 0 | "N changes" (expandable). |
| `diffed`, handler `ok`, 0 events, `identical: false` | "No semantic changes (bytes differ in data LoreHub does not compare)". The differ deliberately ignores node positions and similar data (`docs/format-support.md`). |
| `diffed`, handler `ok`, 0 events, `identical: true` | "No changes". |
| `diffed`, handler `partial` | "Partial: N changes found; some data could not be decoded" plus the warnings. Never "no changes". |
| `unsupported`, no handler | "Not compared: no semantic diff for this file type". A text diff is offered if the file is text. |
| `unsupported` from the handler (e.g. a material) | "Not supported: <assetClass>; <summary line>". The summary says whether the bytes differ. |
| `error` | "Failed: <reason>". The text is never a change list. |
| `skipped`, kind `added` / `removed` | "Added" / "Removed", with a link to the file at the revision or the base. Not compared: there is only one side. |
| `skipped`, kind `moved` or `copied`, content unchanged | "Moved from <previousPath>, content unchanged". |
| `moved` or `copied` with changed content | The moved path with the diffed, unsupported or error badge above. The text diff compares `previousPath` at the base with `path` at the revision. |
| No report entry | "Not in the report". |

### Semantic events (expanded file)

- **Order and grouping.** Events keep the differ's order and are grouped for
  reading only; the text is the differ's own `text`.
  - **Blueprint** (`assetClass` ends in `Blueprint`):
    - "Class": events of kind `blueprint`, `interface`, `asset`, `default` and
      `property`;
    - then "Variables", "Components";
    - then one group per graph name (`graph`, `node`, `pin`, `link`).
  - **Blackboard** (`BlackboardData`): "Keys" (`key`), then "Properties"
    (`blackboard`, `property`, `object`).
  - **Anything else**, unknown kinds included: "Other changes", in order.
- **Op markers.** Each event has a marker for its `op`: `+` added, `−`
  removed, `→` renamed or rewired, `~` changed. The marker is text, so the
  meaning does not rely on colour.
- **Text only.** Names and text are untrusted repository data. They are
  rendered as text nodes through `visibleName`/`visibleMessage` (invisible
  characters shown as `‹U+XXXX›`), never as HTML.
- **Limits.** "Showing 200 of N" with "Show all". When `limited`: "The API
  shows at most 1,000 events per file; the stored report has N."
- **Not shown in this milestone:** visual graph rendering, and inferred
  replacements or moves (D003).

### Text diffs

- **On demand.** "Show text diff" is offered when the file was modified, or
  moved or copied with changed content, and the base is not null. There is no
  report requirement: text files are `unsupported` in reports.
- **Data.** Two existing blob queries:
  `(base, previousPath ?? path)` and `(rev, path)`. They are cached as revision
  data and identity-checked.
- **Decoding.** Both sides must decode as text under the existing rule (UTF-8,
  no NUL byte); otherwise "Binary file; no text diff". A bidi warning is shown
  if either side contains bidi controls.
- **Output.** A unified line diff with 3 lines of context, line numbers for
  both sides, `+`/`−` markers in the text, collapsed unchanged runs. No syntax
  highlighting, no word-level diff.
- **States:**
  - loading ("Reading both versions…");
  - `too_large` from the API (5 MiB) or over the inline limits: links to both
    files;
  - identical text ("No text changes; the files differ only in line
    endings"): line endings are compared after splitting, so this case is
    stated rather than hidden;
  - errors through `ErrorView`.

### Caching (web)

- **Lookup key.** The lookup lives under
  `["repo", server, repo, "rev", rev, "report"]`, so start-over drops it with
  the rest.
- **`available`** is immutable for its key and kept like other revision data.
  `gcTime` is 5 min, because a projection can be several MiB.
- **`missing` and `invalid`** have `staleTime` 0 and `gcTime` 0. They are
  asked again on every visit and by "Check again". There is no polling.
- **Text diff results** are memoized per (both blobs' bytes) while the file is
  expanded, and not cached beyond the blob queries (`gcTime` 30 s).

## 10. Security

- **No new attack surface over HTTP.**
  - The only new route is a read-only GET under the existing loopback peer and
    Host checks.
  - No client-supplied path, URL or command reaches the filesystem or a
    process.
  - The store path is built only from pattern-checked ids, and links are
    refused.
- **Stored reports are untrusted input.** They are written by a local operator,
  but they can be edited, truncated or produced by another version.
  - Every field is validated and projected. Only known fields are copied, so
    nothing else from the file reaches a response.
  - JSON parsing is bounded by size.
  - No `eval`, no HTML.
- **Nothing private reaches the browser.**
  - The generator drops the server URL and sanitizes local paths.
  - The API projection excludes `source` and URLs in any case.
  - Lore error detail stays in logs.
- **Asset bytes are parsed only in the worker process**, with the limits of
  section 8. The API process never decodes `.uasset` data.
- **Private sandbox only.** Reports contain repository names, paths and
  Blueprint identifiers. The reports directory is git-ignored. The existing
  rule stands: no real project data until the operational security gates
  (T005).

## 11. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Report and Lore listing disagree (different lore-client versions) | Summaries on the wrong paths | Match by `(kind, path, previousPath)`, warn on differences, bump `processorVersion` on classification changes. |
| Stale processor output after differ improvements | Old semantics shown as current | Only the current `processorVersion` is read; other versions are named, not shown. |
| Large Blueprint diffs | Slow page, big responses | Per-file and per-response event caps, "Show all", LRU of projections. |
| JSON parse on the request thread | Event-loop pause on a cache miss | 16 MiB cap, single-flight, cache. Measure; move parsing to a worker thread if needed. |
| Killing the worker leaves native work or files behind | Disk or temporary leftovers | Kill the process tree; the parent removes the temporary directory; verify on Windows and Linux (report-pipeline Q-2). |
| Native memory is unbounded | Machine pressure on very large assets | Per-file size limit; OS or container limits in later deployment. |
| A fresh temporary clone per run is slow (T002 first-clone ~10 s, T009) | Slow generation | Acceptable for explicit runs; reuse of clones belongs to the runner milestone. |
| Text diff CPU on the main thread | UI jank on large files | Size and edit-distance limits; on demand only. |
| Partial or unsupported read as "no changes" | Misleading review | Wording rules in section 9; "no changes" only for `ok` with `identical: true`. |
| Supported formats are limited (UE 5.8.4 tested, `docs/format-support.md`) | Many assets unsupported | Shown explicitly as unsupported; no parser work in this milestone. |
| Linux and authenticated Lore untested (T003, T004) | Generation may fail there | Unchanged; Windows plus the unauthenticated sandbox only. |

## 12. Decisions requested

| ID | Decision | Proposal |
|---|---|---|
| SD-1 | Report source in this milestone | Explicit local command writing a git-ignored reports directory; the API only reads. No HTTP trigger. |
| SD-2 | Stored reports only for full revision hashes | Yes. |
| SD-3 | Store layout and key (section 5), envelope `lorehub.stored-report/v1` around an unchanged `CommitReport` v1 | Yes; no report schema bump. |
| SD-4 | `GET …/revisions/{rev}/report` answering 200 `ReportLookup` (available, missing, invalid) rather than 404 for "no report" | Yes. |
| SD-5 | Text diffs computed in the browser from the existing blob endpoint, with a small in-house bounded Myers line diff (`apps/web/src/lib/textdiff.ts`, unit-tested) rather than a new dependency | In-house, about 150 lines. The alternative is the `diff` (jsdiff) package. |
| SD-6 | `apps/api` imports `@lorehub/uasset-diff` as types only, to keep the event projection in step with `events.ts` | Yes, type-only. The alternative is a duplicated structural type with no compile-time check. |
| SD-7 | `maxFileBytes` in `openRevision`, reported as file `error` with a reason, no new processing status (as report-pipeline D-4) | Yes. |
| SD-8 | `processorVersion` constant, bumped by hand on behaviour changes; only the current version is shown | Yes. |
| SD-9 | Later, optional: a button that starts the same bounded command from the API (`POST …/report`, one at a time). It needs CSRF defence beyond the Host check: exact `Origin` match, `Sec-Fetch-Site: same-origin`, a required custom header and a JSON content type. It also needs a "generating" and "failed" state. | Not in this milestone. Decide after SD-1 is in use. |
| SD-10 | Limits in section 8 as provisional defaults | Yes; measure on the sandbox, as B-6. |

## 13. Acceptance criteria

**Generation** (`apps/cli`, unit and live):

1. `report --store` with a short hash, a branch specifier or `--instance` is
   refused (exit 2) and writes nothing.
2. Against the seeded `lorehub-test` revision 2, a report is stored with:
   - status `partial`;
   - the corrupted asset as `error`;
   - the material as handler `unsupported`;
   - both readable assets as `diffed` with typed events;
   - the text file as `unsupported` with "no handler";
   - the added and removed files as `skipped`.

   The stored path matches the key.
3. No stored file contains the Lore server URL, the temporary directory or the
   home directory (string search over the file).
4. A second run for the same key keeps the first report unless `--replace` is
   given. Two concurrent runs: one is refused by the lock.
5. With `maxFileBytes` below a sample's size, that file is `error` "over the
   file size limit" and the report is `partial`.
6. With a test hook that never finishes, the worker is killed at the wall-clock
   limit, nothing is stored, the temporary directory is gone and the command
   exits 1.
7. An `error` report (unreachable server) is not stored.

**API** (route tests with committed synthetic fixtures; no private assets):

8. Responses for each state:
   - `missing` when there is no file, listing `otherProcessorVersions`;
   - `available` with a correct projection, coverage counts and
     `limited: false`.
9. `invalid` for each of these:
   - over `maxReportBytes`;
   - a link instead of a file;
   - malformed JSON;
   - a wrong envelope schema or key;
   - a wrong repository id or revision;
   - `base` not equal to the first parent;
   - status `error`.

   Each case is covered by its own test.
10. Malformed handler output for one file makes that file `error`, not the
    whole report.
11. Event, string and per-response limits set `limited` and keep `eventCount`.
12. No response contains `source`, a Lore URL or a fixture's local path. All
    responses are `no-store` and pass the loopback checks.
13. A recreated repository (new id for the same name) never returns the old
    report.

**Web** (Vitest component tests over the fake API, as in `docs/web-app.md`,
Tests):

14. Every panel state renders as in section 9. Changed paths are visible while
    the report is still loading, and when it is missing, invalid or failed.
15. Every row of the per-file badge table renders its wording. Partial and
    unsupported never read as "No changes".
16. Blueprint and Blackboard grouping. Unknown kinds go to "Other changes".
    Names with bidi or zero-width characters are shown as `‹U+XXXX›`. Event
    text with HTML is shown literally.
17. A report whose `base` differs from `RevisionDetail.base` is shown as
    invalid. A report `repositoryId` that differs from the recorded one shows
    the identity conflict.
18. Report entries and changed paths that don't match are reported as in
    section 7, never merged.
19. `missing` is asked again on a new visit and on "Check again". `available`
    is not refetched within the session. Start-over drops it.
20. Text diff:
    - correct hunks for an edit, an insertion at the start and at the end, and
      a move with an edit (previous path at the base);
    - the binary, too-large, too-many-changes, identical-text and bidi cases;
    - only the opened file's two blobs are fetched.
21. `lib/textdiff.ts` unit tests: a minimal edit script on known cases, the
    edit-distance bound respected, and determinism.

**End to end** (live, sandbox):

22. Generate the `lorehub-test` revision 2 report, start the API with
    `reportsDir`, and open the revision page in the built app. The coverage
    line, the two Blueprint/Blackboard event lists, the failed and unsupported
    files, and a text diff of the edited text file are all shown.

## 14. Implementation order

Each step is its own PR, reviewed before the next:

1. **Generator.** `maxFileBytes` in `openRevision`, `report --store` with the
   worker process, limits, sanitizing, lock and atomic write. Criteria 1–7.
2. **API.** `reportsDir` configuration, `LoreBrowser.repositoryId`,
   `reports.ts` (validation, projection, cache), the route and api-types.
   Criteria 8–13.
3. **Web.** `lib/textdiff.ts`, the report panel, per-file summaries, event
   lists and text diffs. Criteria 14–21, then the end-to-end check 22 and
   timing and size measurements for the limits.

SD-9 (an HTTP trigger), shared report caching, durable jobs and runners stay
for later milestones, after this one is accepted.
