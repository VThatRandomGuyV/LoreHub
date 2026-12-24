# unity-diff: Unity text-serialized scenes, prefabs, assets, materials, clips and controllers

`packages/unity-diff` compares two versions of a Unity `.unity`, `.prefab` (variants included),
`.asset`, `.mat`, `.anim` or `.controller` file saved as text (Force Text serialization). It reports one line per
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
processor version 5. Processor version 6 (G1.5 PR 1, design
[replay-findings-bulk-plan.md](design/replay-findings-bulk-plan.md) section 8) reads quoted values
whose closing quote is at column 0, and nested sequences; see "Reader rules" and "Nested
sequences". Processor version 10 (G1.5 PR 4c) compares animation clips and animator controllers;
see "Animation clips and animator controllers". Processor version 11 (W5) compares the build's
scene list scene by scene; see "Build scene list". Processor version 13 (#78, #81) compares the
fields Unity writes on a stripped `MonoBehaviour`, shows the reference that an added or removed
override sets, and records which object holds one that was added or removed; see "Identity and
matching" and "Result shape".
Processor version 15 (#73) compares the project's
quality levels one by one (see "Quality levels") and cuts the two sides of a long value where they
differ (see "Limits").

**Engine versions.** Only files saved by Unity 6000.3.19f1 were verified (the committed
fixtures). Other Unity 6 and 2022.3 files use the same format as far as the research could
establish, but they were not tested. Files from before 2018.3, which lack `SceneRoots` and the
added and removed sets, were not tested either. A structure that differs from the one modelled
here gives `partial` or `error`, never a silently wrong diff; how often that happens on other
versions is unknown.

## What is read

| Read | Not read |
|---|---|
| `.unity`, `.prefab`, `.asset`, `.mat`, `.anim`, `.controller` in Unity's text format: `%YAML 1.1` and `%TAG !u! tag:unity3d.com,2011:` lines, then `--- !u!<class> &<fileID> [stripped]` documents | Binary serialization under these extensions (a NUL in the first 8 KiB, or no directive lines): `unsupported` |
| Every document's properties: block mappings and sequences, flow references and vectors, plain, single- and double-quoted scalars | The prefab format from before Unity 2018.3 (`Prefab:` documents, `m_PrefabParentObject` / `m_PrefabInternal` engine fields): `unsupported` |
| Modelled classes (below) and every other class, compared generically by property | `.meta`, `.overrideController`, `.mask`, `.playable`, `.asmdef`, scripts and every other file: no handler, so their existing text diff is unchanged |
| References as written: `{fileID: N}` and `{fileID: N, guid: G, type: T}` | Other files' contents: prefab sources, scripts, materials referenced by guid (no cross-file resolution) |

Statuses (precedence `error` > `unsupported` > `partial` > `ok`, so a file takes the stronger of
its two sides' outcomes):

- `ok`: everything was compared.
- `partial`: something was left out or compared generically, and `partialReasons` says what,
  one reason per cause, with a count and up to three examples.
- `unsupported`: binary, not Unity text, or the legacy prefab format. `unreadable` gives the
  reason for each side that was not read, as a typed code (processor version 15, #77): `unity_binary`
  (a NUL in the first 8 KiB), `unity_old_prefab` (the legacy prefab format) or `other`. The page's
  words for each are in [revision-report.md](revision-report.md#why-a-file-was-not-compared).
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
  keys, and `: ` inside a plain scalar. A ` #` inside a plain scalar is text,
  as Unity writes it.
- **Scalars:** decoded text. Plain scalars fold continuation lines; quoted scalars fold and
  unescape (YAML 1.1 escapes; `\/`, lone surrogates and code points above U+10FFFF are
  errors). Numbers are never converted, so fileIDs and guids are compared as exact text.
- **References:** a mapping is a reference only when its keys are exactly `{fileID}` or
  `{fileID, guid, type}` (any order) with plain, canonical values (a lowercase 32-hex guid, a
  decimal type). Any other mapping with a `fileID` key is a malformed reference: compared as
  data, and the result is `partial` (Y-D14).
- **Repeated keys:** the first value is kept, the key is compared on neither side, and the
  result is `partial` (Y-D11). In a flow mapping every entry counts toward the 1,024-entry
  limit, repeated keys included.
- **Long and fragmented scalars:** a multi-line scalar's text is gathered in bounded chunks
  (4,096 pieces joined at a time), never by appending one string fragment to another, and its
  length is checked before each piece, run of blank lines or escape is added. One-character
  lines and escape-heavy values cost what their text costs (see "Measurements").
- **Closing quote at column 0 (G1.5 D1):** Unity writes a string that ends in a line break
  (TextMeshPro text) with its closing quote at the start of the next line. A continuation line
  indented at or below the key is accepted only when its first non-space character is this
  value's closing quote (`'` not followed by `'`, or `"`) and only spaces follow it before the end
  of the line (in a flow collection, also its `,` `]` or `}`). The value ends there and the next
  line is read normally. Any other under-indented line, an escaped `''` at column 0 included, is
  still "unterminated quoted value". The decoded strings of the tests were checked against libyaml
  (PyYAML's C loader) with `scripts/g15/d1-libyaml-oracle.py` and recorded as expected values.
- **Nested sequences (G1.5 D2):** a block-sequence item may be a block sequence written in the
  compact `- - …` form Unity writes (PolygonCollider2D `m_Points.m_Paths`), up to 8 compact
  levels (`maxSequenceDepth`; Unity writes 2). Deeper is "sequences nested too deeply". Every
  element counts against the value budget. The indented form (`-` alone, then a deeper `- …`)
  and flow sequences inside flow sequences were already read by processor version 5, and are
  still bounded by the nesting depth (64) alone.
- **Lines inside quoted values:** every physical line of a multi-line quoted value is held to
  the line-length limit, blank continuation lines and the closing line (with its trailing
  spaces) included.

## Identity and matching

Nothing is matched by name, position, class or content, and no rename or move is inferred. The
exceptions are the lists inside animation clips and animator controllers whose entries Unity
itself identifies by a name, a binding or a position; they are listed in "Animation clips and
animator controllers". The build's scene list is matched by scene guid ("Build scene list").

**Documents** are matched by exact fileID text. A fileID that appears in more than one
document on either side leaves every document with it out on both sides (`partial`). Nothing is
claimed added or removed for it. A class change under one fileID is a removal plus an addition.

**Stripped placeholders** (`--- !u!4 &N stripped`) are references into a prefab instance. They
are compared by their type line and their three references, never as objects with properties. A
reference repeated in either version is compared in neither (Y-D11; `partial`); the others still are.
A placeholder becoming a full object, or the reverse, is reported and makes the result `partial`.

On a stripped `MonoBehaviour` (class 114), and on no other class, Unity also writes `m_GameObject`,
`m_Enabled`, `m_EditorHideFlags`, `m_Script`, `m_Name` and `m_EditorClassIdentifier` (#78). These
are compared too, so one that differs, or that one version lacks, is a line. Any other field, or one
of the six on another class, still makes the result `partial`.

**Prefab instances** (class 1001) are compared within their own instance, never resolved:

| Part | Keyed by | Lines |
|---|---|---|
| `m_Modifications` overrides | (target fileID, guid, type, `propertyPath`), an exact tuple | Added, removed (a revert), value changed, `objectReference` changed |
| `m_RemovedComponents`, `m_RemovedGameObjects` | The reference triple | Added to or removed from the set |
| `m_AddedGameObjects`, `m_AddedComponents` | `addedObject` (Y-D3) | Added, removed; target and `insertIndex` compared |
| `m_TransformParent`, `m_SourcePrefab` | | Compared as references |

An override sets a value or a reference, and Unity leaves the other one empty. The line of an added
or removed override shows the one it sets (#81): `= 3`, or `= Canvas/HealthBar (objectReference)`.
`= ""` means neither: Unity stores an empty text and a reference set to None alike. Should a file have
both, both are shown.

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

**Structure checks** (9.5.1): each version's modelled structures are checked by themselves,
before and whatever the comparison does with them, so added and removed objects are checked
too, and a malformed structure on one side is reported even when the other side is fine:

| Structure | Checked | Cause (counted per version) |
|---|---|---|
| Placeholder | Its three references, each once; on a MonoBehaviour also the six fields named above | Extra, missing or repeated fields |
| Modelled class | The type line matches the class id | Type-line mismatch |
| `m_Component`, `m_Children` | Present (never taken to be empty), a list of references | Missing field; unrecognized list; repeated member |
| SceneRoots | `m_Roots` present, a list of references; no other keys | Missing field; unrecognized list or field |
| PrefabInstance | Body and `m_Modification` keys; the modelled shape; override and set keys | Unrecognized field or structure; repeated key |
| Material | `m_SavedProperties` present; each keyed list of one-key entries | Missing field; unrecognized list; repeated key |

The comparison still leaves out, on both sides, what is ambiguous on either side (repeated
fileIDs, override and set keys, Material keys), and compares an unrecognized structure
generically; it claims nothing about a structure that failed its check. Counts are per version:
an unknown key present in both versions counts twice, and a repeated key counts the entries that
share it in the version where it repeats.

**Identical bytes** are read and modelled once, and nothing is paired (there can be no change),
but that one model's problems and structure checks are reported once, for "both versions": a
byte-identical file with repeated fileIDs or keys, malformed references or unrecognized
structures is `partial` with no changes, and `identical` stays true.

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

Paths are built by one iterative walk up through GameObjects (via their Transform's
`m_Father`), prefab instances (via `m_TransformParent`) and placeholders (to their instance).
Each GameObject, instance and placeholder is one segment. `{fileID: 0}` as `m_Father` or
`m_TransformParent` is the top. Anything else unresolved falls back to `&<fileID>`, with a
counted warning: a parent reference that is missing, repeated, in another file or not a
Transform in this file; a GameObject without a Transform in `m_Component` (or without the list);
a placeholder whose prefab instance is missing, repeated or not in the file (the placeholder's
own label too); a cycle; or a path of more than 1,024 segments. The result does not depend on
the order labels are built in: a cached path counts with its full depth, and a failed one fails
every path through it.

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

## Nested sequences

A nested sequence that contains the compact form on either side is compared by position at each
level, so order matters, and values are compared as exact text. Any other nested sequence (flow
`[[…]]`, or the indented form) is compared whole, in one line, exactly as processor version 5
compared it (F167); version 5 failed every file with the compact form, so a version-5 result
that is not a failure is still the version-6 result. Each difference is a line under the field (from the tests, for a
collider with no GameObject):

```
PolygonCollider2D: m_Points.m_Paths[0] 4 entries → 5 entries
PolygonCollider2D: m_Points.m_Paths[0][4] added {x: 0, y: 2}
PolygonCollider2D: m_Points.m_Paths[0][1] {x: 1, y: 0} → {x: 2, y: 0}
PolygonCollider2D: m_Points.m_Paths[1] removed (was 3 entries [{x: 5, y: 5}, {x: 6, y: 5}, {x: 5, y: 6}])
```

A count change is listed before the element changes of that level. At most 50 rows are shown
per field, then one line gives the number listed and the total:
`PolygonCollider2D: m_Points.m_Paths: 10 more element changes not listed (50 of 60 listed)`. The
comparison is still complete, so that alone does not make the file partial. Near the per-file
limit of 1,000 changes, fewer rows are listed (one place is kept for the count line); the rows
the field would have listed but the limit leaves out, and the count line when no place is left,
are counted in `omittedChanges`, as every change past the limit is, and the file is partial
(F166).

The comparison is left out, for that field only and on both sides, when both values were read
completely but cannot be compared safely: one side has more than 10,000 leaf elements, or the two
sides are nested to different depths (a nested sequence on one side and a flat value on the
other). The field is not taken to be absent, removed or empty. The file is `partial` with the
fixed reason `field not compared: <class>.<field path> (<cause>)`, cause `over 10000 elements` or
`nesting differs`, also in `warnings`. At most 10 such reasons are listed; one more reason counts
the rest. A partial result with no changes reads "No semantic changes in what was compared (the
comparison is partial)".

## Animation clips and animator controllers

Processor version 10 (G1.5 PR 4c, design
[replay-findings-bulk-plan.md](design/replay-findings-bulk-plan.md) section 8) compares `.anim`
and `.controller` files. They are Unity YAML, so the same reader, limits, statuses and records
apply. The classes below are compared by structure wherever they are, so a clip or controller
saved as `.asset` is compared the same way. `before.class` / `after.class` is `AnimationClip` or
`AnimatorController` for these two extensions.

### What is compared

| Class | List | Identity of an entry | Rows (kind) |
|---|---|---|---|
| AnimationClip (74) | `m_FloatCurves`, `m_PPtrCurves`, `m_EditorCurves`, `m_EulerEditorCurves` | the curve's binding: `path`, `attribute`, `classID` and `script` (the fields of Unity's `EditorCurveBinding`) | curve added or removed with its key count, a curve field, a matched curve's key count where it changed (`curve`); keys (`key`) |
| | `m_RotationCurves`, `m_EulerCurves`, `m_PositionCurves`, `m_ScaleCurves` | `path` (one Transform curve per path); any other binding field written beside it is compared as a curve field | as above |
| | a curve's keys (`m_Curve`, or the `curve` list of an object reference curve) | the key's exact `time` (Unity keeps one key per time, in time order) | key added or removed with its value, or a key field: `value`, `inSlope`, `outSlope`, `tangentMode`, `weightedMode`, `inWeight`, `outWeight` |
| | `m_Events` | `time` and `functionName` | event added or removed with its parameters, or an event field (`event`) |
| AnimatorController (91) | `m_AnimatorParameters` | `m_Name` (Unity keeps names unique; conditions name parameters) | parameter added or removed with its type, or a parameter field (`entry`) |
| | `m_AnimatorLayers` | its position (Unity addresses layers by index), under its `m_Name` when certain (below) | `entry` |
| AnimatorStateMachine (1107) | `m_ChildStates`, `m_ChildStateMachines` | the fileID they reference (`m_State`, `m_StateMachine`) | membership and the graph position `m_Position` (`entry`) |
| | `m_AnyStateTransitions`, `m_EntryTransitions`, `m_StateMachineBehaviours` | reference lists (as `m_Children`) | membership, with the position of each added member; order (`list`) |
| AnimatorState (1102) | `m_Transitions`, `m_StateMachineBehaviours` | reference lists | as above: the order of transitions is their priority |
| AnimatorStateTransition (1101), AnimatorTransition (1109) | `m_Conditions` | its position (conditions have no other identity), under its parameter `m_ConditionEvent` when certain | `entry` |
| BlendTree (206) | `m_Childs` | its position, checked by its `m_Motion` | `entry` |

States, state machines, transitions and blend trees are documents, so they are matched by fileID
like every other object. Their other fields, and every other field of these classes
(`m_SampleRate`, `m_AnimationClipSettings`, `m_DefaultState`, `m_Motion`, `m_TransitionDuration`
and so on), are compared as ordinary properties. Changed and reordered entries name what moved;
added and removed entries are described, cut at 200 characters.

**Positional lists** (layers, conditions, blend tree children; R60-2). An entry is compared field
by field under its name only when the correspondence is certain: at every position both sides
have, the same name (a layer's `m_Name`, a condition's `m_ConditionEvent`, a child's `m_Motion`),
and, when the lengths differ, no name repeated in the longer list. So a threshold edit beside a
condition appended at the end reads `m_Conditions[0] (Speed) m_EventTreshold 0.1 → 0.2`. Otherwise
(an entry inserted or removed before the end, or replaced) each position that differs is shown
whole, old entry → new entry, and positions past the shorter list as added or removed, under the
position alone: prepending Jump to Speed and Crouch gives
`m_Conditions[0] {… Speed …} → {… Jump …}`, `m_Conditions[1] {… Crouch …} → {… Speed …}` and
`m_Conditions added [2] {… Crouch …}`, and no condition is said to have changed.

**Key counts** (R60-5). A matched curve whose number of keys changed gets a row before its key
edits, such as `m_PositionCurves Body 3 keys → 4 keys`; a key edit that keeps the count gives no
count row. The row counts against the change limit like any other.

A list not of the expected form on either side (an entry without its identity fields, a repeated
key) is compared whole and the file is `partial` (`compared_as_whole`). So is a curve without one
key list where Unity writes one (an `m_PPtrCurves` curve not a sequence, another curve without a
single `m_Curve` sequence; R60-3): the whole curve is one row, every field kept, and the file is
`partial` ("animation curves have no single list of keys"). Entries that share an
identity on either side are left out on both sides, and the file is `partial`
(`duplicate_identity`: "entries of animation lists … share an identity").

### Labels

Display only, from the containers' own lists: `State Base Layer/Idle`, `State machine Base
Layer/Air`, `Transition Base Layer/Idle → Base Layer/Run` (`Any State (Base Layer) →`, `Entry
(…) →`, `→ Exit`), `Blend tree Locomotion`, `Animator controller Player`. A transition listed by
no state or by more than one shows `?` as its source; a state or machine listed by more than one
machine shows `…/` instead of its machine. A clip is `AnimationClip <name>`.

### Representative output

From the committed fixtures (Unity 6000.3.19f1):

```
# 01-resave → 02-key-value (Walk.anim)
AnimationClip Walk: m_FloatCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25
AnimationClip Walk: m_EditorCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25
# 02 → 03-keys (Walk.anim), first two lines
AnimationClip Walk: m_PositionCurves Body 3 keys → 4 keys
AnimationClip Walk: m_PositionCurves Body added key at 0.25 (value {x: 0.75, y: 0.125, z: 0})
# 05 → 06-events (Walk.anim), first line
AnimationClip Walk: m_Events Footstep at 0.5 floatParameter 1 → 2
# 08 → 09-parameters (Player.controller)
Animator controller Player: m_AnimatorParameters Speed m_DefaultFloat 0 → 1
Animator controller Player: m_AnimatorParameters added Crouch (Bool)
Animator controller Player: m_AnimatorParameters removed Grounded (Bool)
# 11 → 12-transition-edit (Player.controller)
Transition Base Layer/Idle → Base Layer/Sprint: m_Conditions[0] (Speed) m_EventTreshold 0.1 → 0.2
Transition Base Layer/Idle → Base Layer/Sprint: m_Conditions added [1] (Crouch) {m_ConditionMode: 2, m_ConditionEvent: Crouch, m_EventTreshold: 0}
Transition Base Layer/Idle → Base Layer/Sprint: m_TransitionDuration 0.25 → 0.1
# 12 → 13-transitions (Player.controller), one line
State Base Layer/Idle: m_Transitions added Transition Base Layer/Idle → Base Layer/Attack (1 of 2)
```

Unity writes a clip's curves twice: the runtime curves (`m_FloatCurves`, `m_PositionCurves`…)
and the editor's (`m_EditorCurves`, one per component). Both are shown, so one edit in the
Animation window usually gives two rows; `m_PositionCurves` combines x, y and z, so removing a
y key can show as a changed value at that time. `m_ClipBindingConstant` and `m_Bounds`, which
the editor derives, are compared as ordinary properties (whole lists).

### Records

Sections are the matched document, by fileID, as for every Unity object. The field holds the
entry's identity as exact segments: a key row of a float curve is
`[<list>, <path>, <attribute>, <classID>, <script>, "curve", "m_Curve", <time>, <field>]` (the
script as `none` or `{fileID: N, guid: G, type: T}`), a parameter row
`["m_AnimatorParameters", <name>, <field>]`, a child state row
`["m_ChildStates", <reference>, …]`, a condition row `["m_Conditions", "[i]", <field>]`. The kinds
are `curve`, `key`, `event` and `entry`, which the change view shows with their original text.
A key count row is display only. A value longer than the store's 200-character record text (an
event's `data`, for example) is kept as 199 characters and "…", marked `cut` (R60-4): the store
refuses a longer text, and with it every record of the file.

### Reuse research

No existing library compares these files. Unity's Smart Merge (UnityYAMLMerge) merges scenes
and prefabs and leaves `.controller` alone by default. The npm packages that read Unity YAML
(`unity-yaml-parser` 0.1.7, MIT, on the `yaml` package Y1 rejected; `ast-grep-unity-yaml`;
`@inxep/unityimporter`) give documents, not curves, keys or states. So unity-diff's own reader is
reused, and the semantics come from Unity's scripting reference (`EditorCurveBinding`,
`AnimationUtility`, `AnimatorControllerParameterType`: Float 1, Int 3, Bool 4, Trigger 9) and the
editor-saved fixtures.

### Not done

- Marking `m_EditorCurves` and `m_EulerEditorCurves` editor-only (design section 6 needs a cited
  engine source; Unity's AnimationClip is native code).
- `m_CompressedRotationCurves`, `m_StateMachineTransitions`, muscle clip data and
  `m_ClipBindingConstant` are compared as ordinary properties (whole lists).
- Curve keys are matched by exact time text: a key moved in time is a removal and an addition.
- An entry inserted or removed before the end of a layer, condition or blend tree child list is
  not matched to its old position: the positions that differ are shown whole (R60-2).
- No cross-file resolution: motions, masks and object reference keys stay as guids.
- `.overrideController`, `.mask`, `.playable` (Timeline) and humanoid (`.fbx`-imported) clips.

### Fixtures

`packages/unity-diff/test/fixtures/unity-6000.3.19f1-anim` (see the fixtures README): `Walk.anim`
and `Player.controller` as Unity 6000.3.19f1 saved them after each of sixteen edits and a
second-session resave, made by
[`scripts/g15/unity-anim-generator`](../scripts/g15/unity-anim-generator/Assets/LoreHubAnim/Editor/LoreHubAnimGenerator.cs).
The replay check is `scripts/g15/unity-animation-check.ts` with its oracle
`unity-animation-oracle.ts` (aggregates only).

## Build scene list

Processor version 11 (W5) compares `m_Scenes` of `EditorBuildSettings` (class 1045), which Unity
keeps in `ProjectSettings/EditorBuildSettings.asset`. Before, a changed list was one row with both
whole lists, cut at 200 characters, so a reorder or a disabled scene could be hidden.

**Identity.** An entry is `{enabled, path, guid}`. The guid is the scene asset's own: it stays the
same when the scene file is moved or renamed, so entries are matched by it and by nothing else when
both versions have one. Two guids at one path are two scenes (a removal and an addition, each named
with its guid). The editor writes an all-zero guid for a path that has no scene file; that, an absent
guid or malformed text identifies nothing. Such an entry is matched by its exact path, which must
occur once in each version, and a warning says how many entries this concerns.

| Change | Row (`kind: scene`) |
|---|---|
| Added, removed | `scene added: <path> (enabled, position 2 of 6)`, `scene removed: <path> (was enabled, position 4 of 6)` |
| `enabled` 0 ↔ 1 | `scene disabled: <path> (enabled 1 → 0)`, `scene enabled: …` |
| Order | `scene reordered: <path> (position 5 of 5, after <scene> → position 1 of 5, before <scene>)`, one row per scene that moved |
| Same guid, another path | `scene file moved or renamed: <old> → <new>` |
| Any other field | `scene <path> <field> <old> → <new>` |

- Positions count every entry of that version's list from 1. **They are not Unity's build index**,
  which leaves disabled scenes out.
- Only scenes in both versions can be reordered. A scene that shifts because another was added or
  removed gets no row. The scenes named are the fewest that explain the new order (as in "Ordered
  reference lists"): when two neighbours swap, one of them is named, which is not a claim about
  which one was dragged.
- A reordered scene can have the same position in both versions (`[A, B, C]` → `[C, B, A]`, or an
  addition and a removal around it). So each side also names the nearest scene before it among
  those that kept their order, or, when there is none, the first of them after it. That reference
  always differs between the two sides. It is named by its current path, and need not be next to
  the reordered scene. A path over 110 characters is shown by its end, with its guid.
- The record's field is `["m_Scenes", <guid, or path without one>, <field>]`; `enabled` and `path`
  values are exact, positions and added or removed entries are display text.

**Coverage.** A scene listed twice (the editor saves such a list), or an entry without a guid whose
path is empty or repeated, cannot be told apart from another. No scene is then matched: each position
that differs is shown whole (`m_Scenes[7] added {…}`, counted from 0), and the file is `partial`
(`duplicate_identity`), also when the list did not change. A list that is missing, or has an entry
that is not a mapping with a `path`, is compared whole and `partial` (`compared_as_whole`). The
source text diff and the Raw view are unchanged.

**Not done.** The build index; `m_configObjects` and the other fields, which are compared as ordinary
properties; Unity 6 build profiles (`Assets/Settings/Build Profiles`), which can hold scene lists of
their own and are compared as any other `.asset`; whether a listed scene exists in the revision.

**Fixtures.** `packages/unity-diff/test/fixtures/unity-6000.3.19f1-build-scenes` (see the fixtures
README), made by [`scripts/unity-build-scenes/generator`](../scripts/unity-build-scenes/generator/Assets/LoreHubScenes/Editor/LoreHubScenesGenerator.cs).
Tests: `packages/unity-diff/test/build-scenes.test.ts`, `apps/api/test/report-unity-build-scenes.test.ts`.

## Quality levels

Processor version 15 (#73) compares `m_QualitySettings` of `QualitySettings` (class 47), which Unity
keeps in `ProjectSettings/QualitySettings.asset`, level by level. Before, a changed level was one row
with both whole lists, cut at 200 characters, so both sides showed the start of the first level.

Unity addresses levels by position, as it does animator layers, so they are compared the same way
("Positional lists" above): field by field under the level's `name` when every position has the same
name on both sides (and no name repeats when the lengths differ), such as
`QualitySettings: m_QualitySettings[1] (PC) vSyncCount 0 → 1`; otherwise each position that differs is
shown whole. The rows have kind `entry`, and the record's field is
`["m_QualitySettings", "[1]", "vSyncCount"]`. The other fields of the class, such as
`m_CurrentQuality` and `m_PerPlatformDefaultQuality`, are ordinary properties. Tests:
`apps/cli/test/long-values.test.ts`.

## Result shape

`UnityDiffResult` follows the shared engine-handler contract
([report-api.md](report-api.md#engine-handlers-shared-result-contract)): `status`,
`identical` (byte identity), `before.class` / `after.class` (`Scene`, `Prefab`,
`Prefab variant`, `Material`, or the main object's class for an `.asset`), `changes` (one per
leading summary line: `op`, `kind`, `target`, `field`, `before`, `after`, `text`),
`omittedChanges`, `warnings`, `partialReasons`, `reason`, `unreadable` (unsupported only: the typed
reason per side, see "What is read") and `coverage` (documents matched,
added, removed and left out; placeholders; prefab instances, and the current version's overrides
actually compared, so entries left out for a repeated key are not counted). Changes are
in ascending signed fileID order, then by property in the current version's key order.

**Processor version 7** ([report-api.md](report-api.md#limitations-and-records)). The handler
passes two more things beside the result, not in it:
- `limitations` (partial only): each partial reason's typed code, set where the reason is
  emitted (`PARTIAL_CODE` in `src/diff.ts`, kept complete by a test): a fileID shared by
  documents, a repeated key, keyed entries sharing a key → `duplicate_identity`; a fileID
  mapping that is not an exact reference, a missing always-written field, a type line that
  does not match, an unrecognized field, a repeated ordered member, an unrecognized list →
  `compared_as_whole`; a placeholder lacking or repeating a reference, or with a field Unity is not
  known to write there → `placeholder_unrecognized`; a stripped/full transition → `class_changed`;
  a field withheld, an unrecognized prefab modification, a one-sided set → `field_not_compared`;
  changes past the cap → `changes_truncated`. Counts are the reasons' own counts.
- `records`: one per change. The section is the GameObject then the component (each with its
  fileID as `id`; the GameObject's only when both sides name the same one), or the document
  alone. The field is the property path, one segment per key (an override:
  `m_Modification.m_Modifications`, the target reference, the property path, then `value` or
  `objectReference`). Values are exact for plain scalars, references (`{fileID: …, guid: …,
  type: …}`) and vectors and colours of plain numbers; a list or other mapping is display text. The
  value of an added or removed override is the reference when it sets one (type `ref`).
  `parent` (processor version 13): on a GameObject, prefab instance or placeholder added or removed,
  the fileID of the GameObject or prefab instance that directly holds it in that version. It is left
  out at the top of the scene and when the file does not prove it: a label that fell back to its
  fileID, or a Transform that names another GameObject.

## Limits

Hard limits make the file `error` with a fixed reason; nothing is compared from a file that was
not read completely. Output bounds cut or count what is shown, never what is matched, and the
result says so. Every displayed field of a change (`target`, `field`, `before`, `after`, `text`)
is cut when the change is kept, whatever built it; matching uses the exact keys.

| Hard limit (`DEFAULT_LIMITS`) | Value |
|---|---|
| File size, checked before decoding | 64 MiB |
| Documents per file | 262,144 |
| Values (mappings, sequences, scalars) per file | 2,097,152 |
| Values for both versions together | 4,194,304 |
| Nesting depth | 64 |
| Compact nested sequences (`- - …`, `maxSequenceDepth`) | 8 |
| Line length, decoded scalar | 16 MiB each, checked while accumulating |
| Mapping key | 1,024 characters |
| Flow collection | 64 KiB of source, 1,024 entries |

| Output bound | Value | When exceeded |
|---|---|---|
| Changes kept | 1,000 | The rest counted in `omittedChanges` (`eventsNotStored` in reports), `partial` |
| Order comparison | 4M cells per list, 4M members per file | "order changed" without names, counted warning |
| Hierarchy walk | 1,024 levels | Label falls back to `&<fileID>`, counted warning |
| Nested-sequence rows | 50 per field, fewer near the change limit | One line counts the rest; not partial (rows the change limit leaves out are `omittedChanges`) |
| Nested-sequence comparison | 10,000 leaf elements per side | Field not compared, `partial` |
| `field not compared` reasons | 10 per file | One more reason counts the rest |
| Two sides of a changed value | 200 characters each | Cut around their first difference (below) |
| Text | 200 characters per label or value, 40 per key, 300 per change `field` (a property path, an override's path and target), 1,000 per line, 10 named members per list line, 3 examples of 500 characters per reason | Cut with "…" (surrogate-safe); a cut record value or segment is at most 200 characters with its "…" |

**Long changed values** (processor version 15, #73). Two sides that differ, at least one of them too
long to show, are cut at the same place: 60 characters before their first difference, each cut end
marked "…", never through a surrogate pair. When they differ within the first 100 characters, each is
cut from its start, as before and as a value on one side only always is; there the record of a list, a
map or a reference has `cut` but may lack the "…". When all that differs fits, the end of the window is
the same on both sides too; otherwise there may be more differences than the row shows, and the page
says so. When only one side needs quotes, both are quoted.

To find the first difference, a value is written out up to 1 Mi characters (`MAX_COMPARED_TEXT`), and a
value kept as plain text to its end. All the values of a file together are written out up to 16 Mi
characters (`MAX_COMPARED_TOTAL`), because a short reference can stand for a long name; past that, each
is cut from its start, and two that read the same then are marked on the page as differing in a part
that is not shown. Two values that read the same because they refer to other objects of the same names
are shown with the objects' ids.

### Measurements

`scripts/measure/unity-diff.ts` writes each pair to a temporary directory and diffs it in a
child process with the given heap (`--heap`, default 1024, the report worker's). It reports the
heap retained by both sides' models, the peak resident set over the baseline, and the time of
one `diffBytes` call. The contract (research 9.2.2) requires every case to fit in half of the
worker's heap (512 MiB) and well inside its 10-minute timeout, so the table was measured with
`--heap 512`. Measured on 2026-12-12, Windows 11, Node 22.23.5:

| Case | MiB per side | Status | Retained heap MiB | Peak RSS MiB | ms |
|---|---|---|---|---|---|
| Scene, 1,000 objects (4,001 documents) | 1.7 | ok, 12 changes | 10 | 43 | 197 |
| Scene, 15,000 objects (60,001 documents, near the value limit) | 26.3 | ok, 166 changes | 152 | 300 | 2,387 |
| Scene, 25,000 objects (over the value limit) | 43.8 | error | — | 268 | 2,108 |
| 2,097,100 list values per side | 12.0 | ok | 56 | 161 | 738 |
| 1,048,500 local references per side, rotated | 20.9 | ok | 189 | 377 | 2,524 |
| `m_Children` of 1,048,500 members, reversed | 20.9 | ok | 147 | 486–493 | 6,414 |
| 262,144 documents per side, all changed | 14.5 | partial (1,000 + 261,144) | 226 | 455 | 2,806 |
| 50,000 connected GameObjects and Transforms in one chain, all renamed | 10.7 | partial (1,000 + 49,000) | 111 | 211 | 1,675 |
| 40,000 nested prefab instances, each under the previous one's placeholder | 34.6 | partial (1,000 + 39,000) | 202 | 391 | 3,555 |
| 232,000 overrides in one instance, all changed | 38.1 | partial (1,000 + 231,000) | 205 | 504–510 | 4,532 |
| Material with 500,000 floats, all changed | 12.2 | partial (1,000 + 499,000) | 271 | 493–499 | 3,545 |
| Plain scalar of 7,990,000 one-character lines | 45.7 | ok | 122 | 230 | 1,896 |
| Single-quoted scalar of 7,990,000 one-character lines | 45.7 | ok | 122 | 230 | 1,482 |
| Double-quoted scalar of 15,990,000 `\t` / `\n` escapes | 30.6 | ok | 92 | 185 | 1,776 |
| Double-quoted scalar of 10,000,000 `\u` escapes | 57.3 | ok | 153 | 280 | 2,206 |
| Four scalars just under 16 MiB per side | 64.0 | ok | 128 | 194 | 381 |

Ranges are from three runs of the cases closest to the bound. The slowest case takes under
7 s. Negative controls, the same cases at `--heap 512` on the code before the PR #47 review
fixes: the four fragmented and escape-heavy scalars ran out of heap (exit 134), and the
nested-instance case failed ("the comparison failed": the recursive label walk overflowed the
stack). The previous deep-chain case did not connect its Transforms to GameObjects, so it did
not exercise the hierarchy walk; it was replaced by the connected chain above.

Two changes were needed to meet the 512 MiB bound, and no limit was lowered:

- The reader sizes each finished collection's arrays exactly. V8's growth slack had made a
  one-key mapping cost about 300 bytes.
- Keys, key lists, short plain scalars and references are shared between all documents of
  both versions. The tables are bounded at 65,536 entries each.

The review fixes keep the Material case at the bound only because the structure check scans
keys without building a second key-to-value map, and a single-line plain scalar (most values)
allocates no text builder.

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
`packages/unity-diff/test/prefab-parts.test.ts` and `apps/api/test/report-unity-prefabs.test.ts` cover
processor version 13: each field of a stripped MonoBehaviour, every shape of an override, and the
parent of an added or removed object, also where the file does not prove one.
`packages/unity-diff/test/g15-parser.test.ts` covers G1.5 PR 1: column-0 closing quotes against
libyaml-derived strings (LF and CRLF, blank lines, the next key and document read normally, and
the failure cases), and nested sequences with exact expected rows for moved, added and removed
points and paths, the row cap, both fallback causes, the depth limit and malformed nesting.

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
| 9 Stripped | Placeholders never show properties; extra, missing or repeated fields `partial`, a repeated reference compared on neither side; unresolved reference warning |
| 10 Variant | Override, added component and added child in step 10 |
| 11 Order lists | Insertion, move, both, duplicates, over the cap |
| 12 Bad input | Every 9.2.5 row; duplicate fileIDs; measurements above |
| 13 Bounds | Over 1,000 changes; cut labels, values and long property paths; cycle and deep-chain fallbacks; the 1,024-segment bound in either label order; nested instances and placeholders |
| 14 Integration | Report built, validated, published and projected; both handler configurations; older versions with and without `no_handler` Unity files |

The PR #47 review regressions (F133–F137) are the tests named `F13…` in both files: identical
inputs with each partial cause, one-sided and added or removed malformed structures, SceneRoots
without or with a malformed `m_Roots`, repeated `m_Modification` keys, the hierarchy bound,
fragmented and escape-heavy scalars at their limit, flow entries with repeated keys and long
lines inside quoted values. All but the scalar test fail on the code before the fixes; the
scalar defect was memory, shown by the measurements.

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
- **Identical bytes are read once** and give no changes. Their partial causes are still reported,
  once, for "both versions" (so such a file is `partial`, not `ok`); a malformed file compared
  with itself is still `error`.
- **Structure causes are counted per version** (see "Structure checks"), so an unknown key in
  both versions counts twice, where the comparison previously counted it once.
- **Missing modelled fields** (`m_Component`, `m_Children`, `m_Roots`, `m_SavedProperties`),
  which Unity always writes, are a `partial` cause and are never taken to be empty lists; a
  GameObject without a Transform has no known parent, so its label falls back to its fileID.
- **`Type: {}`** is accepted as the type line of an empty document.
- **A stripped MonoBehaviour has nine fields, not three** (9.5.1 allows the three references only;
  the editor fixtures hold no such object). All 106 in four public projects, 1,168 file versions from
  Unity 2019 to 6, have exactly the nine, and every stripped object of another class has only the
  three.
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
- Arrays and binary blobs inside documents (mesh data) are compared whole: one line, its two values
  cut at 200 characters around the first difference (see "Limits"). The exceptions are animation
  curves, keys and events (see "Animation clips and animator controllers"), the build's scene list
  (see "Build scene list"), the quality levels (see "Quality levels") and nested sequences (see
  "Nested sequences").
- Nested sequences are compared by position, so inserting a point early in a path shows every
  later point as changed. Matching points by value was not attempted.
- Override controllers, avatar masks, Timeline assets and other formats, binary assets and
  `.meta` files have no handler. The limits of the animation comparison are listed in its own
  section.
- Scenes larger than about 2 million values (about 32 MiB of typical scene text) are `error`
  under the current limits. The measurements show both versions at that limit within 512 MiB
  of heap, so a higher limit would need a new measurement and owner approval.
