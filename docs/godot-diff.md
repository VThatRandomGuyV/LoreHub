# godot-diff: Godot text scenes and resources

`packages/godot-diff` compares two versions of a Godot `.tscn` or `.tres` file, or of a
`project.godot` ([Project settings](#project-settings-projectgodot)), and reports one line per
change. It is the first slice of Track G
([design/engine-support-proposal.md](design/engine-support-proposal.md), section 4).

Like the Unreal differ, it is standalone. It needs no Godot editor, no Lore, no network and
no web app. `@lorehub/core` is a type-only dependency, for the handler adapter.

```sh
npm run diff -- before.tscn after.tscn          # one line per change
npm run diff -- --json before.tres after.tres   # the GodotDiffResult
```

```ts
import { diffBytes, formatText } from "@lorehub/godot-diff";
const result = diffBytes(beforeBytes, afterBytes); // never throws for bad input
```

LoreHub registers it as the `godot-diff` handler (`apps/cli/src/report/handlers.ts`), from
processor version 4. Processor version 15 (#73) cuts the two sides of a long value where they differ
(see "Result shape") and compares Godot 3's list of script classes class by class (see "Project
settings").

## What is read

| Read | Not read |
|---|---|
| `[gd_scene]` / `[gd_resource]` headers in text format 3 (Godot 4.x) and 4 (4.3+, base64 byte arrays) | Binary `.scn` / `.res` files, and binary content under a text extension: `unsupported` |
| `[ext_resource]`, `[sub_resource]`, `[resource]` | Godot 3 text (format 1 and 2): `unsupported` |
| `[node]`: name, type, parent, `instance=`, `unique_id`, `groups`, other attributes (`index`, `node_paths`, `instance_placeholder`), properties | Scripts, `.import`, `project.godot` and other files: no handler, so their existing text diff is unchanged |
| `[connection]`: signal, from, to, method, `flags`, `binds`, `unbinds` | The contents of instanced or inherited scenes (no cross-file resolution) |
| `[editable]` paths | Unknown section types: listed and the result is `partial` |
| Variant text values, kept losslessly: numbers as their source text, String / StringName / NodePath kept apart, constructors, typed arrays and dictionaries, `Object(...)` | `load_steps` and the format number: loader hints, not compared |

Statuses:

- `ok`: everything was compared.
- `partial`: something was left out, and `partialReasons` says what.
- `unsupported`: a binary file or a Godot 3 file. For a scene or resource, `unreadable` gives the
  reason for each side that was not read, as a typed code (processor version 15, #77): `godot_3`
  (text format 1 or 2) or `other`. The page's words for each are in
  [revision-report.md](revision-report.md#why-a-file-was-not-compared).
- `error`: malformed text, with the side and line. It never throws.

Strings follow Godot's own reader (`VariantParser`, 4.6) for escapes. An escaped UTF-16 lead
surrogate (`\uD800`–`\uDBFF`) must be followed directly by an escaped trail surrogate, and
the two are one character. A lone or reversed surrogate is an error ("invalid UTF-16 sequence
in string, unpaired lead surrogate" or "… trail surrogate"), as it is in Godot. Godot's other
checks of constructor arguments are not repeated.

Nesting deeper than 64 levels is an error. At most 1000 changes are kept per file. The limit
applies while changes are collected, so no more than 1000 are ever held. The rest are only
counted, in `omittedChanges`, and the result is then `partial`. The kept changes are the first
1000 in the usual order. A report shows the count as `eventsNotStored`
([report-api.md](report-api.md#engine-handlers-shared-result-contract)).

## Identity and matching

Nothing is ever matched by content, and a rename is never inferred.

**Nodes.** Every `[node]` entry is one of three kinds:

| Kind | Declared with | Matched by |
|---|---|---|
| Scene-owned node | `type=` | `unique_id` when both sides have one; else by path |
| Instance root | `instance=` (or `instance_placeholder=`) | path only |
| Override (properties set on a node from an instanced or inherited scene) | neither | path only |

For scene-owned nodes:

1. **Both sides have `unique_id`** (Godot 4.6+): matched by id only. Two different known ids
   are never matched, even at the same path; that reads as removed plus added.
2. **One side has an id**, for example the first 4.6 save of an older scene: matched by
   path, if the path is unique on both sides. All such matches are counted in one warning
   ("N nodes matched by path: unique ids added in this revision"). Adding the id is not a
   change.
3. **Neither side has ids** (before 4.6): matched by path. A rename or move is removed plus
   added.

**The root node** is the exception to rule 3. A scene has exactly one root, so the root on one
side is always matched with the root on the other, by position alone, when neither has an id
(and for an instanced or inherited root, which is matched by path). A renamed root therefore
reads as `renamed`, even in a scene saved before 4.6. With ids on both sides, rule 1 still
applies: two roots with different ids are removed plus added.

"Path" means the same name under the matched parent. Renaming or moving an id-matched
ancestor therefore does not make its descendants removed and added.

**Why instance roots and overrides ignore their ids** (owner decision, made during this
milestone's verification). Godot 4.6 copies an instance root's `unique_id` from the instanced
scene's root. When a scene is instanced more than once, each save de-duplicates those ids in
tree order. So adding a second instance above an existing one moves the id to the new node,
and gives the existing node a new id. Override entries carry the instanced scene's own ids,
which repeat once per instance in the same file. Matching these by id would report false
renames, and would mark ordinary scenes partial. They are matched by path instead, and their
`unique_id` is not compared.

**Fail closed.** These are left out, and the result is `partial`:

- nodes that share a path;
- scene-owned nodes that share a `unique_id` or have a malformed one. This is checked over
  all scene-owned nodes, separately from the path check, so a node left out for its path
  still counts when looking for a repeated id;
- external resources that share an id or a uid;
- sub-resources that share an id;
- connections that share a signal, source, target and method with another connection. If
  such a key repeats on either side, every connection with that key is left out on both
  sides, so none of them is claimed added or removed.

A left-out node could be any unmatched node of its kind on the other side. So those
unmatched nodes are not claimed added or removed, and paths naming them compare as text.

**Uid paths into instanced scenes are not resolved.** When a parent, an owner or a connection
endpoint is a node inside an instanced scene, Godot 4.6 also writes a chain of unique ids that
leads to it: `parent_id_path`, `owner_uid_path`, `from_uid_path` and `to_uid_path`
(`resource_format_text.cpp`). Godot looks the path up first. It uses the ids only when the path
no longer exists in the instanced scene (`SceneState::_recover_node_path_index`). So a rename
inside the instanced scene changes the path written here, while the ids stay the same.
Resolving that needs the other file, which LoreHub does not read. Instead:

- an unmatched node with a `parent_id_path`, and unmatched nodes of the same name and kind on
  the other side, are not claimed added or removed;
- an unmatched connection with a `from_uid_path` or `to_uid_path`, and unmatched connections
  with the same signal and method on either side, are not claimed added or removed;
- a matched node whose parent or owner path changed beside one of these ids is still reported
  (the path in this file did change), but the result is `partial`, because it may be only a
  rename inside the instanced scene.

Each case has its own partial reason. Entries whose paths did not change are matched by path as
before, and the id paths themselves are compared as attributes.

**External resources** are matched by `uid`, otherwise by `path`. They are never matched by
path when both sides have uids that differ. The local `id` is never compared, so
renumbering alone is no change. If the uid stays the same but the path changes, the path
change is reported.

**Sub-resources**, in order:

1. Through their single reference from the same matched owner, property and position in the
   value. Every value in the file is searched for references, including node attributes
   (such as `instance=`) and connection attributes (such as `binds`). A sub-resource
   referenced more than once is not matched this way. References from connections or from
   left-out entries have no reliable owner. They count towards this "more than once", but
   are never used for a match. Neither is a position under a dictionary key that is itself
   a reference.
2. By equal local id and type.
3. Otherwise removed and added.

**References** (`ExtResource(...)`, `SubResource(...)`) compare by the resource they resolve
to, never by local id. They are not expanded, so shared or cyclic resources are compared as
references. A reference to an undeclared resource makes the result partial. This includes
references in connection attributes.

**Dictionary keys** are compared by their full value, never by the shortened text shown in a
change. Keys that are references compare by the resource they resolve to, so renumbering is
no change. If a key refers to a resource that cannot be resolved, the dictionary is compared
as different, and the result is partial ("N dictionary keys refer to resources that could
not be resolved; their dictionaries were compared as different"). A dictionary with a
repeated key is compared entry by entry, in order.

## Changes

These are the outputs of the editor-saved fixture pairs (`packages/godot-diff/test/fixtures`):

| Edit (Godot 4.6.3 unless noted) | Output |
|---|---|
| Rename `Score` → `ScoreLabel` | `node ScoreLabel: renamed from Score` |
| Reparent `Player/Sprite` under the root | `node Sprite: moved from Player to Main`<br>`node Sprite: position (not stored) → Vector2(64, 32)` |
| Move `Timer` to index 0 | `node Timer: moved to position 0 among the children of Main` |
| Properties, group, shape size, connection | `node Player: removed from group "savable"`<br>`node Player: position Vector2(64, 32) → Vector2(80, 32)`<br>`node Enemy: position Vector2(200, 40) → Vector2(220, 40)`<br>`sub-resource RectangleShape2D (Player/Shape.shape): size Vector2(16, 24) → Vector2(20, 24)`<br>`connection Timer.timeout → Main._on_timer_timeout: flags (not stored) → 6`<br>`connection Timer.timeout → Main._on_timer_timeout: binds [1] → [2]` |
| Second instance `Boss` above `Enemy`, new script | `external resource res://hud.gd (Script): added`<br>`node Boss: added (instance of res://enemy.tscn)`<br>`node Hud: added (CanvasLayer)` |
| Override inside `Boss` | `node Boss/Body: added (overrides on an instanced node)`<br>`editable children: Boss enabled` |
| `.tres` edit | `resource: health (not stored) → 120`, a `tags` change, a `sub-resource Curve (resource.curve): _data …` change |
| Rename, Godot 4.5.2 (no ids) | `node ScoreLabel: added (Label)`<br>`node Score: removed (Label)` |
| First 4.6.3 save of the 4.5.2 scene | No changes; one warning: `6 nodes matched by path: unique ids added in this revision` |
| All ext and sub-resource ids renumbered | No changes |

"(not stored)" means that this side of the file does not store the property. Godot omits
properties equal to their default, and the default is not in this file.

**Order.** The order of matched siblings is compared under scene-owned parents, where every
child is in the file. Only nodes not in the longest common order are reported. Under
instance roots and overrides, the order is not reconstructed: the `index` attribute is
compared as written. The order of connections and of resource sections is not reported.
`groups` is a set. Arrays and constructor arguments are ordered; dictionaries are keyed.

## Tile maps (`TileMapLayer.tile_map_data`)

From processor version 6 (G1.5 PR 1), the `tile_map_data` property of a node declared
`type="TileMapLayer"` on both sides is decoded into cells and compared cell by cell, instead of
as one base64 value. On any other node the property is compared whole, as before.

**Format**, from the engine source, identical at three tags (`scene/2d/tile_map_layer.cpp`
`set_tile_map_data_from_array` / `get_tile_map_data_as_array`; the serializer bodies match at
4.3-stable `77dcf97`, 4.4-stable `4c311cb` lines 2800/2844 and 4.6-stable `89cea14` lines
3215/3259; `core/variant/variant_parser.cpp` `_parse_byte_array` for the text forms):

- the value is `PackedByteArray("<base64>")` (format 4 files), the older list of numbers
  `PackedByteArray(0, 0, …)`, or `PackedByteArray()`;
- an empty array is an empty layer; otherwise a little-endian 2-byte format (only 0 exists)
  followed by 12-byte cells: x, y, source id, atlas x, atlas y, alternative, each 2 bytes;
- all six fields are read as signed 16-bit values. The engine writes them with `encode_uint16`
  but holds them in `TileMapCell`'s `int16_t` fields (`scene/resources/2d/tile_set.h`), so a
  source id of 40000 reads back as −25536. The editor fixtures confirm this;
- a cell with source −1 (`TileSet::INVALID_SOURCE`) is an erased cell: Godot 4.6.3 writes one
  when a cell is erased, and `get_used_cells` does not list it. It is not counted as a cell;
- cells are written in hash-map order, so order is not compared; cells are keyed by (x, y).

**Output:**

```
node Ground: tile_map_data cells 2 added, 1 removed, 2 changed (6 cells → 7 cells; changed area (-5, -5)–(2, 2))
node Ground: cell (-5, -5) added: source 3, atlas (1, 0), alternative 0
node Ground: cell (0, 0) source 0, atlas (1, 1), alternative 0 → source 0, atlas (2, 2), alternative 0
node Ground: cell (1, 0) removed (was source 0, atlas (2, 1), alternative 0)
node Ground: tile_map_data re-serialized, no cell changes (7 cells)
node Deco: tile_map_data 1 cell in (2, 2)–(2, 2) → (not stored)
```

One summary line per layer, then at most 50 cell rows sorted by y then x; the summary says
"50 of N listed" when there are more (the comparison is still complete, so the result is not
partial for that). Near the per-file limit of 1,000 changes, fewer rows fit after the summary
line, and the summary gives the number actually listed ("9 of 60 listed"); the rows the layer
would have listed but the limit leaves out are counted in `omittedChanges`, and the file is
partial (F166). Bytes that differ with equal cells read "re-serialized, no cell changes". A
side that does not store the property is shown as "(not stored)" with that side's cell count and
area; it is not taken to be an empty layer, because Godot also omits the property after the last
cell is erased.

**Failures.** A value that cannot be decoded is not compared cell by cell and no cells are
invented: the line shows the byte sizes, `node Ground: tile_map_data 26 bytes → 26 bytes (not
decoded)`, and the file is `partial` with the fixed reason `tile data not decoded: <node path>
(<cause>)`, also in `warnings`. The causes are `format <n>` (format 1 or above, which Godot
refuses), `bad length <n>` (not 0, and not 2 plus a multiple of 12), `duplicate cell` (the
engine would keep the last; LoreHub refuses), `over 1048576 cells` (`MAX_TILE_CELLS`, checked
from the base64 length before decoding) and `not a byte array` (another type, invalid or
non-canonical base64, or a number outside 0–255). Each reason is given once per file, and at
most 10 are listed (`MAX_TILE_REASONS`); one more reason, `tile data not decoded: N more layers
(not listed)`, counts the other layers that failed (F168). Every failed layer still has its
"not decoded" line.

## Project settings (`project.godot`)

From processor version 8 (G1.5 PR 4a) the handler also takes any path ending in `project.godot`
(`diffProjectBytes`, `src/project.ts`; `npm run diff -- old/project.godot new/project.godot`).

**How it is read.** As the engine reads it, pinned to 4.4-stable
(`4c311cbee68c0b66ff8ebb8b0defdd9979dd2a41`) and 4.6.3-stable
(`35e80b3a8822a9df9be390814b62f44c0a9c69e8`); the functions below are the same at both tags.

| Engine source | What LoreHub does |
|---|---|
| `ProjectSettings::_load_settings_text` (core/config/project_settings.cpp) reads ConfigFile text through `VariantParser::parse_tag_assign_eof` with a simple tag | `parseConfig` (`src/parse.ts`) reads the same text. Values go through the existing Variant reader used for `.tscn` / `.tres` |
| `[name]`: up to the first unescaped `]`, edges stripped (`_parse_tag`, simple tag); an empty name (`[]`, `[  ]`) leaves the section as it was (`else if (!next_tag.name.is_empty())`) | The same; a `\` stays in the name, as ProjectSettings keeps it. An empty tag keeps the section, also before the first section, where `config_version` is still the version |
| A key: every character above U+0020 up to `=`; `;` starts a comment; a quoted key is a string (`parse_tag_assign_eof`, `property_name_encode`) | The same. A key with no `=` and an empty key, which Godot skips silently, are refused as malformed |
| Each assignment sets `<section>/<key>` (or `<key>` before the first section); a later one replaces the value and keeps the setting's place; `null` unsets it (`ProjectSettings::_set`) | Settings are matched by that full name, last assignment wins, `null` unsets; a note counts repeats and nulls |
| `save_custom` writes each setting under the text before its first `/` | Each setting is shown under that section, whatever section it was written in |
| A setting at its default is not written | A removed line reads "unset (was …)": the file does not say the default |
| `config_version` before the first section is not a setting: each assignment is converted to an int and checked in turn, and the first one above `CONFIG_VERSION` (5) stops the loading, whatever follows | Each assignment is checked in file order while reading, so a newer version is `unsupported` even when a later assignment is older or later text is malformed. A value that is not a whole number written as one (a string, float, `null`, `true`, hex, or more than 9 digits, which the engine would convert) is also refused as `unsupported` rather than guessed. The last version is compared as a setting (`config_version: 4 → 5`). Older ones (Godot 3) are compared as written, without the engine's `_convert_to_last_version` renames |

**Changes.** Values compare whole and structurally (as node properties do), except input actions,
autoloads and script classes:

| Setting | Rows |
|---|---|
| `[input]` actions (`{"deadzone": …, "events": [Object(InputEvent…, …), …]}`) | An action added or removed, with its events listed; each key changed (`deadzone 0.5 → 0.2`); each event added (`(event 2 of 3)`, its place in the current list) or removed (`(was event 2 of 2)`); one "events reordered" row when the kept events changed order, showing the run that moved with `…` for the ends that did not. The rows give the current list exactly. Events are compared as exact values, repeats counted. Each is described from its saved properties: the key (`Ctrl+S (physical)`, names from Godot's key table, `src/keys.ts`), mouse button, joypad button or axis, and `on device N` unless it is −1 (all devices). The description is display only: two events with the same description are never matched; when an added and a removed event read the same, both rows say so, and different events with the same description in a reordered row are numbered (`A (physical) #1`) |
| `[autoload]` entries (`"*res://game.gd"`) | Added (with where it loads: `loaded first` or `loaded after Game`), removed, the path changed, the global variable (`*`) enabled or disabled, and one "load order" row when the autoloads on both sides changed order (their order is the engine's load order), showing the run that moved. The rows give the current load order exactly |
| `_global_script_classes` (Godot 3 keeps the project's script classes here, as a list sorted by name; processor version 15) | A row per class added, removed or changed, by its `class` name: `_global_script_classes Party: {"base": "Node", …} → {"base": "Node2D", …}`. The record's field is `["_global_script_classes", "Party"]`. Only when both sides are such a list, with each name once and the classes of both in the same order; otherwise the list is one changed value |
| Anything else | `[display] window/size/viewport_width: 1152 → 1920`, `… set to …`, `… unset (was …)`. A setting outside any section reads `config_version: 4 → 5`. The main scene is `[application] run/main_scene` |

An action or autoload of another shape, such as a hand-written value that is not a dictionary or
a string, is compared whole like any other setting. The order of other settings, comments and
spacing are not compared: a file that differs only in them reads "No setting changes". Nothing
is left out, so a comparison is partial only above the 1,000-change cap
(`changes_truncated`). Names in rows and each side of an order row are cut at 200 characters;
a record whose text was cut anywhere says so (`textCut`).

**Records** (version 7 contract, new ids): `section:<name>` (empty for the settings before the
first section) with the setting's key as the field; an input action's own keys and events have
the section chain `section:input` → `setting:input/<action>`. Kinds: `setting`, `input_action`,
`input_event`, `autoload`. Values are exact unless cut (no file-local references exist here).
`before.class` / `after.class` is `ProjectSettings`; `projectCoverage` counts the settings of
each side and those on both.

**Reuse.** No JavaScript or TypeScript reader or differ of `project.godot` was found. Python's
`godot-project-parser` reads it as TOML, which is not Godot's format (typed arrays, `Object(…)`
values). So LoreHub reuses its own Variant reader and adds only the ConfigFile layer above it.

**Fixtures.** `test/fixtures/project/godot-4.4/` and `godot-4.6.3/`, saved by each official
build through `ProjectSettings.save()` (the generator's `project` plan, below). The two
versions write the same text except `config/features` (`"4.4"` / `"4.6"`).

## Result shape

`GodotDiffResult` (`src/files.ts`) follows the shared engine-handler contract
([report-api.md](report-api.md#engine-handlers-shared-result-contract)). Its fields:

- `changes`: one element per leading summary line, each with `op`, `kind`, `target`, an
  optional `field` / `before` / `after`, and `text`. These are display texts, and each is
  bounded on its own: values at 200 characters (two sides of a changed value are cut around their
  first difference, from processor version 15: see "Long changed values" in
  [unity-diff.md](unity-diff.md#limits), which works the same way, the limit for a whole file
  included: a resource reference is written out as its whole path), and labels (node paths and
  names, resource labels, connections, property names) at 200 characters, cut with "…". A summary line is at
  most 1000 characters. Matching never uses these texts: it uses the exact values and
  positions, so two sub-resources whose labels read the same after cutting are still told
  apart. A sub-resource label shows a dictionary key in its position cut to 40 characters;
- `identical`;
- `before.class` / `after.class`: `PackedScene`, or the resource's type or script class;
- `warnings`, `partialReasons`, `omittedChanges`, `unreadable` (see "What is read");
- `coverage`: node, resource and connection counts, including how each was matched.

**Processor version 7** ([report-api.md](report-api.md#limitations-and-records)). The handler
passes two more things beside the result, not in it:
- `limitations` (partial only), set where each reason is emitted: shared ids, uids, paths,
  sub-resources or connections → `duplicate_identity`; nodes, connections or references whose
  identity could not be established, and unmatched entries not claimed added or removed →
  `identity_unresolved`; unresolved dictionary keys compared as different →
  `compared_as_whole`; sections, attributes or child order not compared → `field_not_compared`;
  a node type or kind change → `class_changed`; tile data not decoded → `tile_data_not_decoded`;
  changes past the cap → `changes_truncated`.
- `records`: one per change. Section ids: `node:<path>` (the node path relative to the scene
  root, as matched), `sub:<id>`, `ext:uid:<uid>` or `ext:path:<path>`, `conn:<JSON of from,
  signal, to, method>`, `resource` and `file`; an entity only on the earlier side, or one whose
  id would be cut, has none. Attributes are fields starting with `@` (`@name`, `@parent`,
  `@groups`, `@binds`, …); a tile cell is `tile_map_data`, `(x, y)`. A value is exact unless it
  holds a resource reference (whose id is file-local) or is cut.

## Format verification (Track G, item 1)

Done with the official Godot 4.6.3-stable and 4.5.2-stable win64 builds, checked against
the releases' SHA-512 sums. The headless editor ran an editor plugin that saved each step
through `EditorInterface.save_scene()`. Provenance and steps:
[packages/godot-diff/test/fixtures/README.md](../packages/godot-diff/test/fixtures/README.md).

| Assumption (proposal section 4) | Observed |
|---|---|
| `unique_id` survives saves, renames and reparenting | Yes, for scene-owned nodes. It also survives a reorder, a reopen and a reload from disk |
| First 4.6 save of an older scene | `unique_id` is added to every scene-owned node and to instance roots, and `load_steps` is dropped. Ext and sub ids are unchanged, and the second save is identical. An override entry stays without an id while its instanced scene has none |
| External and sub-resource ids stable | Yes, across resaves, reopen and a fresh editor session. Adding an external resource does not renumber the existing ones |
| Sibling order | Written in tree order. A reorder moves the section; scene-owned nodes have no index attribute |
| Signal connections | Written with `flags` only when not the default (`CONNECT_PERSIST`); `binds` is an array |
| Instanced scenes and overrides | The instance root takes the instanced scene's root id, and clashes are re-assigned in tree order (`SceneState::pack`, 4.6.3 `packed_scene.cpp`). Overrides carry the inner ids and may repeat. **This contradicts the proposal's id-only rule and was decided by the owner, see above** |

Not verified:

- Godot 4.7 and 4.8, released since: they are read the same way, but no fixtures were made
  with them.
- Inherited scenes (a root with `instance=`), `instance_placeholder`, and editor actions
  other than the scripted ones, such as cut and paste, Duplicate, or Make Local.
- Format 4 files (base64 `PackedByteArray`) other than the tile-map fixtures below.
- Large real projects. Scenes with a very large number of children per parent: order
  comparison stops above 4 million sibling pairs, and the result is then partial.

### Tile-map fixtures (G1.5 PR 1)

Made with the official 4.4-stable and 4.6.3-stable builds by the generator's `tiles` plan: a
`TileMapLayer` with cells at both int16 extremes, negative coordinates and a source id above
32767, then paint, clear and fill edits. After each save the plugin reloads the scene from disk
and records the engine's own `get_used_cells` with each cell's source, atlas coordinates and
alternative (`<step>-level.cells.json`). The tests check that the decoder gives exactly these
cells, and compare each pair's output with hand-written expected lines.

| Observed | 4.4-stable | 4.6.3-stable |
|---|---|---|
| Erasing the last cell of a layer | property no longer saved | an all −1 record is saved, the property is dropped at a later save |
| Erasing a cell in one layer | other layers unchanged | another layer's bytes re-serialized in a different order |
| Source id 40000 | read back as −25536 | read back as −25536 |

## Limitations

- No cross-file resolution. An instanced scene's effective contents, an inherited scene's
  base and script defaults are not computed; only this file's own entries are compared.
- A renamed or moved instance root (and its overrides) reads as removed plus added.
- A changed value is reported whole. Arrays and dictionaries are not diffed element by
  element, and long values are cut at 200 characters, around their first difference. The
  exceptions are `tile_map_data` on a `TileMapLayer` (see "Tile maps") and the lists named under
  "Project settings".
- Tile data is decoded only on nodes declared `TileMapLayer` in this file on both sides. An
  override on a node inside an instanced scene, a node whose type changed, a `TileMap` (the
  pre-4.3 node) and `TileSet` resources keep the whole-value comparison. Tile set sources are
  not resolved: a cell shows source and atlas numbers, not the tile's name or texture.
- A dictionary key that refers to an unresolvable resource makes its whole dictionary read
  as changed (and the result partial), even if nothing else in it changed.
- A sub-resource referenced only from a connection, or from a left-out entry, can only be
  matched by its local id and type.
- Uid paths into instanced scenes are not resolved (see above). The cases are tested with
  hand-written files in the 4.6 layout, not editor-saved ones.
- Of Godot's value checks, only string escapes and surrogates are repeated. Malformed
  constructor arguments, invalid base64 and repeated property names are read without error.
- The handler accepts `.tscn`, `.tres` and `project.godot` only (`override.cfg` and other
  ConfigFile texts are not taken). Binary `.scn` / `.res` stay without a handler, so a report shows them as `unsupported` / `no_handler`, as before.

## Existing implementations compared

Checked against the pinned sources below (source reading only: nothing was run, and no code
or fixtures were copied).

| Project | Pinned at | License, language | What it does | Relevant here |
|---|---|---|---|---|
| [hyprtuna/gdmerge](https://github.com/hyprtuna/gdmerge) | `4761a52` | MIT, Rust | `.tscn`/`.tres` diff and three-way merge tool | Nodes keyed by full path, external resources by uid then path, sub-resources by their single referrer and otherwise by content (`crates/tscn/src/scene.rs`). It does not use `unique_id`. Its lexer checks surrogate pairs as Godot does (`lex.rs`), and since PR #42 (`260d599`) its reports bound names as well as values (`report.rs`) |
| [fernforestgames/godot-resource-parser](https://github.com/fernforestgames/godot-resource-parser) | `fa482af` (archived) | MIT, TypeScript | Parser to typed objects | Numbers become JS numbers through `parseFloat`/`parseInt`, so the source text is lost. `\u` uses `String.fromCharCode` without surrogate checks, and there is no `\U`. Its test fixtures come from Godot's demo projects (MIT, attribution in their README) |
| [stevearc/godot_parser](https://github.com/stevearc/godot_parser) | `4aec5d3` | MIT, Python (pyparsing) | Parse, edit and write Godot files | Numbers through pyparsing's `common.number`. `tree.py` can overlay an inherited scene's nodes, reading the base scene from the project on disk (`files.py` `load_parent_scene`) |
| Godot `VariantParser`, `ResourceFormatLoaderText`, `SceneState` | `4.6-stable` (`89cea14`) | MIT, C++ | The engine's own reader | The reference for syntax and loading: surrogate pairs, constructor and base64 checks, uid-path recovery, sub-resources in file order, inherited state. Not a dependency: LoreHub does not run Godot |

**Why the TypeScript implementation is kept.** None of these fits LoreHub's requirements as
it stands:

- identity by `unique_id`, scoped to scene-owned nodes (the owner's decision above); gdmerge
  keys nodes by path, and the others have no identity model;
- no identity inferred from content; gdmerge falls back to content for sub-resources;
- numbers kept as source text; the TypeScript and Python parsers convert them;
- no runtime loading of other files;
- the same language and package boundaries as the rest of LoreHub, with no new runtime or
  dependency.

**Worth reusing (as techniques, not code).**

- Godot's own checks, as in F126.
- gdmerge's bounding of names as well as values (F127), and its use of attributed fixtures.
- The single-referrer rule for sub-resources, which LoreHub already uses.
- stevearc's inherited-tree overlay, as a reference if inherited scenes are ever resolved.

**Still deferred.**

- Effective inherited and instanced scenes, and resolving uid paths: these need cross-file
  resolution.
- Format 4 base64 versus numeric packed arrays.
- Typed and numeric equivalence without losing precision.
- Godot's constructor, base64 and repeated-property checks.
- A broader corpus of real scenes with recorded provenance.
