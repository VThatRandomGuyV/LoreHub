# G1.4 replay findings and the G1.5 plan

Status: **design for review, revision 2** (2026-12-13). Nothing here is implemented.

It records what three real game-jam replays (G1.4) showed, and plans G1.5 as four PRs. Revision 2
answers review findings F162–F165 (planning `a5ed8b5`) and folds in the owner's decisions of
2026-12-13 (section 2). The revision log is in section 13.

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
5. Handlers emit the codes by construction:
   - Every partial reason maps to one code from a closed list per handler.
   - A partial result without codes is a validation error for v7 reports.
   - Initial codes: `unverified_class`, `undecoded_properties`, `failed_objects`,
     `changes_truncated`, `field_not_compared`, `opaque_data_changed`, `unclaimed_bytes`,
     `class_changed`, `duplicate_identity`, `placeholder_unrecognized`, `tile_data_not_decoded`.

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

### 7.1 Stored change records (PR 2, additive, processor version 7)

Each semantic result may carry `records`. When present, it has exactly one record per entry in
`changes`, in the same order:

```ts
interface ChangeRecord {
  op: string; kind: string;           // as in changes[i]
  summaryIndex: number;               // i: the summary line that is this change's original text
  section: Segment[];                 // where it belongs: Unity GameObject → component; Godot node path;
                                      // Unreal actor → component; Blueprint graph
  field?: string[];                   // property path segments, exact
  before?: Value; after?: Value;      // absent = not saved on that side (no sentinel string)
  editorOnly?: true;                  // only from the cited list (section 6)
}
interface Segment { id?: string; label: string; cut?: true }
// id: exact identity the handler matched on (Unity fileID, Godot node path or scoped id, Unreal export path)
interface Value { type: "bool" | "int" | "float" | "string" | "vector" | "color" | "ref" | "list" | "map" | "bytes" | "other";
                  text: string; cut?: true }
```

- **Bounds:**
  - `id` up to 1,024 characters. Beyond that, `id` is omitted and `cut: true` is set.
  - `label` and `Value.text` up to 200 characters, with `cut` set when cut.
  - At most 8 segments.
  - Records count against the handler's existing change limit (`MAX_CHANGES` and its equivalents).
- **Types:** a value is typed only when the handler knows the type:
  - Godot Variant constructors;
  - Unity flow maps whose keys are exactly `{x,y}`, `{x,y,z}`, `{x,y,z,w}` or `{r,g,b,a}`;
  - Unreal decoded property types.
  Everything else is `other`, with text.
- **Ambiguity:** when the handler's matching marks an identity as ambiguous (a duplicate GUID, path
  or name), the record has no `id`. It is then never grouped.
- **Validation** is fail-closed for this optional section:
  - It checks the record count against `changes`, `summaryIndex` order, the bounds, the closed
    `type` set, and that `limitations` agrees with the status.
  - If any check fails, the records and limitations are **dropped**, the file keeps its v1 data,
    and it is marked `structured: "invalid"`.
  - The rest of the report is not affected (the same isolation as the graph-view section).
- **Sanitizing:** `sanitize.ts` rebuilds both sections field by field from the allow-list, and
  unknown keys never reach storage.

### 7.2 Projection (PR 2)

1. **Pass 1 is unchanged.** The identity part, then every file's v1 data (status, coverage,
   summary, events, warnings and counts) is projected exactly as today, with today's cut rules and
   `eventsShown`/`eventsNotStored` meanings. Old clients see the same response.
2. **Pass 2 adds structure.** In file order, each file's `records` and `limitations` are added
   with the budget left over. A file's records come as a prefix or not at all. Every byte is
   charged, including JSON punctuation, and there is a reserve like F064's processing reserve.
   Each file says `recordsShown` and `recordsNotSent`.
3. **No duplication or starvation.** A record points to its text through `summaryIndex`, and that
   text is not copied. Records use only what pass 1 left, so they can never push out summary lines,
   warnings or counts. A file whose records did not fit says `structured: "budget"`, and the UI
   shows it flat.
4. **Old reports** (no records) say `structured: "legacy"`. Invalid ones say `structured:
   "invalid"`. Neither changes anything in pass 1.

### 7.3 Display rules (PR 3)

- **Grouping** uses exact segment `id`s only. A record with any cut or missing `id` goes to a
  flat "Other changes" section of its file. A legacy or invalid file is shown flat, in the new
  layout.
- **Folding:** records fold into one row only when all of these are equal and not cut:
  - `op`, `kind`, `field`, `before` and `after`, exactly;
  - and their target ids are distinct.

  The row shows the count and expands to every original row. Additions and removals never fold
  together. Two sets that differ only in a generated name are shown as "19 removed" and "19
  added", with no claim that they are equivalent.
- **Plain language:** a row is reworded only by a template for its `(handler, kind)` whose
  required fields are all present and not cut. Otherwise the row shows its original summary line.
  Every reworded row has "show original text".
- Counts in headers come from `eventCount` and the records, never from what is displayed.

## 8. The plan: four PRs

Every PR:
- uses focused tests (D028/D030) and the existing report limits, and adds no infrastructure;
- states its reuse-first research;
- re-runs the three local replays before review, reporting counts only. That re-run needs the
  owner's go (section 11).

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

Fallback, for content beyond depth or budget, or an element shape that is not supported:
- That field is left out on **both sides**. It is not treated as absent, removed or empty.
- The file is `partial` with code `field_not_compared`, naming the field.
- Malformed YAML still fails the file.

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
4. **On failure:** an unknown format, bad length, duplicates or the cap give `partial` with
   `tile_data_not_decoded` and the byte-length change. No cell deltas are invented.

Fixtures:
- synthetic encodings: empty, negative coordinates, extremes (−32768, 65535), bad lengths, format
  1, duplicates;
- a scene saved by Godot 4.4 and by 4.6 from a known script that places cells. This uses the Track G
  fixture-generator pattern and needs the owner's go (section 11);
- the replay: every one of the 90 distinct values in the Godot history decodes. Measured today: all
  are format 0, all lengths are valid, there are 0 duplicates and none are sorted.

**PR 1 acceptance**
1. Unity replay: all 41 previously failed comparisons return a result, with **zero whole-file
   failures**. Each one's status and limitation codes are tabulated, against the D1/D2 split in 4.2.
2. **A semantic oracle for those 41.** Unity YAML is text, so an independent line-level diff of
   the two sides (Git's) is mapped to pairs of (document anchor, top-level field). The check is:
   - every changed pair is matched by a reported change, a `field_not_compared` code, or a
     documented category that is not compared;
   - every reported change maps to a changed pair (no phantom changes).

   Five comparisons are also checked by hand. The local script reports counts only.
3. Godot replay: all 90 tile values decode. Every report that showed base64 shows cell counts
   instead. Rows are spot-checked against cells decoded independently in the script.
4. No other comparison changes status in any of the three replays, except where the reason is
   stated.
5. The suites of the three handlers pass, plus the new focused tests.

### PR 2: Stored records, typed limitations, authors (processor version 6 → 7)

- **Records and limitations:** sections 6 and 7 for all three handlers, with validation, sanitizing
  and the projection rules in 7.2.
- **Unreal sections:** built from the exact export path, Level → actor → component, which the
  handler already decodes. Blueprint graph events keep their graph identity.
- **Authors and times:** section 9.
- **Tests:**
  - validation, accepting and rejecting each rule in 7.1;
  - projection: budget prefix and the not-sent counts, `legacy`, `invalid` and `budget`, and pass 1
    unchanged byte for byte against a v6 report;
  - limitation codes for each partial reason of each handler;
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
- **Legacy and invalid reports:** shown flat in the new layout, with "Older report: regenerate for
  the sectioned view".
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

## 11. Decisions for the owner

1. **The PR 2 contract:** stored `records` and `limitations` (section 7.1), processor version 7,
   and one coordinated regeneration after PR 2 merges.
2. **Authors (section 9):** show the recorded names, and suppress email-shaped values. Should
   imported revisions also show their **Git commit id** as provenance? The recommendation is yes,
   short form.
3. **The editor-only list:** an entry needs a source citation; the initial candidates are in
   section 6. Reading Unreal source needs the owner's Epic-linked access, or a citation the owner
   supplies.
4. **Engine-saved fixtures:** may Godot 4.4 and 4.6, Unity 2022.3 and Unreal 5.6 run locally to
   save small synthetic fixtures? Only synthetic content would be committed.
5. **Replay acceptance:** may the three replays re-run locally against the private sources for
   each PR's acceptance? Only counts and synthetic reproductions would be published.
6. **The order** of the PR 4 slices (4a, 4b, 4c proposed) and of the roadmap in section 10.
7. **The disposable replay stack:** keep it until G1.5 acceptance ends (about 2.3 GiB of local
   scratch storage)?

## 12. Limitations of this design

- One repository per engine, with no editor comparison yet. Accuracy was spot-checked against Git,
  not audited.
- The D1 numbers come from a scratch experiment. The PR 1 oracle (8, acceptance 2) is what will
  measure correctness.
- The tile-map layout is pinned to engine source and to the replay's data shape. Engine-saved
  fixtures are still to be made (decision 4).
- Editor-only entries have no citations yet, so none is applied until each has one.
- Author names are claims written by whoever pushed. LoreHub cannot verify them.
- Old reports (v5 and v6) keep the flat view until they are regenerated.

## 13. Revision log

- **Revision 1** (`5b723e6`): findings and four-PR plan.
- **Revision 2** (this):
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
