# G1.4 replay findings and the G1.5 bulk plan

Status: **proposal for review**. Nothing here is implemented. It records what three real
game-jam replays (G1.4) showed and proposes one bulk round of fixes (G1.5) as four focused PRs.

The replays used private repositories. This document contains no repository names, commit
messages, author names or asset names from them: only aggregate figures, the shape of each
problem, and synthetic examples. The full per-run reports stay with the owner.

## 1. What was run

One real jam repository per engine, each imported with `lorehub-git-import` into an empty
repository on a disposable loopback Lore 0.15.0 server, verified with `verify --content`, then
reported on through `lorehub-admin enqueue-revisions` and the ordinary supervised runner (discovery
off). LoreHub main `5b712e7`, Node 22.23.5, Windows 11. No code was changed for the runs.

| | Unity | Godot | Unreal |
|---|---|---|---|
| Engine version | 2022.3 | 4.4 | 5.6 |
| First-parent commits (merges flattened) | 60 (15) | 68 (46) | 53 (45) |
| Content to upload | 59 MiB | 46 MiB | 2,429 MiB |
| Git LFS objects | 0 | 0 | 0 |
| Blockers / omissions | none / none | none / none | none / none |
| Import (bounded batches) | 3 × 20, ~10 s | 3 × ≤25, ~8 s | 4 × ≤15, ~135 s |
| `verify --content` | all match, 13 s | all match, 9 s | all match, 39 s |
| Report jobs (bounded batches) | 60/60 succeeded, ~75 s | 68/68, ~63 s | 53/53, ~67 s |
| Slowest report | 1.0 s | 1.05 s | 3.2 s |
| Baselines | 1 root + 59 first-parent, exact | 1 + 67, exact | 1 + 52, exact |

**Infrastructure verdict:** import, verification, bounded enqueue and processing worked on all
three with no failure, retry or manual repair. Coverage and baselines were cross-checked against
the import mapping: exactly one job per imported revision, each against the previous revision.

## 2. What the reports showed

| | Unity | Godot | Unreal |
|---|---|---|---|
| Modified engine files compared | 79 diffed, **41 failed** | 165 diffed, 0 failed | 297 diffed, 0 failed |
| Report status | 26 ok / 34 partial | 68 ok | 18 ok / 35 partial |

**Useful (the product working):** prefab tuning reads as `speed 2 → 4`, `range 5 → 7`; a Godot
`max_vertical_velocity 3500.0 → 2250.0`; collision shapes changing type; Blueprint `Node added`,
`Link rewired`, `Variable added`; and a real regression caught in review (a camera-follow target
reset to none). Code diffs (`Show text diff`) are correct.

**Owner verdict on the change view:** it is far from "open the changed file and see what
changed". Changes are a flat list of one-line, engine-internal strings, with no sections, no
formatting and no plain-language translation. A **large UI overhaul** is needed (section 4, PR 3).

### 2.1 Defects

| Id | Defect | Effect in the replays |
|---|---|---|
| D1 | Unity reader refuses a single-quoted value whose closing quote is at column 0. Unity writes exactly that when a string ends with a line break (TextMeshPro text). `packages/unity-diff/src/read.ts:580` requires continuation lines to be indented deeper than the key. | 37 of 49 modified-scene comparisons failed whole ("could not be read by its handler"). Found in 38 of 211 distinct Unity YAML files; the lone closing quote was the only column-0 shape present. |
| D2 | Unity nested sequences (`- - {x: …}`, written by PolygonCollider2D `m_Points.m_Paths`) are refused by design, which fails the **whole file**. | 17 comparisons (scenes and prefabs). |
| D3 | `lore-client` returns `author: null` always (`browse.ts:139`), though the importer writes `created-by`. | Every commit reads "Author not recorded by Lore"; the repositories had 3–5 contributors. |

Synthetic reproductions (both return `error` from `diffBytes` on main):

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

Measured on a scratch copy of the reader (not in the repository): accepting a closing quote, and
only a closing quote, below the indentation at that one check turned 24 of the 41 failed Unity
comparisons into results (18 ok, 6 partial; 3,596 previously hidden changes). All 17 remaining
failures were D2.

### 2.2 Readability problems (correct output, hard to read)

| Engine | Problem |
|---|---|
| All | Flat one-line changes, no grouping by object; identical changes repeated instead of folded; jargon (`(not stored)` for "field absent on that side", `placeholder for <id>`). |
| All | A commit touching only code is headed "No changes listed · 1 not supported"; the line diff is one click per file. "Not everything could be compared" shows on almost every commit. |
| All | Sidecar files (`.meta`, `.uid`, `.import`) double the file list. Added files show only their name. |
| Unity | GUIDs instead of asset names (`script 1a2b…`, `{fileID…, guid…}`), although the `.meta` in the same revision names them. A prefab-source swap of 6 objects listed 154 lines (142 the same overrides re-keyed). Whole 32-entry lists printed where one element changed. |
| Godot | `TileMapLayer.tile_map_data` printed as base64 `PackedByteArray(…)` (32 summary lines): level edits are unreadable. Auto-named runtime nodes (`@Area2D@NNNN`) renumbered on save produced 338 add/remove lines for a no-op. Editor state (`frame_progress`) and whole `SpriteFrames` arrays. |
| Unreal | World diffs are flat object lists mixing actors with sub-objects (ArrowComponent, MaterialInstanceDynamic). Editor state (`EditorViews` camera, `LightingGuid`, `bLocked`). Component edits appear as `InheritableComponentHandler` records. Every non-Blueprint class is `partial` by the verified-list policy, so 35 of 53 commits carry the incomplete badge plus walls of "some properties not decoded". |

### 2.3 Coverage gaps (by design today)

`project.godot` (23 edits), Unreal `.ini` config (5), Unity `.anim`/`.controller` (6, Unity YAML).

### 2.4 Cosmetic

The inventory counts the empty blob as a distinct content; verify does not upload or byte-compare
it (it is checked by size): 581 vs 580. The date labelled "committed" is the Git author time.

## 3. A key fact for the plan

Unity and Godot **stored reports already hold structured changes**: each change is
`{op, kind, target, field?, before?, after?, text}` (checked in the stored envelopes). The API
projection sends the browser only their summary lines; it projects structured events for
`uasset-diff` only (`apps/api/src/report-projection.ts`). Unreal events already carry the full
object path in `name` (`Level.PersistentLevel.Actor.Component`).

So the sectioned UI can be built on **existing reports** through an additive API projection: no
report-format change, no regeneration for the UI work. Only changes to what a handler outputs
(PR 1) need a processor version bump.

## 4. The plan: four focused PRs

Each PR: focused tests only (D028/D030), checked against the three replays on the local stack
before it opens, independent review, owner merge. No new service, scheduler, SDK upgrade or
infrastructure.

### PR 1: Handler output fixes (processor version 5 → 6)

- D1: accept a closing quote (only) below the continuation indentation in `scanQuoted`.
- D2: a nested sequence no longer fails the file: the field holding it is left out of the
  comparison and the file is `partial`, with a warning naming the field (option a). Supporting
  the shape (sequence of sequences of flow mappings) is option b, deferred.
- Godot `tile_map_data`: instead of the base64 value, a decoded summary: cells added, removed and
  changed (Godot 4.3+ layout: a 2-byte format header, 12 bytes per cell). An unknown format keeps
  today's behaviour with a warning.
- Tests: the two synthetic files above, plus a resaved-tile fixture; the existing suites of the
  three handlers.
- Processor version 6 with the coordinated regeneration used before (`lorehub-admin enqueue`);
  v5 reports keep being read.

### PR 2: API projection and authors (no processor bump)

- Project the stored structured changes of `godot-diff` and `unity-diff` (`target`, `field`,
  `before`, `after`, `op`, `kind`) into the report response, within the existing response budget
  and cut rules, as an additive field. Older clients ignore it.
- Authors: `lore-client` reads `created-by` (and `committed-by`) from revision metadata; history
  and revision pages show it (D3). "committed" label becomes the right word for the time shown.
- Tests: projection budget and cut cases, malformed-change handling (unchanged fail-closed
  validation), metadata read.

### PR 3: The change view overhaul (web only)

Built from Primer components, following GitHub's file-diff layout rather than inventing one.

- **Sections per file:** Unity GameObject → component → field; Godot node path → property;
  Unreal actor → component → property (grouped from the object path); Blueprints keep their
  graph grouping.
- **Plain-language rows:** typed rendering per change kind ("Signal `area_entered` no longer calls
  `_on_area_entered`", "Collision shape: Rectangle → Capsule", "Added instance of `hazard.tscn`"),
  values formatted (vectors, colours as swatches, numbers aligned), before → after columns.
- **Folding:** identical changes on many targets fold into one row with a count and "show all"
  (the 338-line and 154-line cases).
- **Editor-only changes** (a display list: `EditorViews`, `LightingGuid`, `frame_progress`,
  lock and visibility flags) go to a collapsed section, never hidden.
- **Honest headlines:** a text file counts as "text diff: +5 −1", with small diffs expanded;
  "not verified yet" becomes a per-file footnote instead of the commit's incomplete badge;
  decoding warnings collapse into one note per file.
- **Sidecars** grouped under their asset; **authors** shown (from PR 2).
- Tests: pure tests for grouping, folding and formatting rules (component tests stay off under
  D030 until the UI settles).

Synthetic before/after for one Godot scene:

```
Today                                         Proposed
external resource res://items/pickup.tscn …   Level.tscn: 1 node added, 21 connections removed
node Pickup: added (instance of …)            ▸ Pickup        new instance of pickup.tscn
node Pickup/CollisionShape2D: added …           CollisionShape2D  shape → new RectangleShape2D
sub-resource RectangleShape2D …: added          Editable children  on
connection Tiles/Hazard.area_entered → …       ▸ Connections removed
connection Tiles/@Area2D@1001.area_entered …    Hazard      area_entered → _on_area_entered
connection Tiles/@Area2D@1002.area_entered …    19 auto-generated Area2D nodes
… (19 such lines)                                            area_entered → _on_area_entered  [show all]
```

### PR 4 (optional, separate owner decision): coverage

`project.godot` and Unreal `.ini` (key/value configuration), Unity `.anim`/`.controller`. This is
parser expansion; it waits for an explicit go.

### Later, needs its own short design

- Unity GUID → asset path: a handler sees one file; naming a GUID needs the revision's `.meta`
  files. Options: the producer passes a GUID index to the handler, or the API resolves at display
  time. Large readability gain; not in this round unless chosen.
- Unreal component edits stated as "component X changed type / became root" instead of
  `InheritableComponentHandler` records.
- Collapsing re-keyed overrides on a Unity prefab-source swap.

## 5. Decisions for the owner

1. Approve the four-PR split and order (PR 1 → PR 2 → PR 3; PR 4 separately).
2. D2: option a (leave the field out, file `partial`) now, b later?
3. Editor-only changes: collapsed section (proposed) rather than hidden.
4. "Not verified yet" as a per-file footnote rather than making the commit `partial`. This changes
   what `partial` means in the UI only; the stored status is unchanged.
5. PR 4 coverage now or later; GUID resolution in this round or later.

## 6. Non-goals

No new service, scheduler, SDK upgrade or deployment; no change to import, jobs or publication;
no inferred renames or moves; no AI-written summaries; no Unity editor or Godot runtime
integration.
