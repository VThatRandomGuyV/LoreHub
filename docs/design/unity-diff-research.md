# Track Y1: Unity text-serialized asset diffing — research and feasibility

Status: research and design proposal for owner and reviewer decision. Nothing here is
implemented in production code, registered as a handler, or approved. No new dependency is
proposed.

Baseline: [engine-support-proposal.md](engine-support-proposal.md) sections 3, 5, 6 and 7
(approved as a proposal, PR #35), and the Godot slice as merged in PR #45
([../godot-diff.md](../godot-diff.md)). The reuse-first evaluation is required by planning
(roadmap "PR #44 observed merge / PR #45 research gate", decisions "PR #45 research review
recommendations").

## 1. Summary

- **Recommendation: option C**. Write a small standalone TypeScript reader for Unity's YAML
  subset in `packages/unity-diff`, with no new dependency. It reuses techniques, not code,
  from real-disunity's Rust subset reader and JetBrains' resharper-unity.
- **No existing implementation fits.** The general YAML libraries (eemeli/yaml, js-yaml) lose
  data on real editor output without reporting an error. The clearest case is
  `World Pass Contract #1`, which Unity writes as a plain scalar and every YAML parser cuts
  at `#`. The Unity-specific tools either convert values, infer identity from names and
  content, or are written for another runtime.
- **The editor verification ran** (Unity 6000.3.19f1, section 5). It confirms that fileIDs
  are stable across ordinary edits and that unchanged resaves are byte-identical, and it
  measured the scalar forms the editor writes.
- **It also contradicts two statements in the approved contract** (section 6), which need
  owner decisions:
  - `m_Modification` and `m_Modifications` are not two version spellings. One is the
    container block and the other is the list inside it.
  - `m_AddedGameObjects` and `m_AddedComponents` hold records, not reference triples.
- **A 357-line prototype** (`scripts/unity-y1/prototype`) reads all 76 editor-saved files.
  It keeps every fileID as exact text (965 of them beyond 2^53), decodes all 41 probe
  strings exactly as the C# generator wrote them, and refuses anchors, aliases, tags, block
  scalars and out-of-range ids.

## 2. Method

**Existing implementations.** Source, tests, issues and licences were read at pinned
revisions on 2026-12-11 (clones in a scratch directory; nothing was copied into LoreHub). Of
those, only eemeli/yaml 2.9.1 and js-yaml 5.6.0 were executed: they were installed into an
isolated scratch directory with `--ignore-scripts` and given the probes in section 4.

**Editor verification.** Unity 6000.3.19f1 (revision 7689f4515d75), as installed on the
owner's workstation. The license is the owner's existing one: the owner signed in to Unity
Hub during this task when batch mode refused to start. Nothing was purchased, downloaded or
accepted on the owner's behalf. Steps:

1. A new project was made with `-createProject` (default settings). Asset serialization was
   Force Text, with visible meta files.
2. The committed generator ran in batch mode.
3. The generator made every edit through editor APIs, and copied all saved files after each
   step.

Provenance and how to rerun: [scripts/unity-y1/README.md](../../scripts/unity-y1/README.md).

**Prototype.** `scripts/unity-y1/prototype/subset.ts` and `check.ts`, run with Node 22.23.5.
Not imported by any package.

## 3. Existing implementations

| Candidate | Pinned | Licence, language | What it is | Applicable? |
|---|---|---|---|---|
| Unity manual: text scene format, UnityYAML, YAML prefab serialization and example, class ID reference; `PropertyModification` script reference | 6000.3 manual pages (script reference page 6000.7), read 2026-12-11 | Documentation | The format's only official description | The reference for structure, not for parsing |
| UnityYAMLMerge (Smart Merge) | Bundled with every editor (`Editor/Data/Tools/UnityYAMLMerge.exe`) | Proprietary, closed source | Three-way merge of scenes and prefabs | No: a merge tool inside the editor install, and a runtime editor dependency is ruled out. Its `mergerules.txt` documents that Unity keys overrides by `target.fileID target.guid propertyPath` |
| [socialpoint-labs/unity-yaml-parser](https://github.com/socialpoint-labs/unity-yaml-parser) | `157b6a6` (2025-02-27) | MIT, Python, on PyYAML 6.0.1 | Load and dump Unity YAML | Python. Technique only (below) |
| [TrueCyan/unityflow](https://github.com/TrueCyan/unityflow) | `9528015` (2026-07-30), 0.11.4 | MIT, Python ≥ 3.12; unityparser, rapidyaml, click, ufbx | Normalize, semantic diff and merge, editor bridge | Python, and its identity model conflicts with LoreHub's (below) |
| [hadashiA/VYaml](https://github.com/hadashiA/VYaml) | `283f895` (2026-12-08) | MIT, C# | General YAML 1.2 parser that skips Unity's `stripped` (`Utf8YamlTokenizer.TrySkipUnityStrippedSymbol`) | .NET runtime: not usable from Node without a new runtime |
| [acoliver/real-disunity](https://github.com/acoliver/real-disunity) `crates/unity-import/src/yaml*` | `30e9ad1c` (2026-12-11; the reader since `2d0d5176`, 2026-10-25) | MIT, Rust | Strict reader for Unity's YAML subset, inside a Unity-game reimplementation | Rust. The closest design to option C (below) |
| [JetBrains/resharper-unity](https://github.com/JetBrains/resharper-unity) | `11754076` | Apache-2.0, C# and Kotlin | IDE indexing of scenes and prefabs (YAML PSI, deferred caches) | IDE platform code. Technique only |
| [Game-Crafters-Guild/OpenEngine-Unity-Scene-Converter](https://github.com/Game-Crafters-Guild/OpenEngine-Unity-Scene-Converter) `src/unityyaml.js` | `87b2ba9` (2026-10-15) | MIT, JavaScript | 190-line line-based reader inside a scene converter | Too lenient (below) |
| npm `unity-yaml-parser` ([novemberi](https://github.com/novemberi/unity-yaml-parser)) | 0.1.7 (published 2024-03-09) | MIT, TypeScript, on `yaml` ^2.3.4 | Splits a file into documents and parses each with `yaml` | Incorrect on real files (below) |
| npm `unity-yaml-lsp` | 2.1.1 | MIT, fork of yaml-language-server; 13 dependencies including `yaml` 2.8.3 | Language server | Editor tooling, not a library for this |
| npm `unity-asset-reference-mcp` | 0.4.0 | MIT | Reference indexer: regexes over lines (`fileID:\s*(-?\d+)`, `guid:\s*([0-9a-fA-F]{32})`) | Not a parser |
| npm `@inxep/unityimporter` | 0.1.0 | MIT, C# | A Unity package that runs inside the editor | No |
| [eemeli/yaml](https://github.com/eemeli/yaml) | npm 2.9.1 (repository HEAD `528ef30` is 3.0.0-2) | ISC, TypeScript, no dependencies | General YAML 1.1/1.2: failsafe schema, `intAsBigInt`, `maxAliasCount`, CST with source tokens | As adapted, still loses data (section 4) |
| [nodeca/js-yaml](https://github.com/nodeca/js-yaml) | 5.6.0 | MIT, JavaScript; depends on argparse | General YAML 1.2 | Refuses Unity files without custom tag types and preprocessing (section 4) |
| [K0lb3/UnityPy](https://github.com/K0lb3/UnityPy) | `4d3022d` (2026-12-11) | MIT, Python | Extracts binary serialized files and asset bundles (an AssetStudio port) | No: binary format. Nothing in it reads YAML |
| [AssetRipper/AssetRipper](https://github.com/AssetRipper/AssetRipper) | `ff89de6` (2026-12-11) | GPL-3.0, C# | Extracts binary assets and writes a Unity project | No: binary input. `AssetRipper.Yaml` is a writer only (Emitter, YAMLWriter) |

What the source, tests and issues show:

- **unity-yaml-parser.**
  - It keeps `stripped` by overriding PyYAML's scanner (`fetch_extra_anchor_data` stores the
    rest of the anchor line).
  - It resolves every scalar to a string except an empty one (`resolver.py`).
  - It never resets anchors between documents (`composer.py`: `# self.anchors = {}`), so an
    alias can reach into another document. Lookup is a linear scan over all anchors per
    document.
  - Open issues document Unity output that general YAML handling gets wrong:
    - #77: `World Pass Contract #1` loses `#1`.
    - #43: `010.png` is read as `10.png` (with the smart resolver).
    - #80: empty mapping keys (`- :`).
    - #32: inverted `: Any` keys in plugin `.meta` files.
  - Two issues are about resources: #31 reports 7 GB of memory for a 32 MB prefab, and #40
    1–2 s per prefab.
- **unityflow.**
  - `fast_parser.py` splits on `^--- !u!(\d+) &(-?\d+)(?: stripped)?$` and parses each
    document with rapidyaml.
  - It converts digit strings to `int` and other numbers to `float`, so `1.10` becomes `1.1`.
    It special-cases GUID-shaped strings, because `0e000…` parses as `0.0`.
  - `semantic_diff.py` `_build_match_map` matches objects by hierarchy path, name, class,
    script guid and index: identity inferred from names and content.
  - Prefab overrides are keyed by `(target.fileID, propertyPath)`, without the target guid.
  - `normalizer.py` sorts `m_Modifications` and reorders MonoBehaviour fields by parsing C#
    scripts (cross-file).
  - The `m_Modification` → `m_Modifications` nesting matches the editor output (section 5).
- **real-disunity** (`yaml.rs` and `yaml/{block,flow,scalar,node}.rs`, about 840 lines, plus
  264 lines of tests).
  - It reads documents from `--- !u!CLASS &FILEID [stripped]`, rejects content before the
    first header, and treats a duplicate fileID as an error.
  - It rejects anchors, aliases, tags inside documents and block scalars.
  - It has `Limits { max_documents: 262_144, max_depth: 64 }`.
  - It decodes plain, single- and double-quoted scalars with YAML folding, and keeps the
    scalar style.
  - It has a test for "legacy repeated keys". FileIDs are `i64`: lossless in Rust.
  - It is new (October 2026) and has a single author.
- **resharper-unity.**
  - It finds `stripped` by searching the first 150 characters of a document for
    `" stripped"` (`AssetUtils.cs`), and parses fileIDs as `long`.
  - It indexes lazily, reading document headers first.
  - Its prefab import cache resolves across files, which is out of scope for LoreHub.
- **OpenEngine converter.**
  - It keeps fileIDs as strings (correct, and stated in its README).
  - But it skips lines it cannot parse (`// unparseable — skip defensively`), decodes
    double-quoted scalars with `JSON.parse` (YAML's `\x`, `\U` and line folding differ), lets
    duplicate keys overwrite, and has no limits. There are no tests for the reader.
- **npm unity-yaml-parser.**
  - `data.split('---')` also splits inside values, such as the string `---` that Unity writes
    plain (section 5).
  - Its header regex `&(\d+)` does not match negative fileIDs, so such a document is silently
    dropped.
  - It parses with `yaml` in the core schema, so `010` becomes `10n` and ` #…` is cut.

## 4. General YAML libraries on Unity input

[scripts/unity-y1/library-probe/probe.mjs](../../scripts/unity-y1/library-probe/probe.mjs),
run against an isolated scratch install (not a LoreHub dependency). eemeli/yaml 2.9.1 ran with
three option sets, and js-yaml 5.6.0 with its default and failsafe schemas.

| Input | yaml, default (the `%YAML 1.1` directive selects the 1.1 schema) | yaml, `schema: failsafe`, `maxAliasCount: 0`, `uniqueKeys` | js-yaml 5.6.0 |
|---|---|---|---|
| fileID `-8679921383154817045` | `-8679921383154817000` (precision lost) | `"-8679921383154817045"` | Refuses the file: "unknown mapping tag !<tag:unity3d.com,2011:1>". From the second document on: "undeclared tag handle !u!", because a `%TAG` directive applies to one document only |
| `--- !u!4 &… stripped` header | Errors MISSING_CHAR and MULTILINE_IMPLICIT_KEY, and the type becomes `"stripped Transform"` | Same | — |
| `010`, `No`, `1e5`, `0e000000000000000` | `8`, `false`, `100000`, `0` | Kept as text | — |
| `World Pass Contract #1` (plain) | `World Pass Contract` | **`World Pass Contract`** | — |
| Key `y` | Becomes the key `"true"` (YAML 1.1) | `y` | — |
| `x: &a [1]`, `y: *a` | Expanded | Refused at `toJS`: "Alias resolution is disabled" | — |
| Duplicate key | DUPLICATE_KEY error, last value kept | Same | — |
| Duplicate fileID in two documents | Accepted silently | Same | — |

On real editor files (`library-probe/real.mjs`), failsafe parsing with `stripped` removed beforehand gives
no errors. Yet it loses `World Pass Contract #1` and `#2` in `Data.asset` and the
`LoreHubY1Ref.note` field of `Main.unity`: **silent data loss**. It cannot be fixed by
options. In YAML ` #` starts a comment, but UnityYAML does not support comments (manual:
"UnityYAML does not support comments"), so the editor never quotes for it.

## 5. Editor verification (Unity 6000.3.19f1)

The generator (`scripts/unity-y1/generator`) builds:

- `Main.unity`, with GameObjects `Player` (BoxCollider, a `LoreHubY1Ref` component), `Eye` and
  `Enemy`;
- `Crate.prefab`, with root `Crate` and children `Lid` and `Body`;
- `CrateVariant.prefab`;
- `Red.mat`, with shader `Sprites/Default`;
- `Data.asset`, a `LoreHubY1Data` ScriptableObject whose `probes` list holds 41 test strings.

Each step saves through `EditorSceneManager.SaveScene`, `PrefabUtility.SaveAsPrefabAsset` or
`AssetDatabase.SaveAssets`. The run was done twice (the second time with five more probe
strings), with the same results.

| Step | Edit | Observed |
|---|---|---|
| 00 → 01 | Unchanged resave of the scene, plus `AssetDatabase.ForceReserializeAssets` on all four assets | Every file byte-identical |
| 14 → 20 | Resave in a second editor session (open, mark dirty, save, force-reserialize) | Every file byte-identical |
| 11a → 11b | Resave the scene after editing its source prefab | Scene byte-identical: the prefab edit is not copied into the scene |
| 02 | Rename `Enemy` → `Boss` | One line: `m_Name: Boss`. FileID unchanged |
| 03 | Reparent `Eye` to the root and `Boss` under `Player` (world position kept) | `m_Father` and `m_Children` change, and the `SceneRoots.m_Roots` list changes. **Unchanged rotations are rewritten `{x: 0, y: 0, z: 0, w: 1}` → `{x: -0, y: -0, z: -0, w: 1}`**: editor noise from the world-space recomputation |
| 04 | Transform position, BoxCollider size, material colour, data field | One line each. The material colour is in `m_SavedProperties.m_Colors` as `- _Color: {r: …}` |
| 05 | Add a Rigidbody, remove a BoxCollider | The component's document appears or disappears, and its `- component: {fileID: …}` entry in `m_Component` likewise |
| 06 | Two instances of `Crate`, with independent overrides (one also renamed and with a Lid collider size) | Two `PrefabInstance` documents. Each has `m_Modification` (`serializedVersion: 3`) holding `m_TransformParent`, `m_Modifications` (11 entries written at instantiation: name, position, rotation, Euler hint) and four empty sets. `SceneRoots.m_Roots` lists the PrefabInstance fileIDs. No stripped documents yet |
| 07 | Inside instances: add GameObject `Extra` under `Crate/Lid`; add a Rigidbody to instance root `Crate`; remove `CrateB/Lid`'s BoxCollider; delete `CrateB/Body` | All four accepted by the editor. `m_AddedGameObjects` and `m_AddedComponents` get **records** `{targetCorrespondingSourceObject: <triple>, insertIndex: -1, addedObject: {fileID: <local>}}`. `m_RemovedComponents` and `m_RemovedGameObjects` get **reference triples**. Two **stripped** documents appear: the GameObject for the added component's `m_GameObject`, and the Transform for `Extra`'s `m_Father`. The added objects are ordinary documents in the scene |
| 08 | A scene reference to `Crate/Lid` | Reuses the existing stripped Transform: one line changes |
| 09–10 | Variant saved from an instance with overrides, then edited (scale override, Rigidbody and child added) | The variant's root is a `PrefabInstance` with `m_TransformParent: {fileID: 0}`. Stripped placeholders and added objects have fileIDs equal to `(instance XOR source) & 0x7FFF…FFFF` (checked for both). In the scene, by contrast, stripped ids are small and sequential (instance id + 1, + 2). **The derivation is undocumented and must not be relied on** |
| 12 | Move a root to index 0 and a component up | `SceneRoots.m_Roots` order and `m_Component` order change. Both orders are meaningful |
| 13 | Revert one override, rename an instance | The reverted entries disappear from `m_Modifications`, and the name entry's `value` changes |
| 14 | Delete an instance and a GameObject | Their documents disappear, along with their entries in `m_Roots` |

**fileID stability** (`scripts/unity-y1/analyze.ts`). Across every step, ids appear only for
added objects and disappear only for deleted ones. Rename, reparent, property edits, reorders,
override reverts and both kinds of resave keep every id. No document changes class under the
same id.

**Document order.** Scene documents are written in ascending fileID order, including
`SceneRoots` at `9223372036854775807` (2^63−1, which a JavaScript number cannot hold).
Prefab documents are grouped by GameObject, not sorted. Document order carries no meaning.

**Scalar forms written by the editor** (from `Data.asset`, compared with what was assigned in
C#):

- **Written plain:** `World Pass Contract #1`, `010`, `No`, `yes`, `y`, `~`, `null`, `true`,
  `---`, `--- !u!1 &5` (indented, so never at column 0), `0x3F800000`, `1e5`,
  `0e000000000000000` and `back\slash`. A string's type cannot be told from its form.
- **Single-quoted** when the text starts with an indicator, contains `: `, or has leading or
  trailing spaces: `'#hash first'`, `'- dash'`, `'a: b'`, `'key: value # not a comment'`,
  `'ends with colon:'`. A newline becomes a folded blank line inside single quotes.
- **Double-quoted with escapes** for control and non-ASCII characters: `"tab\there"`,
  `"cr\rhere"`, `"\xFC\xF1\xED 日本"`, `"emoji \U0001F600 here"` (8-digit escape,
  no surrogate pairs). The files are pure ASCII with LF line ends.
- **Long strings:** strings with spaces are wrapped near column 80 into multi-line plain or
  quoted scalars. A 300-character string without spaces stays on one line.
- **Empty string:** written as `- ` or `key: ` (with a trailing space).
- **Floats:** shortest round-trip text: `0.1`, `1e-10`, `1e+20`, `NaN`, `Infinity`,
  `-Infinity`, `-0`, `3.4028235e+38`, `1`, `0.33333334`.
- **Primitive arrays** (`List<long>`) are written as one little-endian hex string:
  `ffffffffffffff7f0000000000000080…`. A `long` field keeps its exact decimal
  (`9007199254740993`).
- **`serializedVersion` can sit in the middle of a mapping** (`BoxCollider`, after
  `m_Enabled`).
- **`m_EditorClassIdentifier: Assembly-CSharp::LoreHubY1Data`** names a MonoBehaviour's
  script class inside the file (Unity 6; older versions write it empty).

**Not verified.** These are listed in section 11.

## 6. The approved contract against the evidence

| Approved statement (proposal section 5) | Evidence | Proposed resolution (owner decision) |
|---|---|---|
| "The modification container is spelled `m_Modification` in newer versions and `m_Modifications` in older ones; both are read" (5.3) | Contradicted. The manual: "m_Modification (singular) is the name of the block. m_Modifications (plural) is the name of the property-override array inside the block". The 6000.3 editor output, unityflow's normalizer and UnityYAMLMerge's rule (`*.Prefab.m_Modification.m_Modifications`) agree | **Y-D2**: read `PrefabInstance.m_Modification.m_Modifications`. A PrefabInstance without that structure is partial (not compared). Pre-2018.3 `Prefab` objects (`m_PrefabParentObject`, `m_PrefabInternal`) are not a first-slice format |
| "The removed and added sets are sets of reference triples" (5.3, criterion 4) | Half contradicted. Removed sets are triples. Added sets are records with `targetCorrespondingSourceObject`, `insertIndex` and `addedObject` (step 07). This matches the reviewer's residual condition: "preserve complete added-object/component records including placement/target information" | **Y-D3**: removed sets are sets of triples. Added entries are keyed by their local `addedObject` fileID, with the target triple and `insertIndex` as compared fields. A repeated key gives partial |
| "Hand-written fixtures… committed… at least one real editor-saved pair… verified locally and not committed" (5.5) | The generator makes original editor files with no Unity sample content; they only reference built-in resource ids such as the `Sprites/Default` shader | **Y-D7**: commit generator-made editor files as Track Y2 fixtures, with provenance, as Godot's are. Hand-derived files only for cases the editor cannot produce (duplicate fileIDs, malformed text) |
| Scalars compared as source text (5.3: `value` "kept as its source scalar text") | Reparenting rewrites unchanged zeros as `-0` (step 03) | **Y-D4**: compare decoded text, except that `-0` and `0` compare equal. Otherwise every reparent reports rotation changes |
| fileIDs signed 64-bit, matched exactly; a duplicate gives partial (5.2) | Confirmed: ids beyond 2^53 and 2^63−1 occur in ordinary files, are stable, and are never re-derived | Unchanged |
| Stripped objects are placeholders (5.3) | Confirmed: three fields only (`m_CorrespondingSourceObject`, `m_PrefabInstance`, `m_PrefabAsset`) | Unchanged |
| No script GUID index (ES-5) | Unity 6 writes `m_EditorClassIdentifier` in the file | **Y-D6**: use it as a display label when non-empty. Not identity, and not an index |
| `.meta` unchanged, Animator `.controller` / `.anim` deferred, binary unsupported | Nothing contradicts this. Binary-only `.asset` files (for example lighting data) exist even under Force Text | Unchanged. A binary file under an accepted extension is `unsupported` |

## 7. Implementation options

**A. Adopt an existing parser.**

| Candidate | Fails on |
|---|---|
| npm `unity-yaml-parser` | Negative fileIDs silently dropped; splitting inside values; YAML core scalars; ` #` cut. Unmaintained since 2024 |
| unity-yaml-parser, unityflow | Python, so a second runtime in the worker. unityflow also infers identity from names and content |
| VYaml, real-disunity, resharper-unity | .NET or Rust, so a new runtime or WASM toolchain |

No candidate is adoptable as is.

**B. Adapt a general YAML library** (eemeli/yaml: failsafe schema, `maxAliasCount: 0`,
`uniqueKeys`, plus a pre-pass that removes ` stripped`). This would be a new dependency.

What LoreHub would still implement:

- the header pre-pass and duplicate-fileID check;
- rejection of tags and anchors in document bodies (yaml only refuses aliases at `toJS`);
- document limits;
- a way around comment semantics. A Unity plain scalar containing ` #` has to be re-read
  from the source by offset through the CST, including multi-line plain scalars. That is a
  second scalar reader beside yaml's;
- the whole Unity model and diff.

It would still apply YAML rules Unity does not follow (comments, and the empty-key and
inverted-key quirks of #80/#32 parse differently). Its 3.0 rewrite is in prerelease.

**C. Standalone TypeScript subset reader** (recommended). The subset is small and fully
determined by the editor's output: column-0 headers, block mappings and sequences (sequences
at the key's indentation), one-line flow mappings and sequences, plain scalars to the end of
the line, single- and double-quoted scalars with YAML escapes, and folding. The prototype
does it in 357 lines and reads every editor file correctly (section 8).

What LoreHub implements: the reader, the Unity model, matching and the diff. The diff is
needed under every option.

Reused as techniques, not code:

- real-disunity: a strict subset, reject instead of skip, document and depth limits, duplicate
  fileID detection, and the scalar style kept;
- resharper-unity: header-first, document-by-document reading;
- Godot's package layout, bounds and partial rules (section 9.8);
- UnityYAMLMerge's override key (target triple plus `propertyPath`).

**D. Hybrid** (a general library for scalars, a custom structure reader). It gives nothing over
C: the scalar rules are where general YAML is wrong for Unity.

## 8. Prototype results

`node scripts/unity-y1/prototype/check.ts <generator output>` (Node 22.23.5):

```
editor files: 76 files, 534 documents, 3339 references, 965 ids beyond 2^53, 377 KiB in 28.4 ms
refused anchor | alias | block scalar | tag in body: line 5: anchors, aliases, tags and block scalars are not supported
refused fileID beyond int64 | non-canonical fileID: line 1: fileID out of range or not canonical
refused unterminated quote; refused depth limit; refused junk before header
all checks passed
```

The `probes` oracle compares every snapshot's 41 decoded strings with the strings the C#
generator assigned. It caught one prototype bug during the run: `- ` (an empty string)
followed by a sibling item was read as a nested sequence, because the rule differs between a
mapping value and a sequence item. That is the kind of rule only editor output reveals.

The prototype is not production code. It has no partial results, no source-position caps per
line, no diff, and it was not reviewed for hostile-input completeness beyond the checks above.

## 9. Proposed Track Y2 contract

### 9.1 Scope

- **Handler:** `unity-diff` in `packages/unity-diff`, accepting `.unity`, `.prefab`, `.asset`
  and `.mat`. Standalone, with a type-only dependency on `@lorehub/core`, a CLI like
  godot-diff's, and no Lore, UI or editor at runtime.
- **Unsupported:** a file not starting with `%YAML 1.1` and `%TAG !u! tag:unity3d.com,2011:`
  (binary, Mixed-mode binary, or another YAML) is `unsupported`.
- **Unchanged:**
  - `.meta` files keep their line diff (no handler);
  - `.controller` and `.anim` are not accepted;
  - added and removed files stay `skipped` (T008).

### 9.2 Reader safety and limits

- **What is read:** UTF-8 (BOM tolerated), LF or CRLF, and only the two directives above
  before the first header.
- **Headers:** a header must match `^--- !u!(\d{1,10}) &(-?\d{1,19})( stripped)?$`. A fileID
  must be canonical decimal (no leading zeros, no `-0`) within signed 64-bit range, and is
  kept as text.
- **Rejected with an error, never expanded:**
  - anchors and aliases inside documents, tags, block scalars (`|`, `>`);
  - flow collections that do not close;
  - unterminated quotes, invalid escapes;
  - escaped surrogate code points (Unity writes `\U` for non-BMP; F126 lesson);
  - tab indentation;
  - unexpected indentation.
- **Plain scalars** run to the end of the line (no comments).
- **Limits** (an error with a fixed message, never a silent partial result):
  - documents ≤ 262,144;
  - nesting depth ≤ 64;
  - one scalar ≤ 16 MiB. Mesh and texture-like `.asset` files carry large hex blobs; the
    value is to be measured in Y2, within the existing 64 MiB per-file and worker-heap
    limits.
- **Never throws for bad input:** the reader returns `error` with side and line.

### 9.3 Identity and matching

- **Objects** are documents, matched by exact fileID text and nothing else: never by name,
  path, class or content.
  - Same fileID with a different class ID: removed plus added.
  - A fileID repeated on either side: every document with that id is left out on both sides
    and not claimed added or removed, and the result is `partial` (F123 lesson).
- **Stripped documents** are placeholders keyed by fileID.
  - Only `m_CorrespondingSourceObject`, `m_PrefabInstance` and `m_PrefabAsset` are compared.
  - Any other field gives `partial`, and that field is not compared.
  - A placeholder is never shown as an object with properties.
- **Readable labels** (display only):
  - a GameObject's `m_Name`;
  - a component as `<GameObject label>/<Type>` when `m_GameObject` resolves in the file;
  - hierarchy paths from Transform `m_Father`, when every step resolves in the file;
  - otherwise the fileID.
  - A placeholder reads "placeholder for {source fileID} in instance {instance label}".
  - MonoBehaviours read as `MonoBehaviour <class>` from `m_EditorClassIdentifier` when it is
    non-empty (Y-D6), else `MonoBehaviour (script <guid>)`.

### 9.4 Values and references

- **Mappings are keyed.** A repeated key in one mapping leaves that object's comparison
  `partial`, and the key is not compared (Y-D11). Key order is not meaningful.
- **Scalars** compare by decoded text, with `-0` ≡ `0` (Y-D4). Style alone (plain or quoted)
  is not a change. Numbers are never converted.
- **Sequences are ordered, with three exceptions:**
  - `m_Modifications`: keyed;
  - `m_RemovedComponents` and `m_RemovedGameObjects`: sets of triples;
  - `m_AddedGameObjects` and `m_AddedComponents`: keyed by `addedObject`.

  Material `m_SavedProperties.{m_TexEnvs,m_Floats,m_Ints,m_Colors}` lists of single-key
  mappings are keyed by property name (written sorted; Y-D8).
- **A reference** is a flow mapping with exactly `fileID`, or exactly `fileID`, `guid` and
  `type`.
  - It is compared as the complete triple text, including `type`.
  - `{fileID: 0}` is none.
  - A local reference (no guid) to a fileID absent from the file gives one counted warning
    ("N references point to objects not in this file").
  - References are found everywhere: properties, `objectReference`, the added records'
    targets, and the removed sets (F122 lesson).
- **A changed value is reported whole**, cut for display (9.8). Arrays and hex blobs are not
  diffed element by element.

### 9.5 Prefab instances and variants

- **Each `PrefabInstance`** is an object keyed by its fileID. Compared:
  - `m_SourcePrefab` (triple);
  - `m_Modification.m_TransformParent` (reference);
  - the four sets as in 9.4;
  - the overrides.
- **An override** is keyed by (instance fileID, `target` triple text, `propertyPath`).
  - `value` (decoded text) and `objectReference` (reference) are fields.
  - An override is added or removed when its key appears or disappears (a revert removes
    entries, step 13).
  - A repeated key within one instance leaves those entries out and the result is `partial`.
  - The same target and path under two instances are separate by construction (step 06).
- **Added objects** inside an instance are ordinary documents in this file, compared like any
  other.
- **A variant** is a prefab whose root is a PrefabInstance with no parent, compared the same
  way.
- **No effective-prefab resolution:** override targets are shown as their target triple (and
  `propertyPath`), never resolved into the source prefab. No claim is made about what the
  instance looks like.

### 9.6 Ordering

Document order is not reported. Changed `m_Component`, `m_Children` and `SceneRoots.m_Roots`
order is reported once per list as "order changed", with the list cut for display (Y-D9).
Other ordered sequences are compared whole.

### 9.7 Change lines

- **One line per added or removed object**, with class and label. Added and removed objects
  get no per-property lines, including the overrides of an added or removed PrefabInstance;
  those are counted on the line ("added: instance of prefab <guid> with 11 overrides";
  Y-D5).
- **One line per changed property** of a matched object, by property path (`m_Size`,
  `m_LocalPosition`, `count`).
- **One line per added, removed or changed override**, labelled with instance and target.
- **One line per set change.**
- **Line order:** objects in ascending signed fileID order, then properties in the after
  side's key order (the before side's for removals).

### 9.8 Bounds and Godot lessons (F121–F128)

- **Change cap (F124/F125):** at most 1000 changes are collected. Further ones are only counted
  (`omittedChanges` → `eventsNotStored`) and the result is `partial`.
- **Display bounds (F127):**
  - labels, values and property paths are cut at 200 characters with "…", and keys at 40;
  - a summary line is at most 1000 characters;
  - cuts are surrogate-safe (F126).
- **Display never feeds matching:** keys, triples and override keys are matched on exact text
  (F121).
- **Uncertain identities stay unclaimed:** an id left out on one side is never claimed added
  or removed on the other (F123). Partial reasons are explicit, one per cause.
- **No cross-file resolution (F128):** where a meaning depends on another file (override
  targets, script guids, source prefab contents), the raw identity is shown and no
  resolution is claimed.

### 9.9 Integration and processor version

- **Integration:** the shared engine-handler contract (`changes`, `identical`,
  `before.class` / `after.class`, `warnings`, `partialReasons`, `omittedChanges`,
  `coverage`). `unity-diff` is already in report-store's allow-list (PR #41), so no API,
  store or UI change is needed. One coordinated `PROCESSOR_VERSION` bump, 4 → 5, comes when
  the handler is registered in `apps/cli/src/report/handlers.ts`.
- **Selective compatibility (Y-D10)** extends Godot's rule:
  - `COMPATIBLE_PROCESSOR_VERSIONS` becomes `["4", "3", "2"]`;
  - `HANDLED_SINCE_COMPATIBLE` becomes `/\.(tscn|tres|unity|prefab|asset|mat)$/i`.

  An older report is served only if it has no `no_handler` file with one of those
  extensions. A version-4 report cannot hold a `no_handler` `.tscn` / `.tres`, so the one
  pattern is correct for all three versions.

  It is conservative. Every older report of a revision that touched a Unity file, binary
  `.asset` files included, falls back to "regeneration needed" rather than being served with
  a stale outcome. Reports without Unity files are served unchanged. This continues the
  explicit ES-6 deviation and needs owner acceptance again.

### 9.10 Acceptance criteria (Y2)

1. **Lossless ids.** FileIDs beyond 2^53, 2^63−1 and negative ones (from editor files) are
   kept and matched as text.
2. **Resave noise.** Unchanged resave pairs (same session, second session, after a
   source-prefab edit) give `identical`. A reparent gives no rotation lines (`-0` ≡ `0`).
3. **Ordinary edits.**
   - A rename gives one `m_Name` line.
   - A reparent gives `m_Father`, `m_Children` and `m_Roots` changes, with readable labels.
   - Each property edit gives one line.
   - A component add or remove gives one object line plus the `m_Component` list change.
4. **References.** A reference differing only in guid, or only in type, gives one change.
5. **Overrides.**
   - Two instances of one prefab stay separate.
   - A value change, an `objectReference` change, a revert (override removed) and an
     instance rename each give one line.
   - A repeated override key gives `partial`.
6. **Sets and added records.** Removed components and GameObjects are set changes. Added ones
   are keyed by `addedObject`, with target and `insertIndex` compared. Their documents are
   compared normally.
7. **Stripped.** Placeholders never show properties. An extra field gives `partial`. An
   unresolved local reference gives the counted warning.
8. **Variant.** Variant edits (override, added component, added child) give the expected lines.
9. **Bad input.**
   - Binary gives `unsupported`.
   - Malformed, over-limit, alias, anchor, tag or block-scalar input gives `error`, with no
     throw and no expansion.
   - A duplicate fileID gives `partial` with those objects left out on both sides.
10. **Bounds.** Over 1000 changes, the excess is counted and the result is `partial`. Labels,
    values and keys are cut independently of matching.
11. **Integration.** The section 3 gate passes for `unity-diff`, and selective compatibility
    is tested (older reports with and without a `no_handler` Unity file).
12. **Validation.** D028: focused tests and typecheck, one full suite before merge.

### 9.11 Proposed Track Y2 scope

One PR:

- `packages/unity-diff` (reader, model, diff, handler, CLI);
- registration and the version 4 → 5 bump with the compatibility change;
- `docs/unity-diff.md`;
- fixtures from the committed generator (Y-D7) plus a few hand-derived malformed and
  duplicate cases;
- focused tests and one suite.

The prototype is a reference, not a base to merge unchanged. Not in Y2:

- Animator and animation files, `.meta` semantics;
- binary formats;
- cross-file prefab or script resolution;
- UI changes;
- regenerating existing reports.

## 10. Owner decisions requested

| Id | Decision | Recommendation |
|---|---|---|
| Y-D1 | Implementation strategy | C: standalone TypeScript subset reader, no new dependency |
| Y-D2 | Correct proposal 5.3: `m_Modification` is the container of `m_Modifications`, not a version spelling; legacy `Prefab` (pre-2018.3) not supported | Accept |
| Y-D3 | Added sets are records keyed by `addedObject` (target triple and `insertIndex` compared); removed sets are triple sets | Accept |
| Y-D4 | `-0` and `0` compare equal (editor noise on reparent); all other scalars by exact decoded text | Accept |
| Y-D5 | Added and removed objects (including PrefabInstances) give one line with counts, not per-property lines | Accept |
| Y-D6 | Use `m_EditorClassIdentifier` as a MonoBehaviour display label (not identity, not an index) | Accept |
| Y-D7 | Commit generator-made editor files as Y2 fixtures (replaces proposal 5.5's "not committed") | Accept. Original content, reproducible generator, editor version recorded |
| Y-D8 | Keyed exceptions to ordered sequences: `m_Modifications`, the four sets, and material saved-property lists | Accept |
| Y-D9 | Order changes in `m_Component`, `m_Children` and `SceneRoots.m_Roots` reported as one "order changed" line per list | Accept |
| Y-D10 | Extend selective compatibility to version 5 as in 9.9 (continues the ES-6 deviation) | Accept |
| Y-D11 | A repeated mapping key makes that object `partial` | Accept |
| Y-D12 | Reader limits: 262,144 documents, depth 64, scalar 16 MiB (to be measured in Y2) | Accept as provisional |

## 11. Remaining uncertainties

- **One editor version only:** 6000.3.19f1. Not checked:
  - 2022.3 LTS (registered on the workstation but not installed in Hub);
  - versions without `SceneRoots` or the added and removed sets (2022.2 and earlier);
  - pre-2018.3 prefab formats.
- **Editor actions:** done through editor scripting APIs, not the GUI. Not exercised:
  Duplicate, copy and paste, Unpack, Apply override to prefab, and nested (non-variant)
  prefabs inside prefabs.
- **Content not exercised:** UI (RectTransform), terrain, Animator, ParticleSystem, Mesh
  `.asset` hex blobs at scale, large real scenes (performance), and multi-scene setups.
- **`m_Modifications` order:** treated as not meaningful from the manual's keyed description
  and UnityYAMLMerge's rule. It was not tested whether the editor reorders entries.
- **Rules not tested:**
  - the stripped-id XOR is observed, not documented;
  - the 80-column wrapping rule is inferred from samples;
  - duplicate fileIDs and repeated keys do not occur in editor output (they can after manual
    merges) and need hand-derived fixtures;
  - legacy repeated keys (real-disunity's test) were not seen.
- **External sources:** read, not executed, except the two YAML libraries. No exhaustive
  issue audit.

## References

- Unity manual 6000.3: [Format of text serialized
  files](https://docs.unity.com/en-us/engine/6000.3/manual/working-with-scenes/text-scene-format/format-description),
  [UnityYAML](https://docs.unity.com/en-us/engine/6000.3/manual/working-with-scenes/text-scene-format/unity-yaml),
  [YAML serialization of
  prefabs](https://docs.unity.com/en-us/engine/6000.3/manual/working-with-scenes/text-scene-format/yaml-prefab-serialization),
  [YAML prefab serialization
  example](https://docs.unity.com/en-us/engine/6000.3/manual/working-with-scenes/text-scene-format/yaml-prefab-example),
  [YAML class ID
  reference](https://docs.unity.com/en-us/engine/6000.3/manual/working-with-scenes/text-scene-format/class-idreference),
  [Smart merge](https://docs.unity.com/en-us/engine/6000.3/manual/get-started/project-configuration/version-control/smart-merge)
- [PropertyModification](https://docs.unity.com/en-us/engine/current/script-reference/unityeditor/propertymodification)
  (script reference, 6000.7)
- Candidate repositories and packages: the table in section 3, at the revisions given.
