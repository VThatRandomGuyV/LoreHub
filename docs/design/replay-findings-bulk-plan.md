# G1.4 replay findings and the G1.5 plan

Status: **design for review, revision 3** (2026-12-13). Nothing here is implemented.

It records what three real game-jam replays (G1.4) showed, and plans G1.5 as four PRs. Revisions 2–3
answer review findings F162–F165 (planning `a5ed8b5`, `6f8958b`) and fold in the owner's decisions of
2026-12-13 (sections 2 and 11). The revision log is in section 13.

The replays used private sources. This document holds no repository names, commit messages, author
names or asset names from them: only aggregate figures, the shape of each problem, and synthetic
examples. The full per-run reports stay with the owner.

## 1. Principles for every G1.5 change

1. **Truthful coverage.** Errors, omissions, unsupported, limited and partially decoded data stay
   visible. How sure a comparison is, and whether it is complete, are shown separately. A report
   that cannot prove which applies is shown as incomplete (section 6).
2. **Semantic accuracy before presentation.** A row is grouped, folded or reworded only from exact
   data. When the data is cut, ambiguous or old, the row is shown as its original text (section 7).
3. **Conservative identity.** Matching rules stay as they are. Nothing is matched by name, position
   or content where it is not today. No renames, moves, equivalences or no-ops are inferred.
4. **Deterministic and bounded.** Every new decoder and section has limits. Above a limit, the
   result is an explicit partial with a count, never a silent cut.
5. **Standalone parsers.** Parsing stays in the handler packages (no Lore or UI dependencies). The
   API never parses assets; it projects what the handler stored.
6. **Reuse first.** Existing parsers and the official engine source are researched before writing a
   decoder, and each format is pinned to engine source and engine-saved fixtures.
7. **No new infrastructure.** No new service, scheduler, SDK upgrade or deployment change. Engine
   editors run only locally, to make fixtures, when the owner authorizes it.

## 2. Owner decisions (2026-12-13)

These are recorded as given:
- The four-PR structure and its order are approved.
- Parser coverage is LoreHub's main advantage, and meaningful expansion is not scope creep by
  default.
- D2 gets full nested-sequence support (option b). Partial comparison is only the fallback for
  structures that cannot be decoded safely.
- PR 4 (coverage) is planned work, not optional.
- Editor-only changes are collapsed, not hidden.
- Classes that are not yet verified are kept apart from comparisons that are genuinely incomplete.
  Parsing failures, omissions and decoding limits are never concealed.
- Unity GUID naming is a prioritized follow-up with its own short design.
- Infrastructure stays frozen unless a concrete product requirement needs a change.

## 3. Replay provenance and scope

As reported by the implementer, the owner authorized each replay in the implementation session.
The reviewer did not replay anything independently.

| | Source | Target |
|---|---|---|
| Unity | A public repository where the owner is a collaborator: full clone, branch `main` | New empty repository on a disposable Lore 0.15.0 server, loopback only, no authentication |
| Godot | Same kind as Unity | Same kind as Unity |
| Unreal | The owner's own public repository | Same kind as Unity |

- None of the sources used Git LFS, so nothing was fetched beyond the clone.
- Import ran from LoreHub main `5b712e7` on Windows 11 with Node 22.23.5.
- Reports came from a local API and the supervised runner, with development authentication and
  discovery off.
- The Acer pilot and every other existing server were untouched. No code was changed.
- The disposable stack is still running locally, until the owner says to remove it.
- This is **one repository per engine**: evidence for these projects, not certification of the
  engines or formats.

| | Unity | Godot | Unreal |
|---|---|---|---|
| Engine version | 2022.3 | 4.4 | 5.6 |
| First-parent commits (merges flattened) | 60 (15) | 68 (46) | 53 (45) |
| Content to upload | 59 MiB | 46 MiB | 2,429 MiB |
| Blockers / omissions | none / none | none / none | none / none |
| Import (bounded batches) | 3 × 20, ~10 s | 3 × ≤25, ~8 s | 4 × ≤15, ~135 s |
| `verify --content` | all match, 13 s | all match, 9 s | all match, 39 s |
| Report jobs (bounded batches) | 60/60 succeeded, ~75 s | 68/68, ~63 s | 53/53, ~67 s |
| Slowest report | 1.0 s | 1.05 s | 3.2 s |
| Baselines | 1 root + 59 first-parent, exact | 1 + 67, exact | 1 + 52, exact |

Coverage and baselines were cross-checked against each import's mapping: exactly one job per
imported revision, each against the previous one. A **completed** job only means that a report
was produced. Whether the report is semantically correct is a separate question, answered below.

## 4. Findings

### 4.1 Report outcomes

| | Unity | Godot | Unreal |
|---|---|---|---|
| Modified engine-format files | 79 | 165 | 297 |
| ...returned a result (ok or partial) | **38** | 165 | 297 |
| ...failed whole (`handler_error`) | **41** | 0 | 0 |
| Report status | 26 ok / 34 partial | 68 ok | 18 ok / 35 partial |

What worked:
- Unity prefab tuning reads as `speed 2 → 4`.
- Godot properties read as `max_vertical_velocity 3500.0 → 2250.0`.
- Collision shapes changing type are clear.
- Unreal Blueprints read as `Node added`, `Link rewired`, `Variable added`.
- One report caught a real regression: a camera-follow target reset to none.
- Code text diffs matched `git diff --numstat`.

These were spot checks against Git for a few commits per engine, not a full audit.

**Owner verdict on the change view:** it is far from "open the changed file and see what
changed". A large UI overhaul is needed.

### 4.2 Defects

| Id | Defect | Evidence |
|---|---|---|
| D1 | The Unity reader refuses a single-quoted value whose closing quote is at column 0. Unity writes exactly that when a string ends with a line break (TextMeshPro text). `packages/unity-diff/src/read.ts:580` requires continuation lines to be indented deeper than the key. | 38 of 211 distinct Unity YAML files in the history have this shape, and it is the only column-0 shape found. |
| D2 | Unity nested sequences (`- - {x: …}`) are refused, which fails the **whole file**. Every one found is PolygonCollider2D (class 60) `m_Points.m_Paths`. | 34 occurrences across the failed sides. |
| D3 | `lore-client` always returns `author: null` (`browse.ts` `toRevisionSummary`), although the importer writes `created-by`. | Every commit reads "Author not recorded by Lore". |

How the 41 failed Unity comparisons split, counting a comparison when either side has the shape:

| Shapes present | Comparisons |
|---|---|
| D1 only | 24 |
| D1 and D2 | 10 |
| D2 only | 7 |
| **Total** | **41** |

A scratch copy of the reader (not in the repository) accepted a lone closing quote under the
indentation. With it, 24 comparisons returned results (18 ok, 6 partial) and 17 still failed, all
on D2. This only shows feasibility. It is not a tested fix, and the correctness of those 24 results
was not audited.

Synthetic reproductions; both return `error` from `diffBytes` on main:

```yaml
%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &1
GameObject:
  m_Name: Label
  m_text: 'Line one

'
```

```yaml
%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!60 &1
PolygonCollider2D:
  m_Points:
    m_Paths:
    - - {x: 0, y: 0}
      - {x: 1, y: 0}
```

### 4.3 Readability problems (output correct, hard to review)

| Engine | Problem |
|---|---|
| All | Changes are flat one-line strings with no grouping. Repeated rows are not folded. Jargon such as `(not stored)` (the field is not saved on that side) and `placeholder for <id>`. |
| All | A commit with only code changes is headed "No changes listed · 1 not supported", and the line diff needs one click per file. "Not everything could be compared" shows on almost every commit. |
| All | Sidecar files (`.meta`, `.uid`, `.import`) double the file list. Added files show only their name. |
| Unity | GUIDs are shown instead of asset names. A prefab-source swap of 6 objects listed 154 lines, 142 of them the same overrides with new keys. Whole 32-entry lists are printed when one element changed. |
| Godot | `TileMapLayer.tile_map_data` is printed as base64 (32 summary lines). Connections on auto-named runtime nodes (`@Area2D@NNNN`) produced 338 add/remove lines where only the generated names differed in the text. Whether behaviour changed is unknown, and no claim is made either way. |
| Unreal | World diffs list actors and their sub-objects at one level. Editor-related properties appear (`EditorViews`, `LightingGuid`, `bLocked`). Component edits show as `InheritableComponentHandler` records. Every non-Blueprint class is `partial` because it is not on the verified list, so 35 of 53 commits carry the incomplete badge. |

### 4.4 Coverage gaps

These were not compared at all:
- `project.godot`: 23 edits.
- Unreal `Config/*.ini`: 5 edits.
- Unity `.anim` and `.controller`: 6 edits. Both are Unity YAML.

### 4.5 Cosmetic

- The inventory counts the empty blob as a distinct content, and verify does not byte-compare it
  (its size is checked). That gives 581 vs 580 and 1,226 vs 1,225.
- The time labelled "committed" is the Git author time.

## 5. Constraints from today's contract (why PR 2 exists)

These facts come from main, and they shape the design.

**Unity and Godot structured fields are display text.**
- Stored reports keep each change as `{op, kind, target, field?, before?, after?, text}`, with
  `changes[i]` matching `summary[i]`.
- These fields are made for display:
  - Unity `diff.ts` cuts values to 200 characters, fields to 300 and keys to 40.
  - Godot `diff.ts` cuts values and labels to 200 characters. Its labels use shortened dictionary
    keys (`shownAt`, F127), and its values are rendered strings.
  - A `NOT_STORED` sentinel stands in for absent values.
- **These fields are not exact identities or typed values.** Two different targets can share a
  shortened label.

**Unreal events.** These carry `{op, kind, name, graph?, text}`. The projection cuts `name` to
`maxDisplayChars` (2,000).

**Unreal partial reasons are free text.**
- `uasset-diff` `generic.ts` makes every class outside `VERIFIED_GENERIC_CLASSES` (empty today)
  `partial`.
- It does so with a reason string ("generic comparison of X is not verified"), plus a warning.
- The other reasons are strings too: undecoded properties, failed objects, opaque data, truncated
  events and others.
- So the API cannot tell a verification-only partial from a real omission without parsing English.

**The projection** (`apps/api/src/report-projection.ts`):
- It sends structured events for `uasset-diff` only. Every other handler gets its summary lines.
- Budgets are `maxResponseBytes` 4 MiB, `maxEventsPerFile` 1,000 and `maxDisplayChars` 2,000.
- The identity part is never cut.

**Consequence:** a sectioned, folded and reworded view cannot be built safely from the stored text
fields. PR 2 adds exact, typed, bounded records and typed limitation codes to the stored report.
Old reports keep the flat view.

## 6. Coverage and confidence model (F162)

Every semantic file result is shown with three separate signals. A signal is set only from typed
evidence.

| Signal | Meaning | Source |
|---|---|---|
| **Outcome** | ok, partial, error, unsupported, limited, skipped (unchanged meanings) | the stored status and coverage, as today |
| **Completeness** | complete, or incomplete with the reasons | typed `limitations` codes (PR 2) |
| **Confidence** | verified, or generic (the class is not yet on the verified list) | the typed code `unverified_class` |

The rules:
1. A file counts as **verification-only** only if all of these hold:
   - its status is `partial`;
   - it has a `limitations` list;
   - every code in that list is `unverified_class`.
   It then shows a "Generic comparison (class not yet verified)" confidence badge, not
   "Incomplete".
2. Every other `partial` shows **Incomplete** with its reasons. That covers any other code, more
   than one cause, and **any report without `limitations`** (old reports, v5 and v6). Error,
   unsupported, limited and skipped stay exactly as they are.
3. At commit level, "Incomplete" appears if any file is incomplete. Verification-only files are
   counted on a separate line: "N files compared generically".
4. Warnings are never dropped. They collapse into one "N notes" section per file, which is always
   expandable and counted in the file header.
5. Handlers emit the codes by construction, from PR 2 (processor v7):
   - Each code is set where its partial reason is emitted, from a closed list per handler. Codes
     are never derived by parsing reason text.
   - The list is validated as a whole (all or none):
     - for `partial` it is non-empty;
     - for `ok` it is absent or empty;
     - every code is known;
     - each code appears at most once.
   - A list that fails validation is dropped whole. The file then reads as incomplete under rule 2,
     and everything else in the file is kept.
   - Tests assert that every place a reason is emitted sets its code.
   - Initial codes: `unverified_class`, `undecoded_properties`, `failed_objects`,
     `changes_truncated`, `field_not_compared`, `opaque_data_changed`, `unclaimed_bytes`,
     `class_changed`, `duplicate_identity`, `placeholder_unrecognized`, `tile_data_not_decoded`.
   - PR 1 (v6) adds no codes. Its new reasons are the fixed texts in section 8, and PR 2 maps them
     one to one (section 8, "Reason staging").

**Editor-only changes** (collapsed, never hidden):
- The handler sets `editorOnly: true` on a record only when the property is on a closed list.
- Each list entry names the engine, class and property path, and cites engine source showing the
  property is editor-only data. Examples: a declaration under `WITH_EDITORONLY_DATA` in Unreal, or
  a property Godot saves only for the editor.
- Initial candidates, each needing that citation before it goes in:
  - Unreal `UWorld.EditorViews`;
  - Godot node metadata `_edit_lock_` and `_edit_group_`.
- Explicitly **not** editor-only without such evidence: Godot `frame_progress` (it affects the
  starting playback state), visibility flags, lock-like flags such as Unreal `bLocked`, and
  `LightingGuid`. They stay visible.
- The collapsed section shows a count in the file header and the full rows when opened.

## 7. Records, grouping and the projection budget (F163)

### 7.1 Stored sections (PR 2, processor version 7)

PR 2 adds two per-file sections to a semantic file's stored handler output. Nothing existing
changes meaning.

**`limitations`**
- **Shape:** `[{ code, count }]`. Codes come from the closed list in section 6, at most one entry
  per code, `count` from 1 to 1,000,000.
- **Bounds:** at most 16 entries, so under 1 KiB a file. Field names stay in the existing warning
  text, not here.
- **Where it is stored:** in the base semantic output (E0, below), because section 6 depends on
  it.
- **Validation:** all or none, under rule 5 of section 6.

**`records`**
- **Where it is stored:** optional, attached after the base output the way graph views are.
- **Shape:** one record per element of `changes`, in the same order. Record i describes change i.
  It adds no row of its own.

```ts
interface ChangeRecord {
  op: string; kind: string;           // equal to changes[i].op and changes[i].kind, exactly
  section: Segment[];                 // outermost first: Unity GameObject → component; Godot node path;
                                      // Unreal actor → component; Blueprint graph
  field?: string[];                   // property path segments
  before?: Value; after?: Value;      // absent = not saved on that side
  textCut?: true;                     // the handler cut change i's text
  editorOnly?: true;                  // only from the cited list (section 6)
}
interface Segment { id?: string; label: string; cut?: true }
interface Value { type: "bool" | "int" | "float" | "string" | "vector" | "color" | "ref" | "list" | "map" | "bytes" | "other";
                  text: string; exact?: true; cut?: true }
```

- **Rows.** The row a record belongs to is change i's original text.
  - unity-diff and godot-diff: `summary[i]`. It equals `changes[i].text` (`formatText`), and v7
    validation checks this.
  - uasset-diff: `changes[i].text`, which is sent as event i.
  - The position is the link, so revision 2's `summaryIndex` is removed.
- **Identity.** `id` is the exact identity the handler matched on, scoped to its parent segment
  within the file:
  - Unity: the `fileID` (a decimal integer);
  - Godot: the node path relative to the scene root, or a sub-resource id;
  - Unreal: the export object path.

  Rules for `id`:
  - Each handler has a validated grammar for it.
  - It is at most 1,024 characters, with no control characters.
  - Two records share a group at depth n only when segments 0..n all have an `id` and each pair
    is equal. That is the whole chain, not the last id alone.
  - The handler leaves `id` out (and sets `cut`) when it would be cut. It also leaves it out when
    its own matching marked the identity ambiguous, for example a duplicate GUID, path or name.
  - A segment without an `id` is never grouped.
- **Values.**
  - `exact` means `text` is the complete, uncut representation of the value as the source wrote
    it, or a canonical rendering that the handler documents for that type. So two `exact` values
    of the same `type` with equal text are equal values.
  - `exact` and `cut` never appear together.
  - Unequal texts prove nothing, and nothing uses them to infer a difference the handler did not
    report.
  - A value without `exact` is display text only.

**Bounds** (validated):

| Item | Limit |
|---|---|
| `section` | at most 8 segments; `id` at most 1,024 characters, `label` at most 200 |
| `field` | at most 16 segments, each at most 200 characters, at most 1,024 in all |
| `Value.text` | at most 200 characters |
| One record, serialized | at most 4 KiB |
| Record count | equal to `changes.length`, so within the handler's change cap (1,000) |
| One file's `records`, serialized | at most 1 MiB |
| All records in a report | at most 4 MiB, and within the stored budget below |

**Validation** is per file and all or none. It checks:
- the record count;
- that `op` and `kind` equal those of change i;
- that each row's text matches change i;
- the `id` grammars and the bounds;
- the closed `type` set;
- that `exact` and `cut` never appear together.

A file whose records fail has none (projected state `invalid`). Its base output and the rest of the
report are unaffected.

**Producer and publisher.** Records follow the graph-view pattern in
`apps/cli/src/report/graph-section.ts`:
1. The base envelope E0, now carrying `limitations`, must pass every check exactly as before.
   Graph views are then attached as they are today (E1). Neither step changes.
2. Records are attached last (E2), in report order, as each file's whole section or nothing. The
   budget is B = max(0, min(4 MiB, M − size(E1 at its widest) − 64 KiB)), where M is
   `maxStoredBytes` (16 MiB).

   The first file that doesn't fit gets no records, and neither does any later file.
3. E2 is rebuilt by the sanitize allow-list, validated, checked for forbidden strings and measured
   against M. If any check fails, E1 is published.
4. An optional section never fails a job and never displaces E0 or the views. The reason it was
   left out (budget, or a failed check) goes to the operator log, as for graph views. No marker is
   stored.
5. The worker's report text, passed to the producer, drops records before it would exceed its limit,
   the same way it trims views (`worker-views.ts`).

### 7.2 Projection (PR 2)

The order and caps of `apps/api/src/report-projection.ts` stay. The identity part grows a little,
and one pass is added at the end.

1. **Identity part (never cut).** Each semantic file entry gains two fields:
   - `limitations`: the validated list, or null when it is absent (all reports before v7) or
     invalid;
   - `records: { state, shown }`.
     - `state` comes from the stored data alone:
       - `legacy`: processor before 7;
       - `stored`: valid records;
       - `invalid`: the records failed validation;
       - `unavailable`: v7, but no records were stored.
     - `shown` is the number of records sent. Like `eventsShown` today, it is charged at its
       largest possible value, so its digits are already paid for.

   The two fields add under 1 KiB a file. Today's rule still applies: if the identity part takes
   more than half of `maxResponseBytes`, the answer is `too_large_to_show`.

   Section 6 uses only these fields, so the completeness and confidence signals never depend on
   how much text fits.
2. **Existing content, as today.** The Filler adds display text in today's precedence, from what
   the identity part leaves:
   - first the report's warnings;
   - then, per file in path order, the class, the summary lines, the warnings and the events.

   `eventsShown`, `eventsNotStored` and `limited` keep their meanings. When everything fits, these
   fields have the same values as today. When the budget runs out, the same precedence decides what
   is cut. The cut can come slightly earlier than today, because the identity part is larger. No
   claim is made that the bytes are identical.
3. **Records last.** As today, the Filler adds no more text once one piece fails to fit. So records
   are added only if step 2 did not run out, in file order, for files in state `stored`:
   - Record i is sent only if row i was sent in step 2: summary line i, or event i for
     uasset-diff. A file's records are therefore a prefix of its rows that were shown.
   - Record text is cut to `maxDisplayChars` like any display text. `cut` is set on what is cut,
     and `exact` is removed from anything cut.
   - `rowCut: true` marks a record whose row the projection cut. A stored `textCut` is passed on.
   - The first record that doesn't fit ends this step for its file and every later file, and sets
     `limited`.
4. **Accounting.** Rows are counted only by the existing fields. A record is an annotation, so
   nothing is duplicated or lost:
   - a row with a record sent is placed by that record;
   - every other row is shown flat, in order, under "Other changes". That covers rows after the
     records prefix and every row of a file not in state `stored`.

   Omissions stay apart, and none is counted twice:

   | Kind | Shown by |
   |---|---|
   | Handler omissions | `eventsNotStored` (unchanged) |
   | Rows not sent | `eventCount − eventsShown` (unchanged) |
   | Stored records not available | `state` is `legacy`, `invalid` or `unavailable` |
   | Rows sent without their record | `eventsShown − shown`, when `state` is `stored` |

5. **Refusal stays safe.** A body over `maxResponseBytes` is still a programming error, caught by
   the final measurement as today. A report whose identity part is too large still answers
   `too_large_to_show`.

### 7.3 Display rules (PR 3)

- **Grouping** uses only full chains of segment `id`s (7.1). These rows are shown flat under
  "Other changes", in their original order:
  - a row whose record has a cut or missing `id`;
  - a row with no record sent;
  - every row of a legacy, invalid or unavailable file, in the new layout.
- **Folding:** rows fold into one only when all of these hold:
  - `op`, `kind` and `field` are equal and not cut;
  - `before` and `after` are equal in `type`, and both are `exact`;
  - the targets are distinct full `id` chains.

  The folded row shows the count and expands to every original row. Additions and removals never
  fold together. Two sets that differ only in a generated name are shown as "19 removed" and "19
  added", with no claim that they are equivalent.
- **Plain language:** a row is reworded only by a template for its `(handler, kind)` whose
  required fields are all present and not cut. Otherwise the row shows its original text. Every
  reworded row has "show original text".
- **Cut text** (`textCut` or `rowCut`) is shown as it is and labelled as cut.
- **Counts in headers** come from `eventCount`, `eventsNotStored` and `shown`, never from what is
  displayed.

## 8. The plan: four PRs

Every PR:
- uses focused tests (D028/D030) and the existing report limits, and adds no infrastructure;
- states its reuse-first research;
- re-runs the three local replays before review, bounded and on the local disposable stack only,
  publishing aggregate counts only (approved, section 11).

### PR 1: Parser correctness (processor version 5 → 6)

**D1: column-0 closing quote**

In `scanQuoted`, a continuation line indented at or below the key's indentation is accepted only
when all of these hold:
- its first non-space character is this scalar's closing quote: `'` not followed by `'`, or an
  unescaped `"`;
- nothing but spaces follows it before the end of the line (in a flow collection, its terminator).

The value then ends and parsing continues on the next line. Any other under-indented line still
fails with "unterminated quoted value".

Tests:
- single and double quotes;
- CRLF line endings;
- a value ending in one or in several blank lines;
- the next key or the next `---` document straight after the closing line, which must be parsed
  normally and not swallowed;
- an escaped `''` at column 0, which must still fail;
- under-indented text, which must still fail.

The decoded strings are checked against libyaml (PyYAML) output for the same synthetic inputs and
recorded as expected strings, so no runtime dependency is added.

**D2: nested sequences (option b)**

The reader supports a block-sequence item whose content is a block sequence. That covers the
compact `- - …` form Unity writes and the indented form, nested up to `MAX_SEQUENCE_DEPTH` (8).
Unity writes 2.
- Elements can be any supported node.
- Order and values are kept losslessly.
- Every element counts against the existing size budget.

The comparison treats each level as an ordered list:
- `m_Paths`: path count, then for each path index, point count and changed points, up to a fixed
  number of rows with an omitted count.

Parsing is never relaxed:
- The reader parses and validates the whole nested value. Every node counts against the existing
  global budgets.
- Nesting deeper than `MAX_SEQUENCE_DEPTH`, malformed YAML, or any global budget running out ends
  the file exactly as today (error or limited). Nothing is skipped and parsing does not resume.

The fallback applies only to a value that parsed completely and validly on **both** sides, but
whose comparison is not supported. There are two cases:
- more than `MAX_NESTED_ELEMENTS` (10,000) leaf elements to compare positionally;
- different nesting depths on the two sides.

The boundary is then the field's own node, which the parser has already delimited, so nothing
outside that node is affected. What happens:
- That field is withheld from the comparison on both sides. It is not treated as absent, removed or
  empty.
- The file is `partial`. Its v6 reason has the fixed text `field not compared: <class>.<field path>
  (<cause>)`, where the cause is `over 10000 elements` or `nesting differs`.
- The same text goes into the file's warnings.

**Godot `TileMapLayer.tile_map_data`**

The layout was checked against the official source, identical at three tags:

| Tag | Commit | `set_tile_map_data_from_array` / `get_tile_map_data_as_array` |
|---|---|---|
| 4.3-stable | `77dcf97` | identical 82-line serializer bodies |
| 4.4-stable | `4c311cb` | lines 2800 / 2844 |
| 4.6-stable | `89cea14` | lines 3215 / 3259 |

Bytes are little-endian (`core/io/marshalls.h` `encode_uint16`).
- An empty layer is an empty array.
- Otherwise there is a 2-byte format number (only 0 exists, `TILE_MAP_LAYER_DATA_FORMAT_0`),
  followed by 12-byte cells:

  | Offset | Field | Type |
  |---|---|---|
  | +0 | x | int16 |
  | +2 | y | int16 |
  | +4 | source id | uint16 |
  | +6 | atlas x | uint16 |
  | +8 | atlas y | uint16 |
  | +10 | alternative | uint16 |

- Cells are written in `HashMap` iteration order, which is not sorted.
- On load, Godot rejects a format of 1 or more and a truncated cell. A repeated coordinate
  overwrites the earlier cell (`set_cell`).

The decoder:
1. **Validates each side:**
   - the type is PackedByteArray;
   - the length is 0, or at least 2 with (length − 2) a multiple of 12;
   - the format is 0;
   - no coordinate appears twice;
   - the cell count is at most `MAX_TILE_CELLS` (1,048,576).
2. **Compares cells keyed by (x, y)**, so a different order is not a change. A cell is added,
   removed, or changed when any of its source, atlas x, atlas y or alternative differs.
3. **Reports:**
   - one summary change with the counts and the bounding box of changed cells;
   - up to 50 cell rows, sorted by y then x, with the number omitted.

   If the bytes differ but the cells are equal, it says "re-serialized, no cell changes".
4. **On failure:** the file is `partial` with the byte-length change, and no cell deltas are
   invented. The failures are an unknown format, a bad length, duplicates, the cap, or a value that
   is not a PackedByteArray.

   The v6 reason has the fixed text `tile data not decoded: <node path> (<cause>)`. The cause is
   one of `format <n>`, `bad length <n>`, `duplicate cell`, `over 1048576 cells` or `not a byte
   array`. The same text goes into the file's warnings.

**Reason staging (v6 → v7).** PR 1 adds no typed codes. Its partial results use the existing
`partialReasons` and warning mechanism, with the fixed texts above. PR 2 sets codes where reasons
are emitted, and does not parse text:

| v6 reason (PR 1) | v7 code (PR 2) |
|---|---|
| `field not compared: …` | `field_not_compared` |
| `tile data not decoded: …` | `tile_data_not_decoded` |
| every reason that exists today, per handler | its code from the section 6 list, one per emitting place |

Reports from v6 have no codes, so they read as incomplete (section 6, rule 2) until they are
regenerated.

Fixtures:
- synthetic encodings: empty, negative coordinates, extremes (−32768, 65535), bad lengths, format
  1, duplicates;
- a scene saved by Godot 4.4 and by 4.6 from a known script that places cells. This uses the Track G
  fixture-generator pattern (approved, section 11);
- the replay: every one of the 90 distinct values in the Godot history decodes. Measured today: all
  are format 0, all lengths are valid, there are 0 duplicates and none are sorted.

**PR 1 acceptance**

The replays are re-run into the local disposable stack only (owner-approved). There is no
production regeneration in PR 1.

1. **No whole-file failures.** All 41 previously failed Unity comparisons return a result. Each
   one's status and v6 reasons are tabulated against the D1/D2 split in 4.2.
2. **Value-level tests against independent expected data.** The expected data is written by hand,
   or produced by a tool other than the decoder.
   - **D1:** the exact decoded strings, checked against libyaml (PyYAML) on the same synthetic
     inputs.
   - **D2:** exact old and new point and path values for these cases:
     - one point moved;
     - a point added to, or removed from, a path;
     - a path added or removed;
     - paths reordered, with the positional output stated exactly;
     - identical paths, which must give no change;
     - both fallback causes, with their reason text.
   - **Tiles:**
     - synthetic arrays with hand-written expected cell lists, including added, removed, changed,
       re-serialized-only and every failure cause;
     - engine-saved fixtures whose generating script records the cells it placed, read back by
       the engine. That record is the expected data, independent of the decoder.
3. **A coverage check, which is not a correctness oracle,** on the 41 comparisons. Git's
   line-level diff of the two sides is mapped to pairs of (document anchor, top-level field).
   Every changed pair must be explained by one of these:
   - a reported change in that field;
   - a `field not compared` reason;
   - a documented exception, counted by category:
     - serialization-only differences that carry no semantic change (already reported as "No
       semantic changes" with their causes);
     - fields documented as not compared;
     - changes reported under another field (such as re-keyed prefab overrides).

   Every reported change must map to a changed pair, so there are no phantom changes.

   **Not claimed:** a matched pair does not show that every change inside that field was reported,
   or that the values are right. That evidence comes from step 2 and step 4.
4. **Five comparisons checked by hand:** the reported old and new values against the two YAML
   sides.
5. **Godot replay.** All 90 tile values decode. For each value, the cell count and the set of
   coordinates match a separate decoder in the local script. That shows the two decoders agree,
   not that the decoder is correct; correctness evidence is step 2. Every report that showed
   base64 shows cell changes instead.
6. **No other changes of status** in any of the three replays, unless the reason is stated.
7. **Tests:** the suites of the three handlers pass, plus the new focused tests. The scripts report
   counts only.

### PR 2: Stored records, typed limitations, authors (processor version 6 → 7)

- **Records and limitations:** sections 6 and 7 for all three handlers, with validation, sanitizing,
  the producer's stored budget (7.1) and the projection rules (7.2).
- **Reason codes:** set at every place a reason is emitted, including the v6 reasons from PR 1
  ("Reason staging").
- **Unreal sections:** built from the exact export path, Level → actor → component, which the
  handler already decodes. Blueprint graph events keep their graph identity.
- **Authors and times:** section 9.
- **Tests:**
  - validation, accepting and rejecting each rule in 7.1, with limitations all or none;
  - the producer: records left out by the stored budget or a failed check, with E1 published, the
    job succeeding and E0 unchanged;
  - projection:
    - when nothing is limited, the existing fields equal a v6 projection of the same report;
    - under saturation, the same precedence;
    - the identity part's two new fields under a saturated budget;
    - the `legacy`, `stored`, `invalid` and `unavailable` states;
    - records sent only for rows that were sent, with `rowCut`;
    - the accounting table in 7.2 (no duplicated or lost rows);
  - a code for each partial reason of each handler;
  - metadata reading.
- **Regeneration:** one coordinated regeneration of stored reports after PR 2 merges covers v6 and
  v7 (`lorehub-admin enqueue`). Owner-controlled.

### PR 3: The change view (web only)

Built from Primer components, following GitHub's file-diff layout (the owner's reuse rule):
- **Sections per file** from records:
  - Unity: GameObject → component → field;
  - Godot: node → property, with connections and resources as their own sections;
  - Unreal: actor → component → property;
  - Blueprints: graphs, as today.
- **Formatted values:** vectors, colours (with a swatch next to the text), numbers, references.
  Before → after columns.
- **Folding, plain language and the original-text fallback**, by the rules in 7.3.
- **Signals:** the three signals of section 6, at file and commit level. Notes collapse and editor-only
  changes collapse.
- **Text files:** a headline like "text diff +5 −1", with small diffs (up to 50 lines) open by
  default.
- **Sidecars** are grouped under their asset and still listed and counted.
- **Authors and times** per section 9.
- **Files without records** (`legacy`, `invalid`, `unavailable`, or rows after the records
  prefix): shown flat in the new layout under "Other changes". A legacy file also says "Older
  report: regenerate for the sectioned view".
- **Tests:** pure tests for grouping, folding, template choice and signal derivation, run against
  the 7.3 rules. Component tests stay off under D030.
- **Acceptance:** on the three replays, every engine-format file renders sectioned or explicitly
  flat with its reason, and no change row is lost against `eventCount`. The owner then reviews the
  result against the "open the file and see what changed" goal.

### PR 4: Coverage (planned work; one PR per format if large)

Each format goes through the reuse-first gate (existing parsers, official engine source pinned,
engine-saved fixtures) and the replay check:
- **4a `project.godot`:** Godot ConfigFile (sections and keys), parsed with godot-diff's existing
  Variant parser. Changes appear as `[input] move_left: events …`, autoloads, `run/main_scene`.
- **4b Unreal `Config/*.ini`:** key/value, with Unreal's array operators (`+`, `-`, `.`, `!`) and
  section semantics researched against engine source first.
- **4c Unity `.anim` and `.controller`:**
  - AnimationClip: curves keyed by path and attribute, key counts, events.
  - AnimatorController: states, transitions and parameters.
  - Both use the Unity YAML reader, and match by fileID only.

## 9. Authors and times (F165)

| Item | Rule |
|---|---|
| Source | Lore revision metadata `created-by` (author) and `committed-by` (committer). Whoever pushes writes them: the importer writes the Git author and committer **names**. They are **recorded claims, not verified identities**. Lore's own `authorIdentity` was empty on servers without login, and whether login fills it is untested (docs/lore-sdk-browsing.md). |
| Validation | String; trimmed; 1–256 characters; no C0 or C1 control characters or bidi overrides. A value shaped like an email address (`x@y.z`, or `<…@…>`) is **not shown**. Anything that fails a check reads as "Author unknown". |
| Exposure | Only these two names and the times below are added to the browser API. No other metadata keys are exposed (`git.*`, `lorehub.*`, emails, raw metadata). The importer never writes emails to Lore; they stay in its local state. |
| Authorization | Unchanged. The names are visible exactly to those who can read the revision's message today, public and community access included. |
| Wording | "Authored by X" and "Committed by Y" when they differ, and "Author unknown" when absent. A hover note says the name is "recorded in the revision; not a verified account". The old "Author not recorded by Lore" text goes. |
| Times | Lore `timestamp` is the time recorded in the revision. When `git.author-date` and `git.committer-date` are present and valid (seconds plus offset), the page shows "authored <date>" and, if different, "committed <date> (in Git)", in the original offset and local time. Otherwise it shows "dated <timestamp>". The import time is not in Lore and is not shown. Nothing claims a time was verified. |
| Not done | No audit of the metadata privacy of private repositories. No identity linking to LoreHub accounts. |

## 10. Semantic coverage roadmap (after G1.5)

These come from the owner's direction. They are ordered by replay evidence and review value, and
each is a separate PR with its own short design and the reuse-first gate:

1. **Unity GUID → asset names.** A short design first.
   - Names are resolved from the `.meta` files of **the same revision on each side**, from the
     correct repository.
   - Bounded, and authorization-scoped like other reads.
   - Never resolved from the current head, and old and new mappings are not treated as
     interchangeable.
   - Display only: matching is unchanged.
2. **Unreal verified classes.** World (98 diffs in the replay), StaticMesh (21), DataTable (15),
   Material and MaterialInstance (16), SoundWave (12) and Texture2D (11) are added to
   `VERIFIED_GENERIC_CLASSES`. Each needs the docs/format-support.md evidence: a one-edit pair and a
   plain-resave pair saved by the same editor. That needs owner-authorized editor sessions.
3. **Unreal semantics:**
   - DataTable changes per row, keyed by row name;
   - component changes stated as added, removed, type changed or root changed, from SCS and
     InheritableComponentHandler data;
   - Level actor summaries.
4. **Unity prefab overrides:** override identity, so that a prefab-source swap reads as one change
   plus the overrides that really changed. Lists get per-element diffs.
5. **Godot animations:** SpriteFrames and AnimationPlayer per animation, track and key, instead of
   whole arrays. Inherited scenes (already deferred research).
6. Further formats proposed only with replay or user evidence.

## 11. Owner decisions on this design

These were approved by the owner on 2026-12-13, after the re-review at planning `6f8958b`:
1. **The PR 2 contract:** stored `records` and typed `limitations` (section 7.1), with processor
   version 7. This is subject to the contract corrections in revision 3.
2. **Regeneration:** one coordinated report regeneration after PR 2 merges. During PR 1, only local
   scratch validation on the disposable stack.
3. **Authors:** the recorded author names are displayed under the privacy policy in section 9.
   Showing the original Git commit id is **deferred**. If it is wanted later, it needs its own
   narrowly validated field.
4. **Editor-only properties:** the source-citation policy in section 6. No credentials are shared:
   citations come from source references the owner provides, or from authorized local editor
   evidence.
5. **Fixtures:** small synthetic fixtures saved by Godot 4.4 and 4.6, Unity 2022.3 and Unreal 5.6,
   run locally. Only synthetic content is committed.
6. **Replays:** bounded local replays of the three previously authorized game-jam repositories.
   Only aggregate results are published.
7. **Order:** the PR 4 order (4a, 4b, 4c) and the roadmap in section 10.
8. **The disposable local replay stack** is kept until G1.5 acceptance.

No decision is open in this document. Each PR starts in its own implementation session, after the
owner's go.

## 12. Limitations of this design

- One repository per engine, with no editor comparison yet. Accuracy was spot-checked against Git,
  not audited.
- The D1 numbers come from a scratch experiment. PR 1's value-level tests and coverage check
  (section 8, acceptance) are what will measure it.
- The Git coverage check is not a correctness oracle. Value correctness rests on synthetic expected
  data, engine-saved fixtures and five comparisons checked by hand.
- The tile-map layout is pinned to engine source and to the replay's data shape. Engine-saved
  fixtures are still to be made.
- Editor-only entries have no citations yet, so none is applied until each has one.
- Author names are claims written by whoever pushed. LoreHub cannot verify them.
- Reports before v7 keep the flat view and read as incomplete when partial, until they are
  regenerated.
- The larger identity part (7.2) can cut text slightly earlier under a saturated budget than
  today.

## 13. Revision log

- **Revision 1** (`5b723e6`): findings and four-PR plan.
- **Revision 2** (`8c86c14`):
  - F162: section 6, the outcome, completeness and confidence signals; typed limitation codes; old
    reports conservative; a narrow, cited editor-only list; the no-op claim removed.
  - F163: section 5 facts; section 7 exact records with ids and cut flags; fail-closed isolation;
    two-pass projection accounting; grouping and folding only on exact data; the original-text
    fallback.
  - F164: section 8 PR 1, the D1 rule and tests, D2 option b with a bilateral fallback, the tile
    decoder pinned to source at three tags with validation, caps and fixtures, the D1/D2 split, and
    a semantic oracle in acceptance.
  - F165: section 9 and the section 3 provenance.
  - Owner decisions: section 2, PR 4 promoted to planned work, section 10 roadmap.
- **Revision 3** (this): the narrow F163/F164 corrections from planning `6f8958b`. Nothing else in
  the design was expanded.
  - **F163, projection (7.2):**
    - `limitations` and the records state and count move into the identity part, which is never cut.
    - The promise of byte-identical output is replaced by unchanged precedence and unchanged field
      meanings.
    - Records are sent only for rows that were sent, with `rowCut`.
    - An accounting table keeps the four kinds of omission apart.
  - **F163, stored records (7.1):**
    - Rows are linked by position (`summaryIndex` removed), with `op` and `kind` validated against
      the change.
    - Identity uses scoped `id` chains with handler grammars.
    - `exact` values carry equality; display text alone proves nothing.
    - Bounds on field arrays, per record, per file and per report.
    - `limitations` are all or none, and non-empty when the file is partial.
    - Records are attached after graph views within a stored budget, never displacing the base
      report, with no job failure.
  - **F164, PR 1:**
    - v6 reasons are fixed texts, and v7 codes are mapped from them in PR 2.
    - The D2 fallback applies only to fully parsed, valid values at the field's own boundary, and
      there is no recovery after malformed YAML or exhausted budgets.
    - Value-level tests run against independent expected data for D1, D2 and tiles.
    - The Git line diff is demoted to a coverage check, with its exceptions and what it does not
      claim.
    - Tile replay agreement is not treated as proof of correctness.
  - Section 11 now records the owner's approvals.
