# lorehub-diff: supported formats, assumptions and limitations

What `lorehub-diff` reads, what it assumes about the files, and where its
answers stop. Design notes and the snapshot schema are in
[mcp-research.md](mcp-research.md). The output contract (change events) is
[`packages/uasset-diff/src/events.ts`](../packages/uasset-diff/src/events.ts).

## Input files

| Accepted | Refused (status `error`, with the reason) |
|---|---|
| A single editor-saved `.uasset` package: header and export data in one file, properties written as tagged (versioned) properties. | **Cooked packages**: `PKG_FilterEditorOnly` set (editor-only data such as graphs is stripped), or `PKG_UnversionedProperties` set (properties have no tags). Split `.uasset`/`.uexp` files, `.pak` and IoStore (`.utoc`/`.ucas`) containers are cooked formats and are not read. |
| `FileVersionUE5` from **1012** to **1018**. | Older than 1012: UE 5.3 and earlier use a different property-tag layout. Newer than 1018: not verified, so not decoded on a guess. |

The range lives in `SUPPORTED_UE5_VERSIONS` (`packages/uasset-diff/src/uasset/package.ts`) and is
checked before anything is decoded.

### Version assumptions

| Assumption | Where it matters | Verified on |
|---|---|---|
| `FileVersionUE5` 1012 (`PROPERTY_TAG_COMPLETE_TYPE_NAME`) or newer: a property tag stores its full type name as a tree of FNames. | Every property value (`packages/uasset-diff/src/uasset/props.ts`) | UE 5.8.4 (CL 58902052), version 1018 |
| 1011+ (`PROPERTY_TAG_EXTENSION_AND_OVERRIDABLE_SERIALIZATION`): an object's properties start with a one-byte serialization-control preamble. | Every object | 5.8.4 |
| 1008+ (`ADD_SOFTOBJECTPATH_LIST`): soft object paths in property data are int32 indices into the package's soft-path table. | Soft references | 5.8.4 |
| 1010+ (`SCRIPT_SERIALIZATION_OFFSET`): exports record where their tagged properties end, so the native data after them can be found. | Graph-node pins; native data hashes | 5.8.4 |
| Graph-node pins follow the properties in the `UEdGraphPin::SerializeAsOwningNode` layout of 5.8 (PinId, name, friendly name, source index, tooltip, direction, `FEdGraphPinType`, defaults, links, sub-pins, parent, pass-through, persistent GUID, bit field). | Nodes, pins, links (`packages/uasset-diff/src/uasset/pins.ts`) | Every node in the 5.8.4 samples parses to its last byte. |
| A Base-history `FText` ends with an extra uint32 (0 in every sample). | Text properties | 5.8.4 |
| FName instance numbers are kept on exports, so `BlackboardKeyType_Bool_0` and `_1` are different objects. | Blackboard key identity | vendored parser patch, see `packages/uasset-diff/vendor/uassets/README.md` |

Files from UE 5.4 to 5.7 fall in the accepted range and use the same
property-tag format, but no sample from those versions has been tested.
Treat their output as unverified.

## Asset classes

| Class | Support |
|---|---|
| `BlackboardData` | Keys (name, type, base class, enum, instance synced, category, description) and every other saved property. |
| `Blueprint` (Actor and AIController Blueprints tested) | Parent class, interfaces, member variables, components (SCS), event graphs, functions, macros and delegate graphs with their nodes, pins and links, class defaults, and every other saved property through the catch-all. |
| Other classes whose name ends in `Blueprint` (Widget, Anim, ...) | Read with the same Blueprint rules. Their extra data (widget trees, anim graphs) is diffed only by the catch-all. Untested. |
| Anything else (materials, meshes, `UserDefinedStruct`, levels, ...) | Status `unsupported`, exit code 3. The text says whether the files' bytes differ. Never "No changes". |

## What the result guarantees

- **Identity, not position or name.** Entities are matched by GUID (variables,
  components, graphs, nodes), by key-type subobject (Blackboard keys), by
  object path (other objects), and pins by direction + name within their node.
  Nothing is matched by array index, and no rename or replacement is inferred
  from position, links or timing.
- **Unique ids are checked.** In every collection matched by id, an id that
  occurs twice on one side cannot be matched. Those entities are left out,
  listed in `warnings`, and the status is `partial`.
- **Incomplete decoding never becomes a change.** If a collection could not be
  fully decoded (a list property that did not decode, a reference that does
  not resolve, an entity whose id was in the part that failed), the snapshot
  lists it in `incomplete`. Nothing in it is reported as added or removed, and
  the status is `partial`. A node that failed to decode is not compared, and
  links are reported only between nodes matched and decoded on both sides.
- **Unparsed values are still compared.** A property the decoder can't read is
  kept as its byte hash (`$unparsed`), so a change to it is reported as
  "changed (undecoded value)" and is never silently equal.
- **"No changes" is qualified when it has to be.** With status `partial`, the
  text is "Partial diff: no changes found, but ...". With status `unsupported`,
  the text says whether the bytes differ. Plain "No changes" means status `ok`:
  everything compared was equal. The bytes can still differ in data that is
  deliberately not compared (below); `identical` in the JSON says whether they do.

## Deliberately not compared

- Node positions and sizes, comment-bubble state, compiler messages on nodes.
- `PinId` (kept in the snapshot as `id`): the editor can assign a new one on save.
- Pin tooltips and friendly names (regenerated by the editor).
- Compiled output: generated classes, `Function` objects (including
  `ExecuteUbergraph`), `ComponentDelegateBinding`s.
- Editor bookkeeping on the Blueprint: last edited documents, system version,
  category sorting.
- The package summary (saved hash, package GUIDs, engine version), the
  thumbnail and the asset registry data.
- The order of Blackboard keys. A reorder is reported as "No changes".

## Known limitations

- **Variable renames.** One rename is one line. The Get/Set nodes that read or
  write the variable in this Blueprint (self-context, same VarGuid) take the
  new name in their title, value pin and links before comparison, and
  everything else on them is still compared. Not covered: function-local
  variables (they are properties of the function entry node, so a rename shows
  as a property change), and references to the variable by name elsewhere
  (e.g. a `SetTimerByFunctionName` string, another Blueprint's nodes).
- **Replacing a node** (e.g. a call to `Max` changed to `Min`) is reported as
  the node removed and a node added, because that is what the editor saves: a
  new node with a new GUID. Pairing them as a replacement would be a
  presentation feature on top of the events, not part of the diff.
- **A key deleted and re-added** with the same name, or a variable deleted and
  recreated, is removed + added (new identity), never a rename.
- **Duplicated Blueprints share VarGuids.** Within one file this is handled
  (only self-context references follow a rename); across files nothing is
  matched.
- **Not decoded, compared as opaque values:** `FText` histories other than None
  and Base (e.g. string-table and formatted text), native data after the
  properties of objects other than graph nodes.
- **Unverified layouts:** map-typed pins and variables (value-type layout from
  engine source, no sample), and every engine version other than 5.8.4.
- **Text output is not a stable interface.** The change events and their JSON
  fields are; `text` is a rendering of them and may be reworded.
