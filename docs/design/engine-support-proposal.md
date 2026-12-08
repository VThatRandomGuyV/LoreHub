# Proposal: wider asset coverage — remaining Unreal classes, Godot and Unity

Status: **Proposal for independent review and owner decision. Nothing here is
approved or implemented.** Decisions are numbered **ES-n** in section 7.

- Code baseline: main `809c0ae` (PR #34 merged). Planning read at `06400ac`.
- Planning lists "broader Unreal asset/property support" and "multi-engine
  support" as not v1 goals (roadmap, scope section). This document proposes
  changing that, so it needs an owner decision before any implementation.

## 1. Why

The pilot's r4 report (253 changed files) diffed 53 and returned
`unsupported` for 200. Classified by each file's main export:

| Class | Files | | Class | Files |
|---|---|---|---|---|
| AnimSequence | 97 | | InputMappingContext | 3 |
| Texture2D | 23 | | BlendSpace, AimOffsetBlendSpace | 3 |
| StaticMesh | 18 | | AnimMontage, World (`.umap`), UserDefinedStruct, EnvQuery, StateTree | 2 each |
| MaterialInstanceConstant | 12 | | NiagaraSystem, MaterialFunction, DataTable, SoundWave | 1 each |
| Material | 11 | | | |
| InputAction | 6 | | **Supported:** Blueprint 36, AnimBlueprint 6, ControlRigBlueprint 6 (partial), WidgetBlueprint 5 | 53 |
| SkeletalMesh, Skeleton, PhysicsAsset | 5, 4, 4 | | | |

The owner also asked to plan Godot and Unity projects. Lore stores any files,
and the handler contract in `packages/core` (`accepts(path)`, `diff(before,
after, path)`) has nothing Unreal-specific, so both fit as new handlers. Core,
Lore client, report store and runner stay as they are.

## 2. Track U: a generic Unreal property handler (recommended first)

Most of the 200 files are ordinary tagged properties plus binary bulk data
(pixels, vertices, animation keys, audio). The decoder already reads tagged
properties; Blueprints use them for their catch-all. Proposal:

- Any package that decodes but whose class has no dedicated snapshot gets a
  **generic snapshot**: every export matched by object path (as `otherObjects`
  is today), every tagged property compared by name, keyed arrays where a
  stable key exists, and bulk data reduced to one hash per export (`bulk data
  changed`, never decoded).
- Status `ok` only when every property decoded. Otherwise `partial`, with the
  undecoded ones kept as byte hashes, as today.
- Expected immediate value: material instance parameter overrides, input
  actions and mapping contexts, struct fields, and the settings side of
  textures, meshes, sounds and animations (compression, LOD, sockets,
  notifies, curves).
- **Not covered by this track:** material expression graphs, DataTable rows
  (serialised outside tagged properties), StateTree, EnvQuery and Niagara
  graphs, level actors, Control Rig and widget trees. Each is a later
  dedicated handler. Until then they are generic and `partial`.

Main risk: noise. Asset resaves touch editor-only properties (thumbnails,
import timestamps, derived data keys). The rule stays "report, never hide";
known derived fields would be listed and excluded the way compiled anim data
was in PR #34, each one documented.

## 3. Track G: Godot (`.tscn`, `.tres`)

**What the files are.** Text: a `[gd_scene]` / `[gd_resource]` header, then
`[ext_resource]`, `[sub_resource]`, `[node]` and `[connection]` sections.
Values use Godot's Variant syntax (`Vector3(0, 1, 0)`, `Color(...)`,
`ExtResource("1_abcde")`, arrays, dictionaries). Godot's own scripts (`.gd`)
and import settings (`.import`) are plain text.

**What already works.** These files are text, so the revision page already
shows a bounded line diff. A semantic handler only adds value when it says
something a line diff cannot: which node, by its path in the scene; which
property; which signal connection; and when it ignores reordering and
renumbering noise.

**Identity, the hard part.**
- Godot 4.6 added a `unique_id` on each `[node]` header, which survives moves
  and renames. Scenes saved by earlier versions have none, and nodes there are
  identified only by path (`parent` + `name`).
- Proposal: match by `unique_id` when both sides have it. Otherwise match by
  path. A renamed or moved node in a pre-4.6 scene is reported as removed plus
  added, never inferred as a rename (the existing rule).
- The first 4.6 save of an older scene adds an id to every node. That must
  read as one warning, not N changes.
- Resource ids (`ExtResource("1_abcde")`, `SubResource(...)`) can be
  regenerated on save. References are compared by what they resolve to (path
  or `uid://`), not by the local id.
- **To verify before implementing:** how `unique_id` is generated and whether
  the editor keeps it on every save, and whether sub-resource ids are stable.
  The format docs do not say.

**Scope of a first slice:**
- Node add / remove / move / rename (where identity allows it).
- Node property changes.
- Instanced-scene references and `[editable]` children.
- Signal connections (keyed by from, signal, to and method).
- Resource property changes in `.tres`.
- Binary `.scn` / `.res` are `unsupported`, as are imported binaries (`.png`,
  `.glb`); their `.import` files keep their existing line diff.

**Fixtures.** The Godot editor (MIT) runs headless and can produce real
before/after pairs in a script, and Godot's demo projects are MIT. This makes
committed, redistributable fixtures possible, which the Unreal side still
lacks (T006).

## 4. Track Y: Unity (`.unity`, `.prefab`, `.asset`, `.mat`, `.controller`, `.anim`)

**What the files are.**
- Unity YAML when the project uses text serialization (the usual setting for
  version control). Each object is a document `--- !u!<classID> &<fileID>`;
  references are `{fileID, guid, type}`.
- An asset's `guid` lives in its `.meta` file, next to its import settings.
- Projects in Binary or Mixed mode produce binary files, which would stay
  `unsupported`.

**Identity.** Good fit:
- `fileID` is a stable per-file local id, kept across renames, so objects can
  be matched by id as the Unreal differ does with GUIDs.
- The scene hierarchy comes from Transform parent/children references.
- Readable locations come from GameObject names: `Player > Camera:
  Transform.m_LocalPosition`.

**The hard parts.**
- **Prefab instances and variants.** These store overrides, not objects: a
  `PrefabInstance` holds a modification list of `{target, propertyPath,
  value}`, plus removed and added components and objects. Objects from the
  source prefab appear only as `stripped` placeholders. Proposal: diff the
  override list keyed by (target, propertyPath). Do not resolve it against the
  source prefab, because the source can change in another file. This is honest
  but less readable.
- **Scripts.** A `MonoBehaviour` names its script only by the script's `guid`.
  Turning that into `PlayerController` needs the script's `.meta` file at the
  same revision. That is a lookup across files, which the handler contract
  does not offer. Proposal: report the guid in the first slice, and treat a
  per-revision guid→path index as a separate contract extension (see T008).
  Serialized field values are still readable by name without the C# source.
- **File size.** Scenes can be tens of MB of YAML. They need a streaming or
  bounded parser that tolerates Unity's YAML dialect (custom tags, the
  `stripped` suffix).
- **Animator controllers** (`.controller`) are state machines: a later slice
  could reuse the PR #34 ideas.

**Fixtures.** The Unity editor needs a license, and Unity sample content is
under the Unity Companion License, so we can't assume it can be committed.
The first slice can use hand-written YAML fixtures that follow the documented
format. Before release, at least one real editor-saved pair would be needed,
kept local like the Unreal samples. That depends on whether the owner has a
Unity install.

## 5. Shared work and boundaries

- One package per engine (`packages/godot-diff`, `packages/unity-diff`).
  Each is independent of Lore, the API and the UI, and owns its handler
  adapter, as `uasset-diff` does. Handlers are registered in
  `apps/cli/src/report/handlers.ts`.
- **No report schema change for a first slice.** Stored reports already carry
  each handler's `summary`, `warnings` and opaque `result`, and the revision
  page shows summary lines. Structured events and graph ids in the API are
  read through a uasset-specific projection (`apps/api/src/report-projection.ts`).
  Generalizing that projection is separate later work with an API-types
  change, proposed on its own when needed.
- **Processor version.** A new handler turns `unsupported` files into diffs,
  so reports made before and after would differ. Either bump
  `PROCESSOR_VERSION` with each track or accept and document mixed
  generations, as for PR #34 (see ES-6).
- Same guarantees as the Unreal differ: deterministic events, identity by id
  where the format has one, explicit `partial` / `unsupported`, nothing
  inferred, and D028-proportionate tests.

## 6. Recommended order and size

| Step | Content | Estimate | Main uncertainty |
|---|---|---|---|
| 1 | Track U generic Unreal handler | 1 PR | Resave noise per class |
| 2 | Track G first slice (`.tscn`, `.tres`) | 1–2 PRs | `unique_id` / sub-resource id stability |
| 3 | Track Y first slice (scenes, prefabs, `.asset`, `.mat`) | 2 PRs | Prefab override readability; real fixtures |
| 4+ | Dedicated handlers (materials, DataTable, Animator, Control Rig, ...) | per class | Each its own proposal |

- **Step 1 first:** it fixes most of what the pilot already shows, with
  existing code and no new package.
- **Godot before Unity:** its files are smaller, its editor and demo content
  are freely usable for fixtures, and it has no cross-file lookup problem.
- **Unity is not "easy"** beyond the YAML parsing: prefab overrides and script
  guids carry most of the work.

## 7. Decisions requested

- **ES-1.** Move "broader Unreal asset support" and "multi-engine support"
  (Godot, Unity) from v1 non-goals into a planned roadmap item, or keep them
  for after v1.
- **ES-2.** Order: Track U, then G, then Y, as above.
- **ES-3.** Track U: accept the generic snapshot. Classes without a dedicated
  handler become `ok` / `partial` instead of `unsupported`, with bulk data
  compared by hash only.
- **ES-4.** Godot identity: `unique_id` when both sides have it, path
  otherwise, with no inferred renames. A first-4.6-resave is reported as a
  warning.
- **ES-5.** Unity: report script references by guid in the first slice, and
  defer the cross-file guid index (a contract extension, T008).
- **ES-6.** Processor version: bump per track, or accept mixed generations
  with a documented limitation.
- **ES-7.** Fixtures:
  - Godot editor-generated pairs committed, licensed MIT.
  - Unity hand-written fixtures committed, plus local-only real pairs if a
    Unity install is available.

## 8. Not proposed here

Editor plugins, builds or imports run by LoreHub, visual scene or graph
rendering, binary Unity/Godot formats, decoding bulk data, and any UI
redesign. Each engine's first slice also leaves out its animation and
material graph formats.

## References

- Godot TSCN format, including `unique_id` (4.6+):
  https://docs.godotengine.org/en/latest/engine_details/file_formats/tscn.html
- Unity text scene format:
  https://docs.unity3d.com/Manual/FormatDescription.html
- Unity YAML prefab serialization:
  https://docs.unity3d.com/Manual/yaml-prefab-serialization.html
