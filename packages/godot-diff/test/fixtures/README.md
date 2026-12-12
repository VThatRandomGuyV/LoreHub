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

### Derived by hand (from the editor files above)

Godot does not produce these cases itself:

| Fixture | Edit |
|---|---|
| `derived/main-duplicate-ids.tscn` | `main-02-rename.tscn` with ScoreLabel's `unique_id` set to Timer's |
| `derived/main-renumbered.tscn` | `main-05-props-signal.tscn` with every ext and sub-resource id renamed consistently and the ext sections reversed |
| `derived/main-malformed.tscn` | `main-05-props-signal.tscn` cut off inside a `Color(` value |
