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
