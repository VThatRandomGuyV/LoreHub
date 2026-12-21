# unity-diff fixtures

Original files made for LoreHub's tests, with no external or private content. They are
redistributable under the repository's licence (owner decision Y-D7: committed in Y2).

## Editor

Unity 6000.3.19f1 (revision 7689f4515d75), Windows, installed from Unity Hub under the owner's
existing licence. The project was made with `-createProject` and default settings. Asset
serialization was Force Text (`m_SerializationMode: 2`), with visible meta files.

## How they were made

`unity-6000.3.19f1/` is the output of the Track Y1 generator,
[`scripts/unity-y1/generator/Assets/Y1/`](../../../../scripts/unity-y1/generator/Assets/Y1/),
committed unchanged. The generator ran in batch mode, using the exact commands in
[`scripts/unity-y1/README.md`](../../../../scripts/unity-y1/README.md#running):

1. `LoreHubY1Generator.Base` (one editor session): steps `00` to `14`.
2. `LoreHubY1Generator.Resave` (a second session): step `20`.

Every edit is made through the editor's own APIs and saved by the editor (`AssetDatabase`,
`EditorSceneManager`, `PrefabUtility`). After each step, the generator copies every `.unity`,
`.prefab`, `.mat`, `.asset` and `.meta` file to `<out>/<step>/`. So two consecutive steps of one
file are two consecutive editor saves, as they would appear in version control. `steps.log` is
the generator's own log: the editor version, then one line per step and per edit. No step was
refused.

The generator's code is unchanged between the run and Y1's final head (c84ee00). The scripts
the files reference (`LoreHubY1Ref`, `LoreHubY1Data`) are the generator's two runtime scripts.
The files reference built-in resources only by id (for example the `Sprites/Default` shader).
fileIDs and guids are random per run, so a new run gives different files with the same
structure. Neither run produced a negative fileID; the tests derive one (below).

| Step | Edit (all in `Main.unity` unless named) |
|---|---|
| `00-created`, `01-resave` | `Red.mat`, `Data.asset`, `Crate.prefab` (Lid, Body) and a scene with Player (BoxCollider, a `LoreHubY1Ref`), Eye under Player, and Enemy; then an unchanged resave of everything |
| `02-rename` | Enemy renamed Boss |
| `03-reparent` | Eye moved to the root, Boss under Player (the `-0` rotation noise) |
| `04-props` | Player position, BoxCollider size, `Red.mat` colour, `Data.asset` count and label |
| `05-components` | Rigidbody added to Boss; BoxCollider removed from Player |
| `06-instances` | Two instances of `Crate.prefab` (Crate, CrateB) with independent overrides |
| `07-instance-edits` | A GameObject added under Crate/Lid and a Rigidbody on Crate; a BoxCollider and a GameObject removed in CrateB |
| `08-stripped` | Player's reference set to an object inside the Crate instance (a stripped placeholder) |
| `09-variant`, `10-variant-edit` | `CrateVariant.prefab` saved from an instance with overrides, then given a scale override change, a Rigidbody and a child |
| `11a-source-edit`, `11b-scene-resave-after-source-edit` | `Crate.prefab` edited, then the scene resaved |
| `12-reorder` | Eye moved to sibling index 0; Boss's Rigidbody moved up |
| `13-revert-rename-instance` | Crate's position override reverted; CrateB renamed CrateC |
| `14-delete` | CrateC and Eye deleted |
| `20-session2-resave` | Every file resaved in a second editor session |

## Derived inputs

The tests build their malformed, adversarial and hand-derived inputs in code from these files,
or from short literal text, and never write them to disk. Examples: a duplicate fileID, a
negative fileID (an editor id rewritten everywhere), reference variants, `-0` in each position,
the legacy prefab format, and inputs at each reader limit. Each test says what it changes and
asserts that the change was applied.

## Animation clips and controllers (G1.5 PR 4c)

`unity-6000.3.19f1-anim/` is the output of the PR 4c generator,
[`scripts/g15/unity-anim-generator/`](../../../../scripts/g15/unity-anim-generator/Assets/LoreHubAnim/Editor/LoreHubAnimGenerator.cs),
committed unchanged, from the same editor and the same kind of project as above. The generator
ran in batch mode, `LoreHubAnimGenerator.Base` (steps `00` to `16`) then
`LoreHubAnimGenerator.Resave` in a second session (step `20`), as the Y1 commands with those
method names. Each step copies every `.anim`, `.controller` and `.meta` file of its output folder.
The two materials the clip's object reference curve uses (`Blue.mat`, `Green.mat`) are not copied:
only their `.meta` files, so their guids can be read. Every edit is made through the editor's own
API (`AnimationUtility`, `AnimatorController`, `AnimatorState`, `BlendTree`). No step was refused.
The files are kept byte for byte (`.gitattributes`: `-text`; Unity writes LF line breaks).

| Step | Edit |
|---|---|
| `00-created`, `01-resave` | `Walk.anim`: position x/y/z, `SpriteRenderer m_Color.a`, a material curve, events Footstep and Shout. `Player.controller`: parameters Speed, Jump, Grounded; states Idle, Run, Jump; Idle ↔ Run transitions with conditions; an any-state transition to Jump; Jump → Idle. Then an unchanged resave |
| `02-key-value` | Alpha key at 0.5: 0.5 → 0.25 |
| `03-keys` | Position x key added at 0.25; position y key at 1 removed; alpha key 0 out tangent 0 → -2 |
| `04-curves-added`, `05-curve-removed` | Scale curves and `m_Color.r` added; then `m_Color.r` removed |
| `06-events` | Footstep float 1 → 2; Shout removed; Land added at 0.9 with an object |
| `07-settings` | Loop time on; sample rate 30 → 60 |
| `08-pptr-rotation` | Material key at 0.5 changed, one added at 1; rotation curves added |
| `09-parameters` | Speed default 0 → 1; Crouch added; Grounded removed |
| `10-state-edit` | Run renamed Sprint, speed 1.5, tag Fast |
| `11-states-added-removed` | Attack added; Jump removed (with its transitions) |
| `12-transition-edit` | Idle → Sprint: threshold 0.1 → 0.2, duration 0.25 → 0.1, Crouch condition added |
| `13-transitions` | Idle → Attack added and put first; Sprint → Idle removed |
| `14-default-layer` | Default state Sprint; layer Upper added (weight 0.5) |
| `15-blendtree-substate` | Blend tree state Locomotion (two children) and sub-state machine Air added |
| `16-threshold-position` | Locomotion: automatic thresholds off, child 1 threshold 1 → 2; Idle moved in the graph |
| `20-session2-resave` | Both files resaved in a second editor session |

## Build scene list (W5)

`unity-6000.3.19f1-build-scenes/` is the output of
[`scripts/unity-build-scenes/generator/`](../../../../scripts/unity-build-scenes/generator/Assets/LoreHubScenes/Editor/LoreHubScenesGenerator.cs),
committed unchanged, from the same editor and the same kind of project as above:
`LoreHubScenesGenerator.Base` (steps `00` to `13`), then `LoreHubScenesGenerator.Resave` in a second
session (step `20`). Each step holds `ProjectSettings/EditorBuildSettings.asset` as the editor saved
it after one edit through `EditorBuildSettings.scenes` or `AssetDatabase`. `steps.log` also lists the
scenes the editor's API returned after each step. The scenes themselves are empty and not copied.
No step was refused.

| Step | Edit |
|---|---|
| `00-empty`, `01-created`, `02-resave` | No scenes; then Menu, Level1, Level2, Boss, and Credits disabled; then the same list assigned again |
| `03-disable`, `04-enable` | Level2 disabled; Credits enabled |
| `05-reorder` | Credits moved to the front |
| `06-insert`, `07-remove` | Bonus inserted second; Level1 removed |
| `08-combined` | Boss moved second and disabled; Secret appended |
| `09-rename-scene` | Bonus.unity renamed FinalBonus.unity: the editor updates the path and keeps the guid |
| `10-missing-path` | A path without a scene file appended: the editor writes an all-zero guid |
| `11-duplicate` | Menu listed a second time: the editor keeps both |
| `12-delete-scene` | The second Menu removed; Secret.unity deleted, which leaves its entry in the list |
| `13-cleared`, `20-session2-resave` | Every scene removed; the same list in a second session |
