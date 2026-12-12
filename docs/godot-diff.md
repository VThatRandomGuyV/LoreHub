# godot-diff: Godot text scenes and resources

`packages/godot-diff` compares two versions of a Godot `.tscn` or `.tres` file and reports
one line per change. It is the first slice of Track G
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
processor version 4.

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
- `unsupported`: a binary file or a Godot 3 file.
- `error`: malformed text, with the side and line. It never throws.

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

## Result shape

`GodotDiffResult` (`src/files.ts`) follows the shared engine-handler contract
([report-api.md](report-api.md#engine-handlers-shared-result-contract)). Its fields:

- `changes`: one element per leading summary line, each with `op`, `kind`, `target`, an
  optional `field` / `before` / `after` (values cut at 200 characters), and `text`;
- `identical`;
- `before.class` / `after.class`: `PackedScene`, or the resource's type or script class;
- `warnings`, `partialReasons`, `omittedChanges`;
- `coverage`: node, resource and connection counts, including how each was matched.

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
- Format 4 files (base64 `PackedByteArray`).
- Large real projects. Scenes with a very large number of children per parent: order
  comparison stops above 4 million sibling pairs, and the result is then partial.

## Limitations

- No cross-file resolution. An instanced scene's effective contents, an inherited scene's
  base and script defaults are not computed; only this file's own entries are compared.
- A renamed or moved instance root (and its overrides) reads as removed plus added.
- A changed value is reported whole. Arrays and dictionaries are not diffed element by
  element, and long values are cut at 200 characters.
- A dictionary key that refers to an unresolvable resource makes its whole dictionary read
  as changed (and the result partial), even if nothing else in it changed.
- A sub-resource referenced only from a connection, or from a left-out entry, can only be
  matched by its local id and type.
- The handler accepts `.tscn` and `.tres` only. Binary `.scn` / `.res` stay without a
  handler, so a report shows them as `unsupported` / `no_handler`, as before.
