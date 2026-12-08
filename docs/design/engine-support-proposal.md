# Proposal: wider asset coverage — remaining Unreal classes, Godot and Unity

Status: **PROPOSAL ONLY. Nothing here is approved, authorized or implemented.**
Decisions are numbered **ES-n** in section 9. Every one of them is subject to
owner approval; reviewer recommendations recorded here are not approvals.

- Code baseline: main `809c0ae` (PR #34 merged). Planning read at `6fbb11d`.
- Planning lists "broader Unreal asset/property support" and "multi-engine
  support" as v1 non-goals. Changing that is ES-1.
- This revision answers the first review (F085–F089):

| Finding | Change | Sections |
|---|---|---|
| F085 | Track U now declares its comparison domains, separates export-native hashes from bulk data outside the exports, treats absent values as unknown, sets conservative status and identity rules, and gives measured coverage of the 200 files. | 1, 2 |
| F086 | Engine-neutral integration with the API projection, counts, outcome and filter, as a gate before Godot or Unity support is advertised. | 3 |
| F087 | Godot: id precedence, mixed-version fallback, duplicates, sub-resource matching, meaningful order. | 4 |
| F088 | Unity: lossless fileIDs, full references, prefab-instance-scoped overrides, `objectReference`, unresolved references. | 5 |
| F089 | Processor-version upgrade policy: old reports, queued jobs, worker compatibility, no automatic regeneration. | 6 |
| — | Measurable acceptance criteria per track, within the existing resource limits and D028. | 2.7, 4.6, 5.6, 7 |

## 1. Evidence

**Method.** These are scratch measurements, not product code. The existing
decoder (`loadPackage`, vendored `parsePackageTables`) was run on the r4 side of
the 200 files the pilot's r4 report marked `unsupported`, taken from the local
pilot working copy. For the r3 side, the UE 5.8 template copy with the same file
name stands in. This is the same proxy as PR #34. For these 200 files it is
**not verified** to equal r3, and it includes an engine-version resave. No asset
is committed.

**Format gate.** 200 of 200 r4-side files pass the format gate (UE5 package
version 1012–1018) and their tables decode. Only one file has export decode
errors: NiagaraSystem, with 4 of 161 objects. 168 of 200 have a unique,
loadable template copy. The other 32 have no unique name match or are in an
older package format: at least one template copy is UE 5.0, which the gate
rejects.

**Where the bytes are** (share of file bytes):
- **Tagged properties:** the export's script-serialization range, which the decoder reads.
- **Native tail:** the rest of the export's serial range, which the decoder hashes as `native` (`package.ts`).
- **Outside exports:** summary, name/import/export tables, thumbnails, and bulk data and the payload trailer after the exports. None of this is compared today.

*Measured during Track U* (all 461 `.uasset` files of the pilot working copy): thumbnails and
the asset registry data sit in the header, before the first export, not after the exports. No
file has a gap between or an overlap of export ranges. The region after the exports is in
practice the 4 bytes before the payload table, and texture and mesh payloads are in the package
trailer (from `PayloadTocOffset` to the end of the file). The implemented domains and their
labels are in [format-support.md](../format-support.md#generic-comparison).

| Class | Files | Props | Native tail | Outside exports | Objects with undecoded values | Template pairs: differ in props / native / outside-after-first-export |
|---|---|---|---|---|---|---|
| AnimSequence | 97 | 95% | 1% | 4% | 306 / 1129 | 97 / 1 / 0 of 97 |
| Texture2D | 23 | 0% | 0% | 100% | 22 / 46 | 14 / 2 / 16 of 17 |
| StaticMesh | 18 | 7% | 22% | 71% | 18 / 138 | 7 / 16 / 16 of 16 |
| MaterialInstanceConstant | 12 | 23% | 0% | 77% | 0 / 36 | 7 / 0 / 0 of 9 |
| Material | 11 | 42% | 0% | 57% | 165 / 324 | 8 / 0 / 0 of 8 |
| InputAction | 6 | 5% | 0% | 95% | 0 / 11 | 0 / 0 / 0 of 1 |
| SkeletalMesh | 5 | 0% | 74% | 26% | 5 / 28 | 5 / 5 / 5 of 5 |
| Skeleton, PhysicsAsset | 4, 4 | 40%, 88% | 22%, 1% | 38%, 11% | 0, 23 | 0/3/0 of 3; 1/0/0 of 4 |
| 12 other classes | 20 | — | — | — | — | — |

*Corrected during Track U:* this row said 13 classes and 30 files, which made the table sum to
210. Recounted on the same r4 report, the other classes are InputMappingContext 3;
AimOffsetBlendSpace, AnimMontage, World, UserDefinedStruct, EnvQuery and StateTree 2 each;
BlendSpace, NiagaraSystem, MaterialFunction, DataTable and SoundWave 1 each: 12 classes, 20
files, 21 classes and 200 files in all.

**What this shows.**
- **Bulk payloads are mostly outside the exports.** Texture pixels and sound
  data sit after the exports (Texture2D and SoundWave: 100% outside), and so
  does most mesh geometry (StaticMesh: 71% outside). The native-tail hash
  does not cover them. SkeletalMesh is the exception: its data is mostly in
  the native tail (74%).
- **Animation data is mostly in properties** (95%), much of it undecoded byte
  arrays.
- **Some pairs differ only in the header and tables** (InputAction, DataTable,
  SoundWave). A generic diff would honestly say "no semantic changes; bytes
  differ in data LoreHub does not compare".
- **Resave noise is large.** All 97 AnimSequence pairs differ in the same three
  properties (`MovieScene.EditorData`,
  `MovieSceneControlRigParameterSection.ControlRigClass` →
  `ControlRigAssetReference`, `FKControlRig.IsControlActive`). This is an
  engine migration, not an edit. Materials differ in every
  `MaterialEditorOnlyData` input. A generic handler would report these
  truthfully, so its value on r4-like resave revisions is low. It is useful on
  real edits (MIC parameter overrides, notifies, input settings, texture
  settings), which must be shown with authorized edit pairs (2.7).

## 2. Track U: a generic Unreal comparison (recommended first)

For packages that pass the format gate and whose class has no dedicated
snapshot. Blueprint, AnimBlueprint and BlackboardData behaviour does not change.

### 2.1 Comparison domains

Every generic result records, per file, which domains it compared and how
(bytes per domain, as measured above), so coverage is data, not a claim:

| Domain | How compared | Reported as |
|---|---|---|
| Export identity | Unique object path (`objectPath`), class path | Object added / removed / class changed |
| Tagged properties | Decoded values. A value the decoder can't read is kept as its byte hash (`$unparsed`). | Property changed, or changed (undecoded value) |
| Large arrays | Above a fixed element count, an array is compared as hash + length, not element by element (the AnimSequence key arrays) | Changed (N → M elements) |
| Native tail | Hash of the export's bytes after its properties (as today) | Native data changed (not decoded) |
| Outside exports, after the first export | Hash of thumbnails, bulk data and payload trailer | Package data outside objects changed (not decoded) |
| Summary, name/import/export tables | Not compared directly. Their effect shows through references and paths. | Covered only by `identical` |
| Sidecar files (`.ubulk`, `.uptnl`) | Not part of this file. They are separate changed paths with their own outcome. | — |

A file whose bytes differ while every compared domain is equal gets the
existing wording: "No semantic changes (bytes differ in data LoreHub does not
compare)". It never gets "No changes".

### 2.2 Status

- **error:** tables don't decode, or the input can't be read (as today).
- **unsupported:** the format gate fails (version, cooked, unversioned), with
  the reason (as today).
- **partial:** any export fails to decode, an object path is duplicated, a
  value is undecoded, or opaque domains hold data. That last case is a
  non-empty native tail or outside-export region, or a large array compared by
  hash only. Warnings say which.
- **ok:** only for a class on a **verified list**, and only when its opaque
  domains are empty or equal. A class joins the list only with the evidence in
  2.7 (an authorized edit pair and a plain resave pair) recorded in
  `format-support.md`.
- **No class becomes `ok` automatically.** The list starts empty.

### 2.3 Identity

- Exports are matched by full object path. Any path that occurs twice on one
  side cannot be matched: it is left out and the status is `partial`, as the
  existing `duplicateIds` rule does.
- A renamed or moved export is reported as removed plus added. No rename is
  inferred from content, class or position.
- Keyed arrays are used only where the key is a declared stable property (as
  `ShowPinForProperties` in PR #34), each listed. Everything else is matched
  by index and reported as index changes.

### 2.4 Absent and default values

Unreal does not save a property equal to its class default, and a generic
handler doesn't know that default. A property saved on one side only is
reported as "saved value → not saved (class default, value unknown)", never
with an inferred value. `diff.ts` currently infers a bool's complement when
the variable is known (lines 130–144). The generic path always uses the
unknown mode. Existing Blueprint and Blackboard behaviour stays as it is.

### 2.5 Exclusions

- None at first.
- A class-specific exclusion is added only for a property shown, by a plain
  resave pair, to change without an edit and to be derived data.
- Each exclusion is listed in `format-support.md` with its evidence.
- Each result counts excluded properties in a warning. Exclusions never apply
  across classes by name pattern.

### 2.6 Limits

No new limits; the configured ones apply. With the values in
`docs/runner.md`'s example these are `maxHandledFiles` 500, `maxFileMiB` 64,
`maxDownloadMiB` 2048 per job and `heapMiB` 1024. The wall clock is 10 min,
and the stored report cap is 16 MiB with 1,000 summary lines. The largest r4
file is 19.9 MiB (a Texture2D). Hashing the outside region is linear and
read-only.

### 2.7 Acceptance criteria (Track U)

1. **Every file gets an outcome.** On the 200 r4-side files, each gets exactly
   one of ok / partial / unsupported / error. Counts are reported per class
   and per status, together with per-domain byte coverage.
2. **Plain resave.** For each of the six largest classes (AnimSequence,
   Texture2D, StaticMesh, MaterialInstanceConstant, Material, InputAction), an
   authorized resave pair with no edit, saved by the same engine version, is
   measured. Its property events are either zero or listed as candidate
   exclusions, each with its evidence.
3. **One edit, one event.** For the same classes, an authorized pair with one
   edit gives exactly one property event naming the edited property. Examples
   of such edits: a MIC scalar parameter, a texture compression setting, an
   InputAction value type, an added anim notify.
4. **Absent values.** A test where one side lacks a saved bool reports
   "value unknown" in the generic path.
5. **Duplicates and renames.** A duplicated object path gives `partial`, with
   those objects left out. A renamed export gives removed plus added.
6. **Bulk only.** A texture pair that differs only in pixel data reports
   "package data outside objects changed" and is `partial`, not `ok` and never
   "No changes".
7. **No regression.** The existing parser tests and the exact ABP sample
   outputs are unchanged.
8. **Within limits.** Peak worker heap on the largest pilot file stays within
   1 GiB. Summary lines stay within the existing caps, and large arrays
   produce one event each.

Validation follows D028: focused parser tests and typecheck, and one suite
before merge. Pilot measurements run in scratch against local copies. No
report is regenerated.

## 3. Engine-neutral integration (gate for Godot and Unity)

**Today.** The API reads structured fields only for `handler ===
"uasset-diff"` (`report-projection.ts`, `uassetResult`). For any other handler:
- `eventCount` is 0, `identical` is null and `assetClass` is null.
- The revision page's "With semantic changes" filter uses `eventCount`
  (`Revision.tsx`), so a Godot or Unity file with real changes would be
  hidden by it.
- The outcome line (`lib/report.ts`, `diffedOutcome`) would read "Compared; no
  change events were recorded".
- `SemanticDetails.tsx` does show the summary lines.

Track U needs nothing here, because it stays inside `uasset-diff`.

**Proposed minimal change** (no UI redesign, no `api-types` change, no stored
report schema change):

1. **A shared result shape.** Every engine handler's `result` carries the
   fields the projection already reads from uasset results:
   - `changes`: an array with one element per summary line, in the same order;
   - `identical`: a boolean;
   - optionally `before.class` / `after.class`, for the outcome's asset label.

   Structured event kinds stay engine-specific and are not projected.
2. **A validated allow-list.** The projection reads these fields for an
   allow-listed set of handler ids (`uasset-diff`, `godot-diff`, `unity-diff`).
   Stored-report validation checks the same fields for those ids. A malformed
   result becomes `malformed_output`, as today.
3. **No UI changes.** `events` stays empty for non-Unreal handlers. The page
   then already renders the summary lines, and the counts, filter and outcome
   work from `eventCount` and `identical`.

**Gate.** Godot or Unity support is not advertised until this is in place,
with tests for each new handler id:
- the projection counts;
- the filter includes files that have changes;
- the outcome text for changes, identical bytes and differing bytes;
- a malformed result goes to error.

A standalone parser package may be built and tested before the gate.

## 4. Track G: Godot text scenes and resources (`.tscn`, `.tres`)

### 4.1 Scope of a first slice

- File descriptor, `[ext_resource]`, `[sub_resource]`, `[node]` (including
  `instance=`, `groups`, `[editable]` paths) and `[connection]` sections.
- Values in Godot's Variant text syntax, parsed losslessly. Numbers are kept
  as their source text.
- Binary `.scn` / `.res` and imported binaries are `unsupported`. `.gd`,
  `.import` and `project.godot` keep their existing line diff.
- No cross-file resolution: an instanced scene's effective contents are not
  computed. Only this file's overrides are reported.

### 4.2 Node identity and precedence

1. **Both sides have `unique_id`** (Godot 4.6+): match by `unique_id` only.
   Two nodes with different known ids are never matched, even if their paths
   are equal; that case reads as removed plus added.
2. **Mixed** (one side has an id, the other has none, for example the first
   save in 4.6 of an older scene): fall back to path matching only for nodes
   whose path is unique on both sides and that lack an id on one side. Each
   such match is counted in one warning ("N nodes matched by path: ids added
   in this revision"). Adding the id is not itself a change event.
3. **Neither side has ids:** match by path. A rename or move is removed plus
   added, never inferred.
4. **Fail closed.** A duplicate `unique_id` in a file, a malformed id, or a
   duplicate path (should not occur) leaves those nodes out, and the status
   is `partial`. No match is ever inferred from content.

### 4.3 Resources

- **External resources** are compared by what they point to: `uid://` when
  present, otherwise `path`, plus `type`. The local `id` is ignored, so
  renumbering alone is no change. A reference whose uid is the same but whose
  path differs reports the path change.
- **Sub-resources** have no external path or UID. Their local `id` may change
  on resave; this is unverified (4.6, item 6). Matching, in order:
  - Referenced exactly once on each side, from the same matched owner and
    property: matched through that reference, the same way Unreal subobjects
    are matched by outer path.
  - Otherwise matched by equal local `id` and `type`.
  - Otherwise reported as removed and added.

  Never matched by content.
- **Shared or cyclic** sub-resource references are compared as references,
  not expanded. Nesting depth is bounded.

### 4.4 Ordering

- **Sibling order is meaningful** (it is the scene tree order): a change in the
  relative order of matched siblings is one "moved to position n" event.
- **Connections** are keyed by (from, signal, to, method).
  - `flags`, `binds` and `unbinds` are fields; `binds` is ordered.
  - Order between connections is not reported.
  - A duplicate key gives `partial`.
- **Values:** arrays are ordered and dictionaries are keyed. `groups` is
  treated as a set; this is listed as a decision in ES-4.
- **Section order** of ext and sub resources is not meaningful.

### 4.5 Fixtures

Fixtures come from a script that drives the headless Godot editor at pinned
versions (4.6.x, and one pre-4.6 for mixed cases). The editor and the generated
files are MIT, with their provenance (version, script) committed. No external
demo content is assumed.

### 4.6 Acceptance criteria (Track G)

1. **Rename and move with ids.** In a 4.6 scene, renaming a node and moving a
   node each give one event, matched by `unique_id`.
2. **Rename without ids.** In a pre-4.6 scene, a rename gives removed plus
   added.
3. **First 4.6 resave.** The first 4.6 resave of a pre-4.6 scene gives one
   warning and no per-node events.
4. **Duplicate ids.** A duplicate `unique_id` gives `partial`, with those nodes
   left out.
5. **Resource renumbering.** Renumbering external resources alone gives no
   change events. Re-numbered sub-resource ids alone (same owner and property)
   give no change events.
6. **Verification first.** Before implementation starts, record from the
   pinned editor:
   - whether `unique_id` survives every save;
   - whether sub-resource ids are stable across resaves.
7. **Order and connections.** A sibling reorder gives one order event. A
   connection's `flags` or `binds` change gives one field event.
8. **Bad input.** A binary file gives `unsupported`. Malformed text gives
   `error` with no throw, with bounded depth and size.
9. **Integration.** The section 3 integration gate passes for `godot-diff`.
10. **Validation.** D028: focused tests and typecheck, one suite before merge.

## 5. Track Y: Unity text-serialized assets (`.unity`, `.prefab`, `.asset`, `.mat`)

### 5.1 Scope of a first slice

- Documents with the header `--- !u!<classID> &<fileID>`, including the
  `stripped` suffix.
- Projects in Binary or Mixed serialization produce binary files, which are
  `unsupported`.
- `.meta` files keep their line diff.
- Animator `.controller` and `.anim` files are a later slice.

### 5.2 Identity and references, lossless

- **fileIDs are kept as decimal strings,** never as JS numbers. They are
  signed 64-bit and routinely exceed 2^53. Every object is matched by fileID;
  a duplicate fileID gives `partial`, with those objects left out.
- **A reference is the full triple** `{fileID, guid, type}`, compared as a
  whole; a local reference has no guid.
  - A guid change alone is a change.
  - `{fileID: 0}` is "none".
  - A local reference to a fileID absent from the file is reported as an
    unresolved reference, as a warning.
- **Readable locations** (`Player > Camera`) come from GameObject `m_Name` and
  the Transform parent and children references, and only when those resolve
  within the file. Otherwise the fileID is shown.
- **Script references** (`MonoBehaviour.m_Script`) are shown as raw guids
  (ES-5). There is no cross-file index in the first slice.

### 5.3 Prefab instances

- **Each `PrefabInstance` is an entity, keyed by its own fileID.** It has these
  parts:
  - its source prefab reference;
  - its parent transform;
  - its modification list;
  - the removed and added sets: `m_RemovedComponents`,
    `m_RemovedGameObjects`, `m_AddedGameObjects`, `m_AddedComponents`, each
    absent in some versions.

  The modification container is spelled `m_Modification` in newer versions
  and `m_Modifications` in older ones; both are read.
- **Each modification** is keyed by (instance fileID, `target` triple,
  `propertyPath`).
  - Both `value` (kept as its source scalar text) and `objectReference` (a
    reference triple) are compared.
  - A duplicate key within one instance gives `partial`.
  - Modifications are scoped to their instance, so the same target and path
    under two instances are separate entries.
- **The removed and added sets** are sets of reference triples.
- **Stripped objects** are reported only as placeholders (fileID,
  `m_CorrespondingSourceObject`, `m_PrefabInstance`), never as objects with
  properties.
- There is no effective-prefab resolution: what a target refers to inside the
  source prefab is not looked up.

### 5.4 Parser safety

- A bounded parser for Unity's YAML subset, not a general YAML loader.
  - No alias or anchor expansion.
  - No custom tag constructors; `!u!` is parsed as data.
  - Limits on document count, nesting depth and scalar length, inside the
    existing file and heap limits.
- Over a limit: `error` with a fixed message; never a partial silent result.

### 5.5 Fixtures

- Hand-written fixtures following Unity's documented format are committed,
  with their provenance.
- Unity sample content is not assumed to be redistributable.
- Before support is advertised, at least one real editor-saved pair (scene,
  prefab, variant) is verified locally and not committed. This depends on a
  Unity install (ES-7).

### 5.6 Acceptance criteria (Track Y)

1. **Lossless fileIDs.** fileIDs beyond 2^53, and negative ones, round-trip
   exactly as strings.
2. **References.** A reference that differs only in guid, or only in type,
   gives one change event.
3. **Overrides.** Override add, remove and change are keyed per instance.
   - A `value` change gives one event.
   - An `objectReference` change gives one event.
   - The same target and path under two instances stay separate.
   - A duplicate key gives `partial`.
4. **Removed and added sets.** Their changes are reported as set
   differences.
5. **Stripped and unresolved.** Stripped placeholders are never reported as
   objects with properties. An unresolved local reference gives a warning.
6. **Bad input.** A binary file gives `unsupported`. An over-limit or
   malformed file gives `error`, with no throw and no alias expansion.
7. **Real pair.** At least one real editor-saved pair is checked before
   support is advertised.
8. **Integration.** The section 3 integration gate passes for `unity-diff`.
9. **Validation.** D028: focused tests and typecheck, one suite before merge.

## 6. Processor version and upgrade policy

**Today:**
- `PROCESSOR_VERSION` is part of the report key and the job key. It must be
  bumped when handler behaviour can change a stored report (`key.ts`).
- The API looks up reports only for the current version (`reports.ts`). A
  report from an older version shows as missing, with
  `otherProcessorVersions` listed and the text "A report from processor
  version N exists, but this version of LoreHub doesn't show it"
  (`ReportPanel.tsx`).
- A runner claims only jobs whose version equals its own (`inScope`,
  `transition.ts`).
- Discovery checkpoints are per branch, not per version.
- `docs/operations.md` says reports from an older processor version "stay
  served". That disagrees with the code, which lists them but does not serve
  them. It should be corrected in the first implementation PR; it is not
  edited here.

**Proposed policy (ES-6):**

1. **Bump the version in each behaviour-changing handler release:** Track U,
   G and Y each bump once.
2. **Old reports stay stored and are never deleted or rewritten
   automatically.** The page keeps the existing explicit "older version
   exists" state, worded as regeneration-needed. Serving the older report
   behind a "made by an older version" banner is an optional later choice
   (ES-6b), not part of this policy.
3. **No automatic regeneration.** After a bump, discovery enqueues only new
   revisions; the checkpoint is not reset. Older revisions are regenerated
   only by explicit `lorehub-admin enqueue` / `replace` for chosen
   revisions.
4. **Queued and running jobs at upgrade.** Old-version jobs can never be
   claimed by a new runner. The upgrade procedure in `operations.md` gains
   these steps:
   - before stopping, wait until no job is queued or running (or cancel the
     remaining ones with `lorehub-admin cancel`);
   - after the upgrade, re-enqueue only revisions the owner chooses.

   Proposed small code change in the Track U PR: the API logs at start, and
   shows in admin status, the number of queued jobs whose version is not
   current, so stranded jobs are visible.
5. **Worker compatibility.** A runner whose `processorVersion` differs from
   the API's gets 204 forever today, which is silent. Proposed: the API
   refuses such a claim with a distinct error
   (`processor_version_mismatch`), so a stale remote runner is visible.
   Runners and API are upgraded together, as the existing procedure already
   does.

## 7. Shared rules

- **Packages and boundaries.**
  - One package per engine (`packages/godot-diff`, `packages/unity-diff`),
    independent of Lore, API and UI.
  - Each owns its handler adapter.
  - Handlers are registered in `apps/cli/src/report/handlers.ts`.
  - No plugin framework and no new infrastructure.
- **Same guarantees as the Unreal differ:**
  - deterministic events;
  - identity by declared ids;
  - explicit `partial` / `unsupported`;
  - nothing inferred;
  - absent means unknown unless the format defines a default.
- **Existing limits and trust boundary unchanged:**
  - file count, file size, download budget, worker heap, wall clock, stored
    report size and summary caps;
  - inputs treated as untrusted;
  - fixed error messages.
- **Testing follows D028:** focused tests and typecheck, one suite before
  merge, no matrices.

## 8. Recommended order

| Step | Content | Size | Main uncertainty |
|---|---|---|---|
| 1 | Track U, plus the version-upgrade visibility items in 6.4–6.5 | 1 PR | Resave noise per class; value on real edits |
| 2 | Section 3 integration | 1 small PR | — |
| 3 | Track G first slice | 1–2 PRs | `unique_id` / sub-resource id stability |
| 4 | Track Y first slice | 2 PRs | Real editor pair; prefab override readability |
| later | Dedicated handlers (materials, DataTable, Animator, Control Rig, ...) | per class | Each its own proposal |

Each step needs its own authorization. G and Y are proposed as separate
future milestones, not v1 release gates. This order does not defer other
owner-directed work, such as self-service.

## 9. Decisions requested (all pending owner approval)

- **ES-1. Scope.** Track U as a planned near-term slice; Godot and Unity as
  separately scoped future milestones, not v1 gates. Reviewer recommends this.
  The owner may choose otherwise.
- **ES-2. Order.** U, then integration, then G, then Y, each separately
  authorized. Reviewer: technically sensible.
- **ES-3. Track U rules (revised per F085).**
  - Declared comparison domains with bounded opaque hashes.
  - `partial` while opaque domains hold data.
  - `ok` only for verified classes, starting from an empty list.
  - Absent values unknown.
  - No exclusions without resave evidence.
- **ES-4. Godot rules (revised per F087).**
  - `unique_id` precedence.
  - Path fallback only when the identity is missing and unambiguous.
  - Fail closed on duplicates.
  - Sub-resources matched through their single reference or by id and type.
  - `groups` as a set; connection order not reported.
- **ES-5. Unity scripts.** Raw script guids in the first slice; the
  cross-file index is deferred (T008), subject to F088's reference and
  override rules. Reviewer recommends acceptance.
- **ES-6. Processor version.** The section 6 policy:
  - one bump per handler release;
  - no automatic regeneration;
  - an explicit regeneration-needed state;
  - visible stranded jobs and version-mismatched runners.

  **ES-6b (optional):** serve older reports with a banner.
- **ES-7. Fixtures.**
  - Self-generated, redistributable fixtures with provenance and pinned
    editor versions.
  - A real editor-saved Unity pair before Unity support is advertised.
  - No external sample licence assumed.
  - Unreal edit and resave pairs stay local-only, as now (T006).

## 10. Not proposed here

- Editor plugins, and builds or imports run by LoreHub.
- Visual scene or graph rendering.
- Binary Unity or Godot formats.
- Decoding bulk data.
- Cross-file effective prefab or scene resolution.
- Generalized structured events in the API.
- Any UI redesign.
- Regenerating existing reports.

## References

- Godot TSCN format, including `unique_id` (4.6+) and file UIDs:
  https://docs.godotengine.org/en/latest/engine_details/file_formats/tscn.html
- Unity text scene format:
  https://docs.unity3d.com/Manual/FormatDescription.html
- Unity YAML prefab serialization (PrefabInstance, `m_Modification`, stripped
  objects): https://docs.unity3d.com/Manual/yaml-prefab-serialization.html
- Unity `PropertyModification` (`target`, `propertyPath`, `value`,
  `objectReference`):
  https://docs.unity3d.com/ScriptReference/PropertyModification.html
