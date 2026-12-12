# unity-diff: Unity text-serialized scenes, prefabs, assets and materials

`packages/unity-diff` compares two versions of a Unity `.unity`, `.prefab` (variants included),
`.asset` or `.mat` file saved as text (Force Text serialization). It reports one line per
change. It is Track Y2. The contract it implements, and the evidence behind it, are in
[design/unity-diff-research.md](design/unity-diff-research.md), section 9 (owner decisions
Y-D1 to Y-D14).

Like the other differs, it is standalone. It needs no Unity editor, no Lore, no network and no
web app, and it adds no dependency. `@lorehub/core` is a type-only dependency, for the handler
adapter.

```sh
npm run diff -- before.unity after.unity        # one line per change
npm run diff -- --json before.prefab after.prefab  # the UnityDiffResult
```

```ts
import { diffBytes, formatText } from "@lorehub/unity-diff";
const result = diffBytes(beforeBytes, afterBytes, { path: "Assets/Main.unity" }); // never throws for bad input
```

LoreHub registers it as the `unity-diff` handler (`apps/cli/src/report/handlers.ts`), from
processor version 5.

**Engine versions.** Only files saved by Unity 6000.3.19f1 were verified (the committed
fixtures). Other Unity 6 and 2022.3 files use the same format as far as the research could
establish, but they were not tested. Files from before 2018.3, which lack `SceneRoots` and the
added and removed sets, were not tested either. A structure that differs from the one modelled
here gives `partial` or `error`, never a silently wrong diff; how often that happens on other
versions is unknown.

## What is read

| Read | Not read |
|---|---|
| `.unity`, `.prefab`, `.asset`, `.mat` in Unity's text format: `%YAML 1.1` and `%TAG !u! tag:unity3d.com,2011:` lines, then `--- !u!<class> &<fileID> [stripped]` documents | Binary serialization under these extensions (a NUL in the first 8 KiB, or no directive lines): `unsupported` |
| Every document's properties: block mappings and sequences, flow references and vectors, plain, single- and double-quoted scalars | The prefab format from before Unity 2018.3 (`Prefab:` documents, `m_PrefabParentObject` / `m_PrefabInternal` engine fields): `unsupported` |
| Modelled classes (below) and every other class, compared generically by property | `.meta`, `.anim`, `.controller`, `.overrideController`, `.mask`, `.asmdef`, scripts and every other file: no handler, so their existing text diff is unchanged |
| References as written: `{fileID: N}` and `{fileID: N, guid: G, type: T}` | Other files' contents: prefab sources, scripts, materials referenced by guid (no cross-file resolution) |

Statuses (precedence `error` > `unsupported` > `partial` > `ok`, so a file takes the stronger of
its two sides' outcomes):

- `ok`: everything was compared.
- `partial`: something was left out or compared generically, and `partialReasons` says what,
  one reason per cause, with a count and up to three examples.
- `unsupported`: binary, not Unity text, or the legacy prefab format.
- `error`: malformed text, or a reader limit exceeded, with the side, the line and a fixed
  reason. It never throws, and never echoes input text.

### Reader rules

The reader is a strict reader of the subset Unity writes (research 9.2), not a YAML library.
It refuses what Unity never writes instead of skipping it.

- **Input gate, in order:** size (64 MiB, before any decoding); one leading UTF-8 BOM removed;
  a NUL in the first 8 KiB is `unsupported`; the two directive lines must match exactly (LF or
  CRLF), else `unsupported`; then strict UTF-8 (`TextDecoder` with `fatal`), so overlong,
  surrogate-encoded and truncated sequences are `error`; then a NUL anywhere, or a lone CR,
  is `error`. A second BOM is not Unity text.
- **Headers:** class ids are canonical unsigned 32-bit decimal; fileIDs are canonical signed
  64-bit decimal (no leading zeros, no `-0`, within ±2^63). Each header needs a type line
  (`GameObject:`; `Type: {}` for an empty body).
- **Keys:** block and flow keys are plain, at most 1,024 characters, and may not start with an
  indicator or be quoted. Flow mappings need a space after `:`.
- **Refused:** anchors, aliases, tags, block scalars, comments, tabs in indentation, complex
  keys, nested sequences, and `: ` inside a plain scalar. A ` #` inside a plain scalar is text,
  as Unity writes it.
- **Scalars:** decoded text. Plain scalars fold continuation lines; quoted scalars fold and
  unescape (YAML 1.1 escapes; `\/`, lone surrogates and code points above U+10FFFF are
  errors). Numbers are never converted, so fileIDs and guids are compared as exact text.
- **References:** a mapping is a reference only when its keys are exactly `{fileID}` or
  `{fileID, guid, type}` (any order) with plain, canonical values (a lowercase 32-hex guid, a
  decimal type). Any other mapping with a `fileID` key is a malformed reference: compared as
  data, and the result is `partial` (Y-D14).
- **Repeated keys:** the first value is kept, the key is compared on neither side, and the
  result is `partial` (Y-D11).

## Identity and matching

Nothing is matched by name, position, class or content, and no rename or move is inferred.

**Documents** are matched by exact fileID text. A fileID that appears in more than one
document on either side leaves every document with it out on both sides (`partial`). Nothing is
claimed added or removed for it. A class change under one fileID is a removal plus an addition.

**Stripped placeholders** (`--- !u!4 &N stripped`) are references into a prefab instance. They
are compared by their three references only, never as objects with properties. A placeholder
becoming a full object, or the reverse, is reported and makes the result `partial`.

**Prefab instances** (class 1001) are compared within their own instance, never resolved:

| Part | Keyed by | Lines |
|---|---|---|
| `m_Modifications` overrides | (target fileID, guid, type, `propertyPath`), an exact tuple | Added, removed (a revert), value changed, `objectReference` changed |
| `m_RemovedComponents`, `m_RemovedGameObjects` | The reference triple | Added to or removed from the set |
| `m_AddedGameObjects`, `m_AddedComponents` | `addedObject` (Y-D3) | Added, removed; target and `insertIndex` compared |
| `m_TransformParent`, `m_SourcePrefab` | | Compared as references |

An override's target is shown as written, a `{fileID, guid, type}` triple in another file. The
effective prefab contents are never claimed. A repeated override or set key leaves all of its
entries out on both sides (`partial`). An instance whose modification structure does not have
the modelled shape is compared generically, with its overrides and sets left out (`partial`).

**Ordered reference lists** (Y-D9): `GameObject.m_Component`, `Transform.m_Children` (and
RectTransform's) and `SceneRoots.m_Roots`. Membership and order are reported separately: an
insertion gives a membership line only, a move gives an order line only, both give both. The
moved members are those outside a longest common subsequence (O(n log n)). A list with a
repeated member is compared whole (`partial`).

**Keyed lists** (Y-D8): only Material `m_SavedProperties` `m_TexEnvs`, `m_Floats`, `m_Ints`
and `m_Colors`, keyed by each entry's single key. Lists with the same names anywhere else stay
ordered and are compared whole.

**Everything else:** block mappings are compared key by key (recursively); sequences, flow
values and scalars are compared whole, so a changed array is one line.

**Zero sign** (Y-D4, narrowed): in Transform (class 4) `m_LocalRotation.x/y/z/w` only, a
plain `-0` equals `0`. This is the only place the fixtures show the editor writing `-0` for an
unchanged value (step 03, a reparent). Each such difference is counted in a warning, and
`identical` stays false (it means byte identity only). Every other `-0` is a change: user
fields, quoted scalars, override values, identity text and the other Transform and
RectTransform fields. See "Deviations".

## Labels

Labels are display only, built lazily for the lines that are kept, and cut at 200 characters
(keys at 40). They never feed matching.

| Object | Label |
|---|---|
| GameObject | Its hierarchy path, from `m_Father` (`Player/Boss`) |
| Component | `<GameObject path>/<class>` (`Player/BoxCollider`); a MonoBehaviour shows its script class from `m_EditorClassIdentifier` (Y-D6), else the script guid |
| Prefab instance | Its parent's path plus the name set by its single `m_Name` override (`Crate`), else `&<fileID>` |
| Object inside an instance | `<instance>[<source fileID>]/…` (`Crate[7418284652805137825]/Extra`) |
| Placeholder | `placeholder for <source fileID> in <instance>` |
| Asset object | `<class> <m_Name>` (`Material Red`, `MonoBehaviour LoreHubY1Data Data`) |

A missing parent, a cycle, or a chain deeper than 1,024 levels falls back to `&<fileID>`, with a
counted warning.

## Representative output

From the committed editor fixtures (`packages/unity-diff/test/fixtures/unity-6000.3.19f1`):

```text
# 01-resave → 02-rename (Main.unity)
Boss: m_Name Enemy → Boss

# 02-rename → 03-reparent (Main.unity); warning: 6 values differ only in the sign of zero
# and are treated as equal (Transform m_LocalRotation)
Player/Transform: m_Children added Player/Boss/Transform; removed Player/Eye/Transform
Eye/Transform: m_Father Player/Transform → none
Player/Boss/Transform: m_Father none → Player/Transform
SceneRoots: m_Roots added Eye/Transform; removed Boss/Transform

# 04-props → 05-components (Main.unity)
Player: m_Component removed Player/BoxCollider
Player/BoxCollider: removed (BoxCollider)
Player/Boss: m_Component added Player/Boss/Rigidbody
Player/Boss/Rigidbody: added (Rigidbody)

# 11b → 12-reorder (Main.unity)
Player/Boss: m_Component order changed (moved Player/Boss/Rigidbody)
SceneRoots: m_Roots order changed (moved Eye/Transform)

# 06-instances → 07-instance-edits (Main.unity), first lines
CrateB: m_Modification.m_RemovedComponents added {fileID: 1868532534564593914, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3}
Crate: m_Modification.m_AddedComponents added Crate[549410728460453990]/Rigidbody (target {fileID: 549410728460453990, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3}, insertIndex -1)
Crate[549410728460453990]/Rigidbody: added (Rigidbody)

# 12-reorder → 13-revert-rename-instance (Main.unity), first lines
CrateC: override m_Name on {fileID: 549410728460453990, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3}: CrateB → CrateC
Crate: override removed: m_LocalPosition.x on {fileID: 2301090245094999387, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3} (was 5)

# 13 → 14-delete (Main.unity), first line
CrateC: removed (prefab instance of {fileID: 100100000, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3}, 12 overrides)

# 03 → 04-props (Red.mat, Data.asset)
Material Red: m_SavedProperties.m_Colors._Color {r: 1, g: 0, b: 0, a: 1} → {r: 0, g: 1, b: 0, a: 1}
MonoBehaviour LoreHubY1Data Data: count 3 → 4
```

Unchanged resaves (`00` → `01`, the second session's resave, and the scene resaved after a
source-prefab edit) are byte-identical: "No changes".

## Result shape

`UnityDiffResult` follows the shared engine-handler contract
([report-api.md](report-api.md#engine-handlers-shared-result-contract)): `status`,
`identical` (byte identity), `before.class` / `after.class` (`Scene`, `Prefab`,
`Prefab variant`, `Material`, or the main object's class for an `.asset`), `changes` (one per
leading summary line: `op`, `kind`, `target`, `field`, `before`, `after`, `text`),
`omittedChanges`, `warnings`, `partialReasons`, `reason` and `coverage` (documents matched,
added, removed and left out; placeholders; prefab instances and overrides compared). Changes are
in ascending signed fileID order, then by property in the current version's key order.

## Limits

Hard limits make the file `error` with a fixed reason; nothing is compared from a file that was
not read completely. Output bounds cut or count what is shown, never what is matched, and the
result says so.

| Hard limit (`DEFAULT_LIMITS`) | Value |
|---|---|
| File size, checked before decoding | 64 MiB |
| Documents per file | 262,144 |
| Values (mappings, sequences, scalars) per file | 2,097,152 |
| Values for both versions together | 4,194,304 |
| Nesting depth | 64 |
| Line length, decoded scalar | 16 MiB each, checked while accumulating |
| Mapping key | 1,024 characters |
| Flow collection | 64 KiB of source, 1,024 entries |

| Output bound | Value | When exceeded |
|---|---|---|
| Changes kept | 1,000 | The rest counted in `omittedChanges` (`eventsNotStored` in reports), `partial` |
| Order comparison | 4M cells per list, 4M members per file | "order changed" without names, counted warning |
| Hierarchy walk | 1,024 levels | Label falls back to `&<fileID>`, counted warning |
| Text | 200 characters per label or value, 40 per key, 1,000 per line, 10 named members per list line, 3 examples per reason | Cut with "…" (surrogate-safe) |

### Measurements

`scripts/measure/unity-diff.ts` writes each pair to a temporary directory and diffs it in a
child process started as the report worker is (`--max-old-space-size=1024`). It reports the
heap retained by both sides' models, the peak resident set over the baseline, and the time of
one `diffBytes` call. The contract (research 9.2.2) requires every case to fit in half of the
worker's heap (512 MiB) and well inside its 10-minute timeout. Measured on 2026-12-12, Windows
11, Node 22.23.5:

| Case | MiB per side | Status | Retained heap MiB | Peak RSS MiB | ms |
|---|---|---|---|---|---|
| Scene, 1,000 objects (4,001 documents) | 1.7 | ok, 12 changes | 10 | 44 | 183 |
| Scene, 15,000 objects (60,001 documents, near the value limit) | 26.3 | ok, 166 changes | 152 | 299 | 2,091 |
| Scene, 25,000 objects (over the value limit) | 43.8 | error | — | 248 | 1,997 |
| 2,097,100 list values per side | 12.0 | ok | 56 | 187 | 772 |
| 1,048,500 local references per side, rotated | 20.9 | ok | 189 | 363 | 2,418 |
| `m_Children` of 1,048,500 members, reversed | 20.9 | ok | 147 | 512 | 4,756 |
| 262,144 documents per side, all changed | 14.5 | partial (1,000 + 261,144) | 226 | 476 | 2,337 |
| 100,000-Transform parent chain, all moved | 14.8 | partial (1,000 + 99,000) | 136 | 284 | 1,692 |
| 232,000 overrides in one instance, all changed | 38.1 | partial (1,000 + 231,000) | 205 | 537 | 3,076 |
| Material with 500,000 floats, all changed | 12.2 | partial (1,000 + 499,000) | 275 | 532 | 2,545 |
| Four scalars just under 16 MiB per side | 64.0 | ok | 128 | 193 | 346 |

Every case also completes with `--max-old-space-size=512`. At 384 MiB, the order, override and
Material cases run out of heap, so their peak heap is between 384 and 512 MiB. The slowest case
takes under 5 s.

Two changes were needed to meet the 512 MiB bound, and no limit was lowered:

- The reader sizes each finished collection's arrays exactly. V8's growth slack had made a
  one-key mapping cost about 300 bytes.
- Keys, key lists, short plain scalars and references are shared between all documents of
  both versions. The tables are bounded at 65,536 entries each.

The first measurement, before these changes, needed between 640 and 768 MiB for the override
case.

A scene shaped like editor output (the measurement's) reaches the 2,097,152-value limit at roughly 18,000 GameObjects with three
components each (about 32 MiB of text). Larger scenes are `error` ("too many values in the file").
Raising the limit is an owner decision (see "Limitations").

## Coverage

Tests: `packages/unity-diff/test/unity-diff.test.ts` (semantics, criteria 1–13 of research
9.10), `packages/unity-diff/test/reader.test.ts` (the reader contract and the 9.2.5 adversarial
rows), `apps/api/test/report-unity.test.ts` (the report pipeline, both handler configurations,
selective compatibility) and `apps/cli/test/lorehub-diff.test.ts` (CLI routing).

| Criterion (9.10) | Evidence |
|---|---|
| 1 Lossless ids | Editor fileIDs beyond 2^53, SceneRoots' 2^63−1, and a derived negative fileID matched exactly |
| 2 Resave noise, byte identity | Unchanged resaves identical; zero-only differences warn with a count; `-0` elsewhere is a change; `-0` in identity text is a different identity |
| 3 Ordinary edits | Rename, reparent, property edits (scene, Material, ScriptableObject), component add and remove, reorder |
| 4 References | Guid- or type-only changes; key order; malformed variants `partial`; a `guid`-only user mapping is data |
| 5 Overrides | Two instances separate; value, `objectReference`, revert and rename lines; repeated key; colliding texts |
| 6 Sets and added records | Editor edits in step 07; repeated set key |
| 7 Scoped keyed lists | `m_Floats` / `m_Modifications` as user fields and a nested `m_SavedProperties` stay ordered |
| 8 Fail-closed coverage | Each row of 9.5.1: legacy format, one-sided set, placeholder transition, override without `propertyPath`, unknown `m_Modification` key, type-line mismatch |
| 9 Stripped | Placeholders never show properties; extra or missing fields `partial`; unresolved reference warning |
| 10 Variant | Override, added component and added child in step 10 |
| 11 Order lists | Insertion, move, both, duplicates, over the cap |
| 12 Bad input | Every 9.2.5 row; duplicate fileIDs; measurements above |
| 13 Bounds | Over 1,000 changes; cut labels and values; cycle and deep-chain fallbacks |
| 14 Integration | Report built, validated, published and projected; both handler configurations; older versions with and without `no_handler` Unity files |

Fixtures: Unity 6000.3.19f1 editor saves from the Y1 generator, committed unchanged; see
[the fixtures README](../packages/unity-diff/test/fixtures/README.md) for provenance and the
steps. Malformed and adversarial inputs are derived in the tests.

## Deviations from the Y1 contract

- **Zero-sign table narrowed** (9.4.2 asked for evidence for each listed field or its removal).
  Only Transform `m_LocalRotation` showed `-0` noise in the editor fixtures. So
  `m_LocalPosition`, `m_LocalScale` and `m_LocalEulerAnglesHint`, and all RectTransform
  fields, are not normalized, and a `-0` there is reported as a change.
- **A two-sided value bound** (`maxNodesTotal`, 4,194,304, twice the per-file bound) was added,
  to bound the combined memory of both versions as the review asked.
- **Identical bytes are read once** and give `ok` with no changes; a malformed file compared
  with itself is still `error`.
- **`Type: {}`** is accepted as the type line of an empty document.
- **Extra keys** in an override entry or an added record make that instance's modification
  structure unusable (compared generically, `partial`), rather than ignoring the extra key.
- **A plain scalar containing `: `** (or ending in `:`) is an error. Unity quotes such text.
- **Reorder** uses a longest increasing subsequence (O(n log n)) rather than a quadratic table;
  the 4M-cell cap is kept as the bound on naming members.

## Limitations

- One editor version verified (6000.3.19f1); see "Engine versions" above.
- Editor actions were scripted, not done in the GUI. Duplicate, copy and paste, Unpack, Apply
  override to prefab, nested non-variant prefabs, UI (RectTransform), terrain, ParticleSystem
  and large real scenes were not exercised.
- No cross-file resolution: override targets, script guids and prefab sources stay as written,
  and the effective contents of an instance or variant are never shown.
- Arrays and binary blobs inside documents (mesh data, curves) are compared whole: one line,
  values cut at 200 characters.
- Animator, animation and other formats, binary assets and `.meta` files have no handler.
- Scenes larger than about 2 million values (about 32 MiB of typical scene text) are `error`
  under the current limits. The measurements show both versions at that limit within 512 MiB
  of heap, so a higher limit would need a new measurement and owner approval.
