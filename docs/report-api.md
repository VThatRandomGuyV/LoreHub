# Semantic report API

The API can look up semantic reports that the generator has already made
([report-generator.md](report-generator.md)). This is step 2 of section 15 in
[design/semantic-diff-integration.md](design/semantic-diff-integration.md), the
approved design. The web page that shows reports is step 3
([revision-report.md](revision-report.md)).

The API only reads. No request makes a report, starts a process, or parses an
Unreal file.

```text
GET /api/repos/{server}/{repo}/revisions/{rev}/report                       → ReportLookup
GET /api/repos/{server}/{repo}/revisions/{rev}/processing?repositoryId=     → ProcessingLookup   (stage 5, with processing on)
GET /api/repos/{server}/{repo}/revisions/{rev}/report/graphs?generation=&entry=             → GraphIndex
GET /api/repos/{server}/{repo}/revisions/{rev}/report/graphs/{graphId}?generation=&entry=   → GraphViewAnswer
```

## What a lookup answers

All three states are normal and answered with 200. Each carries `repositoryId`
and `revision`.

| `state` | Meaning | Also carries |
|---|---|---|
| `available` | A usable report | `report` |
| `missing` | No report for this revision from this processor version, or from a compatible older one ([operations.md](operations.md#upgrading-the-processor-version)) | `otherProcessorVersions`: highest first, at most 20 |
| `invalid` | A report exists but can't be used | `reason`, one of the codes below |

Errors (bad revision, unknown repository, Lore failures, `busy`) use the same
format as the other endpoints ([browser-api.md](browser-api.md)).

| `reason` | Cause |
|---|---|
| `store_link`, `store_untrusted` | A folder in the store is a link, isn't a folder, or (on POSIX) has unsafe permissions; or the report is a link |
| `not_regular_file`, `too_large`, `unreadable` | The report file can't be read, or is over 16 MiB |
| `changed_while_reading` | The file changed during the read |
| `malformed_json` | Not UTF-8 JSON |
| `wrong_schema`, `key_mismatch`, `baseline_mismatch`, `status_not_storable`, `inconsistent_entries` | The content breaks a rule of design section 7.3 |
| `too_large_to_show` | The file entries alone need more than half of the response limit |

The exact cause goes to the server's log only.

## Processing (stage 5)

With processing on ([processing.md](processing.md)), each state may also carry
`processing`: the job of the report's key (server, repository id, revision,
processor version), any baseline, the most recently updated if there are
several. It is absent when there is no job, and always absent with processing
off.

| Field | Meaning |
|---|---|
| `state` | `queued`, `running`, `publishing` (active); `succeeded`, `failed`, `cancelled` |
| `replacing` | This cycle replaces the key's report (an operator's `replace`) |
| `cancelRequested` | `running` only: a cancel was asked for; the runner has not stopped yet |
| `claims`, `failures`, `maxAttempts` | Attempts claimed and failed in this cycle; the `maxAttempts`-th failure ends it |
| `retryAt` | `queued` only: not before this time (the API's clock), after a failure or a deferral; else null |
| `code` | The cycle's last code (why it failed or was requeued), one of the 21 job codes; never free text |
| `progress` | `running` only: `{ phase: "cloning" }` or `{ phase: "comparing", filesDone, filesTotal }` from the worker, or null |

**Response budget** (F064). With processing on, a report is projected into
`maxResponseBytes` less 512 bytes, which are kept for `processing`. Its largest
form (every count a 16-digit integer, the longest state and code, progress at
its limits) is about 300 bytes, checked by a test. The body with `processing`
added therefore never exceeds `maxResponseBytes`, and the cached projection
serves every job state. With processing off, the whole budget is the report's,
as before.

The job is read **before** the report. A `succeeded` job therefore comes with
its own report or a newer one, never an older one. Rule E applies: a running
job whose lease ended reads as the next transaction will make it.

**The status endpoint** answers `{ repositoryId, revision, processing }` from
the job store only: no Lore listing, no report read. `repositoryId` is the id
the page already holds (32 lower-case hex digits, given once); the answer is
about that id's key, and `processing` is null without a job. 400 for a bad
revision or id, 404 `unknown_server`. The page polls it while a job is active
([revision-report.md](revision-report.md#the-reports-job-stage-5)). The route
exists only with processing on.

## How a lookup works

1. **Check the revision.** It must be a full hash. Nothing else runs if not.
2. **List the repositories.** Every lookup makes a new listing and takes the id
   from it. The 30-second name map is never used, so a repository recreated
   under the same name can't show the old one's report.
3. **Check the folders,** from the store's root down.
4. **Open the file and identify it** (device, inode, size, modification time,
   change time) without reading it.
5. **Try the cache.** An entry counts only if it was made from exactly this
   file.
6. **Otherwise read it:** one bounded read through one descriptor, then parse,
   validate, and build the response. Only one lookup does this at a time.

**Replacement.** A lookup that starts after a report was replaced never gets the
older one. The cache and the sharing of one read between lookups both use the
file's identity from step 4, not just its name.

**For the page.** `repositoryId` in the answer is the id from step 2. The page
compares it with the id of the revision details it shows, because those
still come through the 30-second map (design section 4.2).

## What is sent

Only the fields of `RevisionReport` in `packages/api-types`. The response is
built field by field, so a field that isn't listed there can't leak. Never sent:
`source`, URLs, content ids, raw property values, the stored free-text reasons,
file system errors, parse errors.

- **Broken output for one file.** If the handler output of a single file is
  malformed, that file becomes `error` / `malformed_output` without details, and
  the report becomes `partial`. The rest is kept.
- **The generator stays strict.** It still refuses to publish such a report.
  Shared validation takes `malformedOutput: "list"` to read; the default,
  `"refuse"`, is unchanged.
- **Failed handler.** For `handler_error`, the stored summary is replaced by the
  same fixed message the generator uses.

### Engine handlers (shared result contract)

The API reads a handler's `result` only for the allow-listed ids in
`SEMANTIC_HANDLERS` (`packages/report-store`): `uasset-diff`, `godot-diff` and
`unity-diff`. `uasset-diff`, from processor version 4 `godot-diff`
([godot-diff.md](godot-diff.md)), and from processor version 5 `unity-diff`
([unity-diff.md](unity-diff.md)) are registered with the generator. Recognizing an id says
nothing about which files or engine versions that handler supports. For any other handler id,
`result` is never read: `eventCount` is 0, `identical` and `assetClass` are null,
and the summary lines are still sent.

The shared fields (`docs/design/engine-support-proposal.md`, section 3):

| Field | Meaning | Projected as |
|---|---|---|
| `changes` | One element per change. The summary starts with one line per change, in the same order; any later lines are the handler's notes | `eventCount` |
| `identical` | Whether the two sides are byte-identical | `identical` |
| `before.class` / `after.class` | Optional asset label of each side (after preferred) | `assetClass` |

- **`uasset-diff`** is validated as before: the result status equals the
  output's, every change is an event (`op`, `kind`, `name`, `text`, optional
  `graph`), and `omittedChanges` is a count. From version 14 `omittedByKind`
  may say what that count is made of (`{ op, kind, class?, count }`, at most 50
  entries); counts that don't add up to it make the output malformed. Its
  changes are also sent as `events`, with `graphIds`, `eventsNotStored` and
  `notStoredByKind`.
- **`godot-diff` and `unity-diff`** are validated strictly (no reports existed before
  these rules):
  - every change is a JSON object;
  - an `ok` or `partial` output says `identical` and has at least as many
    summary lines as changes;
  - `identical: true` means no changes: a result with both is contradictory
    and malformed (F107);
  - an `unsupported` or `error` output has no changes.

  - an optional `omittedChanges` counts changes found beyond those kept; it
    must be a whole number of zero or more.

  Their change objects are engine-specific and never sent: `events` and
  `graphIds` stay empty, `eventsNotStored` is `omittedChanges` (0 when absent),
  and `eventsShown` counts the change lines of the summary that were sent
  (`min(summary.length, eventCount)`).
  The page shows the summary lines as the change list.
- A result that breaks these rules is malformed output (see above): the file
  becomes `error` / `malformed_output`, and the generator refuses to publish it.

### Limitations and records

From processor version 7 (docs/design/replay-findings-bulk-plan.md, sections 6, 7.1 and 7.2),
a semantic file entry (`semantic`, for the three ids above) carries two more fields in its
identity part, which is never cut:

- **`limitations`**: why the comparison is partial, as typed codes with counts
  (`[{ code, count }]`, `LimitationCode` in `packages/api-types`). `[]` for a file that is not
  partial; `null` when none is stored (a report before version 7) or the stored list failed
  validation (all or none: known codes, each at most once, counts 1 to 1,000,000, at most 16,
  non-empty exactly when partial). A partial file is "compared generically" only when every code
  is `unverified_class`; any other partial file, `null` included, is incomplete.
- **`records`**: `{ state, shown, items }`. `state` comes from the stored data alone:
  `legacy` (a report before version 7), `stored`, `invalid` (the stored records failed
  validation; nothing else in the file is affected) or `unavailable` (version 7, none stored).
  `items` are `ProjectedRecord`s: record i annotates change row i (summary line i, or event i
  for `uasset-diff`), with its section (segments outermost first, each with the exact `id` the
  handler matched on when there is one), field path and before/after values (absent: not saved
  on that side; `exact`: complete and canonical; `cut`: shortened, and from processor version 15 the
  two sides of a change around their first difference, #73). `shown` = `items.length`. A whole Unity object
  added or removed can carry `parent` (processor version 13): the `id` of the object that directly
  holds it. A component never does, because its section already names its GameObject. On any other
  whole object, no `parent` means that it is at the top of the scene, that nothing can hold it (a
  material), or that the file or an older report does not say.

How they are stored and sent:

- **Stored.** `limitations` sits in the file's handler output (the base envelope, validated
  before it is stored; an invalid list is dropped whole). `records` sits at `files[i].records`,
  attached last by the generator like graph views: each file's records whole or none, in report
  order within max(0, min(4 MiB, M − widest envelope − 64 KiB)); the first file that doesn't fit
  and every later one get none; a file whose records fail validation or hold a forbidden string
  gets none; if the whole envelope then fails a check, it is published without records. Nothing
  marks this in the report; the generator logs it.
- **Validated on read** (`validateRecords`, `packages/report-store/src/records.ts`): one record
  per change, `op` and `kind` equal to the change's, each row's text the change's (summary line
  i equals `changes[i].text` for `godot-diff` and `unity-diff`), each handler's `id` grammar, also for
  `parent` (`unity-diff`: a decimal fileID; `godot-diff`: `file`, `resource`, `node:`, `sub:`,
  `ext:uid:`, `ext:path:`, `conn:`, and for `project.godot` (version 8) `section:` (possibly
  empty after the colon) and `setting:`; `unreal-config-diff` (version 9): `section:` with the
  section name, ASCII letters in lower case, possibly empty after the colon; `uasset-diff`: `asset`, `blueprint`, `blackboard`,
  `defaults`, `package`, `object:`, `graph:`, `node:`, `variable:`, `component:`, `key:`,
  `interface:`, and from version 14 `widget:` and `animation:` with the name, and `compiled`,
  the compiled copy of a Widget Blueprint's widgets, above the widget it is about), the bounds
  (8 segments, id 1,024 and label 200 characters, 16 field segments of
  200, 1,024 in all, values 200, 4 KiB a record, 1 MiB a file), the closed value types, and
  `exact` never with `cut`.
- **Sent last.** Records are added after all display text, and only if it all fitted: record i
  only when row i was sent, in file order; the first that doesn't fit ends records for that file
  and every later one and sets `limited`. Text is cut to `maxDisplayChars` (`cut` set, `exact`
  removed); an id that would be cut is left out (its segment marked `cut`), and so is a `parent`;
  `rowCut` marks a record whose row this response cut. Rows are counted only by the existing fields:
  `eventCount − eventsShown` rows were not sent, and `eventsShown − shown` rows were sent
  without a record (state `stored`).
- **Older servers and clients.** The two fields are optional in `packages/api-types`; a client
  that ignores them sees exactly the fields it saw before, with the same values when nothing is
  limited.

**Coverage** counts every file exactly once, after the step above:

| Count | Files |
|---|---|
| `diffed` | Compared completely |
| `partial` | Compared, with something left out |
| `skipped` | Added, removed, or content unchanged |
| `unsupported` | No handler, or a type the handler can't read |
| `limited` | `file_limit`, `size_limit`, `download_limit` (PD-10) |
| `error` | Every other error, including `size_unknown` and `malformed_output` |

### Why a file was not compared

`semantic.unreadable` on an `unsupported` entry says why its handler could not read the file (#77):
`{ before?, after? }`, one typed code for each side that was not read. The codes are `unity_binary`,
`unity_old_prefab`, `godot_3`, `unreal_before_5_4`, and `other` for every other reason
(`UnreadableCode` in `packages/api-types`). The page's words for them are in
[revision-report.md](revision-report.md#why-a-file-is-not-supported).

From processor version 15 the handlers store the codes in their result. An older report holds only
the handler's own fixed sentence (`reason`). The API compares it, whole and per side, with the
handlers' four known sentences (`unreadableOf`, `apps/api/src/report-projection.ts`), so such a
report gives the same answer without being regenerated. The sentence itself is never sent. The field
is absent when neither is stored.

## Graph views

Processor version 3 stores optional Blueprint graph views in the report: one section per
uasset-diff file entry, `files[i].graphViews`
([design/blueprint-graph-visualization.md](design/blueprint-graph-visualization.md), sections 5.4
to 5.8). The two graph routes answer from that stored section only. They never read an asset,
Lore content or a raw snapshot, and never send stored events as they are.

**Summary.** `semantic.graphViews` on an entry of the report lookup says what is stored:
`{ state: "stored", semantic, layout, omitted }` (view counts; `omitted` sums the section's
omission counts), or `{ state: "invalid" }` when the section fails validation. Absent: no
section (a version-2 report, or nothing eligible was stored for that entry).

**Requests.**
- `generation`: the report's generation, from the summary the page holds (32 lower-case hex).
  When the stored report now has another one, the answer is **409 `report_replaced`**: load the
  report again.
- `entry`: the file entry's index in the report (paths are not unique).
- `graphId`: a graph GUID (four groups of 8 upper-case hex digits).

Anything else is 400 `bad_request`, before Lore or the store is read. Authorization is the
report route's (D7(a)): whoever may read the report may read its views, community readers
included; the repository id comes from a fresh listing, as for the report.

**Answers.**
- **Index** (`GraphIndex`): the entry's identity (repository, revision, generation, processor
  version, entry, path), `eligible` counts, each stored view's header (id, name, kind, parent,
  `complete`, eligibility), its event count, layout-only node counts and each side's coverage,
  and the section's omission counts by reason.
- **View** (`GraphViewAnswer`): the header with its layout-only node GUIDs, the stored `before`
  and `after` sides (null for a side without the graph), the highlight marks of each side, and
  the graph's events while they fit (`index`, display `op`, `kind`, `name`, `text`, `located`,
  `target`),
  with `eventsInGraph`, `eventsShown`, `eventsNotStored` and `limited`.

**Marks** are computed here from the stored events and the stored view (design 5.5):
- nodes: `added` (after side), `removed` (before side), `modified` (both sides; pin and property
  changes too), `rewired` (link ends), `moved` and `resized` (layout-only, no event). One mark per
  node; a semantic mark wins.
- wires `[from node, from pin, to node, to pin, mark]` as indexes into that side's stored nodes
  and pins: an added link is `added` on the after side, a removed one `removed` on the before
  side; a rewired link is both (the new wire added, the old one removed). An input pin that gained
  or lost its connection (`uasset-diff` pin event, field `value`, from version 14) marks the wires
  into it on the side that has them.
- `located` per event: `located` (every target stored), `partial`, `not_stored` (outside a
  focused view), `graph_level` (about the graph itself), `ambiguous` (a pin name that names more
  than one pin, or that a pin's cut name (`nameCut`) might be: the node is marked, the wire is
  not). Nothing is guessed: a node without a GUID, or with a duplicated one, is never a target and
  never a wire end. A PinId is stored only when no other pin of its node has it, and a link is
  stored only when both of its ends are identified that way; validation refuses anything else.
- `target` per event (Stage 3): the node GUID a change-list row centres on, per side (`before`,
  `after`), or null. It is one of the event's own targets that is stored in that side's view:
  - an added node: after; a removed one: before;
  - a changed or renamed node, or its pin or property: both;
  - an added link: an end on the after side; a removed one: an end on the before side;
  - a rewired link: the new end on the after side, the old end on the before side;
  - graph-level events: neither.

  Computed with the marks (`graphHighlights`), so the viewer locates nothing itself.

**Errors.**

| Status | `code` | `reason` | When |
|---|---|---|---|
| 404 | `report_missing` | | No stored report (of this or a compatible version) |
| 422 | `report_invalid` | the report lookup's reasons | The stored report can't be used |
| 409 | `report_replaced` | | The report's generation is not the one asked for |
| 404 | `graph_view_missing` | `no_such_entry` | No entry with that index |
| | | `not_eligible` | Not a compared uasset-diff entry (added, removed, other handler, failed) |
| | | `malformed_output` | The entry's handler output is malformed |
| | | `no_views_in_report` | The report has no graph views at all (a version-2 report, or views disabled) |
| | | `not_stored` | The entry, or that graph, has no stored view |
| | | `graph_views_invalid` | The entry's section fails validation; other entries and the report are unaffected |
| 413 | `too_large` | `too_large_to_show` | The view's sides and marks alone exceed the response limit |

**Bounds.** Each answer is measured against `maxResponseBytes`. Events are added in stored order
while they fit (display strings cut to `maxDisplayChars`, at most `maxEventsPerFile`); the sides
and marks are never cut. A stored side is at most 1,000 nodes and 1.25 MiB (checked on every
read), so a view answers within the default 4 MiB. Graph answers share the report lookup's read
queue (one read at a time, `busy` beyond it) and have their own cache, `graphCacheBytes`
(32 MiB), least recently used first, one entry per report file, entry and graph.

## Limits

| Limit | Value | How it is enforced |
|---|---|---|
| Stored report | 16 MiB | Size checked on the open file; the read stops at that size |
| Response | 4 MiB | Every piece is charged its real size in JSON bytes; the finished body is measured again |
| Identity part | half the response | Over it: `too_large_to_show`. Identity is never cut |
| Events per file | 1,000 | Also the limit for summary lines and for warning lines |
| Display string | 2,000 characters | Counted with the final `…`; a character pair is never split |
| Reads at a time | 1 active, 4 waiting | One more lookup gets `busy` (503, `Retry-After: 1`). Not configurable |
| Cache | 32 MiB | Response bytes, keys and 512 bytes per entry; least recently used goes first; one entry per report |
| Graph cache | 32 MiB | The same, for graph index and view answers: one entry per report file, entry and graph |
| Other versions | 256 folder entries looked at, 20 returned | Nothing is opened |

**Identity** is: paths, previous paths, kinds, statuses, codes, handlers, event
counts, and all graph ids. Display text fills the space that is left, in path
order. Once a piece doesn't fit, nothing more is added, and `limited` is true.
`eventCount` is always the stored number; `eventsShown` is how many were sent.
`eventsNotStored` is how many more changes the handler found but did not store
(its own per-file limit, e.g. the generic comparison's 1,000; 0 when it stored
all or did not say), so found = `eventCount` + `eventsNotStored`. It is identity:
never cut. The page shows the three counts apart whenever one is short.
`notStoredByKind` is what `eventsNotStored` counts, by kind of change and class of
object, when the report says so (`omittedByKind`). It is display text: long names
are cut, and it is sent whole or not at all, so its counts add up.
`graphIds` lists every graph id of a file, also those whose events were cut.

## Configuration

| Key | Default | Rule |
|---|---|---|
| `reportsDir` | `.lorehub-reports` | Relative to the configuration file's folder. It need not exist; the API never creates it |
| `reportLimits` | the limits above | `maxStoredBytes`, `maxResponseBytes`, `maxEventsPerFile`, `maxDisplayChars`, `maxQueuedReads`, `cacheBytes`, `graphCacheBytes`. Each can be lowered, not raised |

The store's real path is fixed the first time it can be opened: at startup, or
at the first lookup after it appears. A missing or untrusted store doesn't stop
the server. Browsing works without reports, and lookups say what is wrong.

## Known limits

- **The read runs on the server's main thread.** Other requests get a turn
  between the steps, but not within one. A 13.5 MiB report took 254 ms in all,
  with one pause of 214 ms (Windows 11, Node 22.12).
- **Memory.** That read added 72 MiB to the process. This is a measurement, not
  a hard limit. What bounds it is 16 MiB per report and one read at a time.
- **Invalid reports aren't cached.** Each lookup of one reads it again, one at a
  time.
- **Trust model.** As for the generator: a local user who can write the store
  can race the checks (R4), and Windows permissions aren't checked.
- **Other versions.** A folder with more than 256 entries may give an incomplete
  list.

## Files and tests

| File | Role |
|---|---|
| `packages/api-types/src/index.ts` | The contract |
| `packages/report-store` | Store layout, folder checks, bounded read, validation (shared with the generator) |
| `apps/api/src/reports.ts` | Fresh id, lookup, queue, cache |
| `apps/api/src/report-projection.ts` | Response and byte budget |
| `apps/api/src/graph-projection.ts` | Graph index and view answers |
| `packages/report-store/src/graph-views.ts`, `graph-highlights.ts` | Section validation (exact keys), the sanitizer's allow-list, highlight projection |
| `packages/report-store/src/records.ts` | Limitations and records: validation, the sanitizer's allow-list |

| Test | Covers |
|---|---|
| `apps/api/test/report-lookup.test.ts` | Criteria 14, 15 and 20; that the API process never loads the asset differ or the CLI |
| `apps/api/test/report-invalid.test.ts` | Criteria 16 and 17 |
| `apps/api/test/report-budget.test.ts` | Criteria 18 and 19; F064 (the largest `processing` member within its reserve; at 4 KiB, 64 KiB and 4 MiB limits every job state fits, from one cached projection; without processing the whole budget is used) |
| `apps/api/test/report-live.test.ts` | Live (`LOREHUB_LORE_URL`): generate with the real CLI, look up over HTTP, replace, look up again |
| `packages/report-store/test` | Identity without reading, root check, version listing, the two validation modes; graph section validation and highlights |
| `apps/api/test/report-graphs.test.ts` | Graph routes: answers, 409, missing reasons, validation of parameters, fresh id, version-2 fallback, worst-case view within the limit, 413, the graph cache's bound |
| `apps/api/test/access.test.ts` | Graph routes authorized like the report: grants, revocation, community on and off, no token, development mode |
| `apps/api/test/report-records.test.ts` | Limitations and records: the four states, a version-6 projection's fields when nothing is limited, records only for rows sent (`rowCut`), saturation, the identity part |
| `packages/report-store/test/records.test.ts` | Each limitations and records validation rule, accepted and rejected |

All but the live test use reports made up in `apps/api/test/report-fixtures.ts`.
