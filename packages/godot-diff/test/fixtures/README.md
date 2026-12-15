# godot-diff fixtures

Original files made for LoreHub's tests: no external or private content. They are
redistributable under the repository's licence.

## Editors

Official builds from the Godot GitHub releases, checked against the release's
`SHA512-SUMS.txt`:

| Version | Build |
|---|---|
| 4.6.3-stable | `4.6.3.stable.official.7d41c59c4` (`Godot_v4.6.3-stable_win64.exe.zip`) |
| 4.5.2-stable | `4.5.2.stable.official.6ce3de25a` (`Godot_v4.5.2-stable_win64.exe.zip`) |
| 4.4-stable | `4.4.stable.official.4c311cbee` (`Godot_v4.4-stable_win64.exe.zip`), tiles and project plans only |

## How they were made

`generator/` is a Godot project with an editor plugin (`addons/lorehub_fixtures`).
The plugin runs inside the headless editor and makes every edit on the open scene. It saves
through the editor's own save path (`EditorInterface.save_scene()`), then copies the saved
bytes to `$LOREHUB_OUT/<step>-<file>`. So each pair of steps is two consecutive saves of one
file, as they would appear in version control.

```sh
# from a copy of generator/ (the editor writes .godot/ and the generated files into it)
LOREHUB_OUT=<dir> LOREHUB_PLAN=base      godot --headless --editor --path .   # 4.6.3, then again with 4.5.2
LOREHUB_OUT=<dir> LOREHUB_PLAN=instances godot --headless --editor --path .   # 4.6.3, after "base"
# migration: a copy of the 4.5.2 project with main.tscn replaced by the 4.5.2 "02-resave" file,
# opened by 4.6.3
LOREHUB_OUT=<dir> LOREHUB_PLAN=resave    godot --headless --editor --path .
# tile maps (G1.5 PR 1): 4.6.3, then again with 4.4, each from a fresh copy
LOREHUB_OUT=<dir> LOREHUB_PLAN=tiles     godot --headless --editor --path .
# project settings (G1.5 PR 4a): 4.6.3 and 4.4, each from a fresh copy opened once before
LOREHUB_OUT=<dir> LOREHUB_PLAN=project   godot --headless --editor --path .
```

Ids and uids are random per run, so a new run gives different files with the same structure.

| Fixture | Source step |
|---|---|
| `godot-4.6.3/main-01.tscn` | base `02-resave` (identical to `01-editor-save`) |
| `godot-4.6.3/main-02-rename.tscn` | base `03-rename`: Score renamed ScoreLabel |
| `godot-4.6.3/main-03-reparent.tscn` | base `04-reparent`: Player/Sprite moved under the root |
| `godot-4.6.3/main-04-reorder.tscn` | base `05-reorder`: Timer moved to index 0 |
| `godot-4.6.3/main-05-props-signal.tscn` | base `06-props-signal`: positions, shape size, group removed, connection flags and binds |
| `godot-4.6.3/main-06-add-instance.tscn` | base `07-add-ext`: a second instance (Boss) above Enemy, a new script resource |
| `godot-4.6.3/main-07-boss-override.tscn` | instances `21-boss-override` (after `20-reopen`, identical to `main-06`) |
| `godot-4.6.3/enemy.tscn`, `enemy.scn` | base `00-created` (`enemy.scn`: the same scene saved binary) |
| `godot-4.6.3/stats-01.tres`, `stats-02-edit.tres` | base `01-resave`, `02-edit` |
| `godot-4.5.2/main-01.tscn`, `main-02-rename.tscn` | 4.5.2 base `02-resave`, `03-rename` |
| `migration/main-01-first-resave-4.6.3.tscn` | resave `10-first-resave` of `godot-4.5.2/main-01.tscn` (`11-second-resave` was identical) |
| `migration/main-02-rename-4.6.3.tscn` | resave `12-rename` |

### Tile maps (`tiles/`)

`tiles/godot-4.4/` and `tiles/godot-4.6.3/` hold the `tiles` plan's saves of `level.tscn` (a
Node2D with two `TileMapLayer` children, Ground and Deco, no tile set). After each save the plugin
reloads the file with `CACHE_MODE_IGNORE` and writes the engine's own view of every layer,
`get_used_cells` with source, atlas coordinates and alternative, sorted by y then x, to
`<step>-level.cells.json`. The tests use those files as the expected decoding.

| Fixture | Source step |
|---|---|
| `level-30-editor-save.tscn` | `30-editor-save`: Ground with 6 cells, including (−32768, 32767), (32767, −32768) and source id 40000; Deco with 1 cell (`31-resave` was identical) |
| `level-32-paint.tscn` | `32-paint`: two cells added, one erased, two changed (atlas; source and alternative) |
| `level-33-clear-deco.tscn` | `33-clear-deco`: Deco's only cell erased |
| `level-34-fill.tscn` | `34-fill`: a 6 × 10 block painted on Ground (60 cells, more than the 50 rows listed) |

### Project settings (`project/`)

`project/godot-4.4/` and `project/godot-4.6.3/` hold the `project` plan's saves of
`project.godot`, each step changed through `ProjectSettings.set_setting` / `set_order` and saved
with `ProjectSettings.save()`. Both versions write the same bytes except `config/features`.

| Fixture | Step |
|---|---|
| `project-40-editor-save.godot` | `40-editor-save` (`41-resave` was identical) |
| `project-42-main-scene.godot` | `run/main_scene` and `config/description` set |
| `project-43-input.godot` | input actions `move_left` (A, Left) and `jump` (Space, joypad A) added |
| `project-44-input-edit.godot` | `move_left`: deadzone 0.5 → 0.2, Left removed, left mouse added; `jump` removed; `save` (Ctrl+S) added |
| `project-45-input-reorder.godot` | `move_left`'s two events swapped |
| `project-46-autoload.godot` | autoloads `Game` (global) and `Hud` added |
| `project-47-autoload-edit.godot` | `Hud` made global, `Game`'s script changed, the two swapped in load order |
| `project-48-settings.godot` | `viewport_width`, its `.mobile` override, a `[layer_names]` entry and a colour set |
| `project-49-settings-reset.godot` | `viewport_width` back to its default and the layer name cleared (both no longer written), the override changed |

### Derived by hand (from the editor files above)

Godot does not produce these cases itself:

| Fixture | Edit |
|---|---|
| `derived/main-duplicate-ids.tscn` | `main-02-rename.tscn` with ScoreLabel's `unique_id` set to Timer's |
| `derived/main-renumbered.tscn` | `main-05-props-signal.tscn` with every ext and sub-resource id renamed consistently and the ext sections reversed |
| `derived/main-malformed.tscn` | `main-05-props-signal.tscn` cut off inside a `Color(` value |
