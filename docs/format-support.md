# lorehub-diff: supported formats, assumptions and limitations

What `lorehub-diff` reads, what it assumes about the files, and where its
answers stop. Design notes and the snapshot schema are in
[mcp-research.md](mcp-research.md). The output contract (change events) is
[`packages/uasset-diff/src/events.ts`](../packages/uasset-diff/src/events.ts).

## Input files

| Accepted | Refused (status `unsupported`, with the side and the reason; exit code 3) |
|---|---|
| A single editor-saved `.uasset` package: header and export data in one file, properties written as tagged (versioned) properties. | **Cooked packages**: `PKG_FilterEditorOnly` set (editor-only data such as graphs is stripped), or `PKG_UnversionedProperties` set (properties have no tags). Split `.uasset`/`.uexp` files, `.pak` and IoStore (`.utoc`/`.ucas`) containers are cooked formats and are not read. |
| `FileVersionUE5` from **1012** to **1018**. | Older than 1012: UE 5.3 and earlier use a different property-tag layout. Newer than 1018: not verified, so not decoded on a guess. |

The range lives in `SUPPORTED_UE5_VERSIONS` (`packages/uasset-diff/src/uasset/package.ts`) and is
checked before anything is decoded. A refused format is a known limit, not a failure: the result is
`unsupported` with `reason` (e.g. "before: package format UE5 1004 (UE 5.0.2) is older than UE 5.4
(1012) and not supported"), and `before`/`after` name the asset where the package tables do. Status
`error` is kept for files that cannot be read at all (not a package, truncated, corrupt), or whose
asset object fails to decode.

### Version assumptions

| Assumption | Where it matters | Verified on |
|---|---|---|
| `FileVersionUE5` 1012 (`PROPERTY_TAG_COMPLETE_TYPE_NAME`) or newer: a property tag stores its full type name as a tree of FNames. | Every property value (`packages/uasset-diff/src/uasset/props.ts`) | UE 5.8.4 (CL 58902052), version 1018 |
| 1011+ (`PROPERTY_TAG_EXTENSION_AND_OVERRIDABLE_SERIALIZATION`): an object's properties start with a one-byte serialization-control preamble. | Every object | 5.8.4 |
| 1008+ (`ADD_SOFTOBJECTPATH_LIST`): soft object paths in property data are int32 indices into the package's soft-path table. | Soft references | 5.8.4 |
| 1010+ (`SCRIPT_SERIALIZATION_OFFSET`): exports record where their tagged properties end, so the native data after them can be found. | Graph-node pins; native data hashes | 5.8.4 |
| Graph-node pins follow the properties in the `UEdGraphPin::SerializeAsOwningNode` layout of 5.8 (PinId, name, friendly name, source index, tooltip, direction, `FEdGraphPinType`, defaults, links, sub-pins, parent, pass-through, persistent GUID, bit field). | Nodes, pins, links (`packages/uasset-diff/src/uasset/pins.ts`) | Every node in the 5.8.4 samples parses to its last byte. |
| `FText` (`FText::SerializeText`): uint32 flags, int8 history type, history data. A Base history (namespace, key, source string) ends with a DevNotes `FString` when the package's `FFortniteMainBranchObjectVersion` is `AddDevNotesToFText` (260) or later and editor-only data is kept; earlier packages have none. Layout and version gate from CUE4Parse's `FText.cs` and `FFortniteMainBranchObjectVersion.cs` (Apache-2.0; the enum's 261st entry, 260), confirmed on real assets. | Text properties, pin friendly names and default texts | 5.6.0 (FortniteMain 207, no DevNotes) and 5.8.4 (268, DevNotes) template Blueprints |
| `NamedFormat` (1) and `OrderedFormat` (2) histories: a format-pattern `FText`, then the arguments (`TMap<FString, FFormatArgumentValue>` or `TArray<...>`; each an int8 type, then int64, uint64, float, double or `FText`). | Formatted texts, e.g. split-struct pin names on Enhanced Input nodes | 5.6.0 and 5.8.4 |
| FName instance numbers are kept on exports, so `BlackboardKeyType_Bool_0` and `_1` are different objects. | Blackboard key identity | vendored parser patch, see `packages/uasset-diff/vendor/uassets/README.md` |

Files from UE 5.4 to 5.7 fall in the accepted range and use the same
property-tag format. Epic's UE 5.6.0 template Blueprints (from the sandbox
pilot) decode fully; no 5.4, 5.5 or 5.7 sample has been tested. Treat their
output as unverified.

## Asset classes

| Class | Support |
|---|---|
| `BlackboardData` | Keys (name, type, base class, enum, instance synced, category, description) and every other saved property. |
| `Blueprint` (Actor and AIController Blueprints tested) | Parent class, interfaces, member variables, components (SCS), event graphs, functions, macros and delegate graphs with their nodes, pins and links, class defaults, and every other saved property through the catch-all. |
| `AnimBlueprint` (pilot template and an MCP-edited copy, UE 5.6 and 5.8) | Everything a Blueprint has, plus the AnimGraph and every graph nested in its nodes: state machines, states, transition rules (and conduits, untested), each matched by GraphGuid with its nodes, pins and links. State machine nodes are titled `State machine Locomotion`, `State Idle`, `Transition Idle to Walk / Run`, `Alias To Falling`, `Entry`; changes inside them are located as `(AnimGraph > Locomotion > Transition Idle to Walk / Run)`. |
| Other classes whose name ends in `Blueprint` (Widget, Control Rig, ...) | Read with the same Blueprint rules. Their extra data (widget trees, RigVM models) is diffed only by the catch-all. A graph owned by a node is listed as a graph (kind `subgraph`) whatever its class. Untested beyond the pilot files. |
| Anything else (materials, meshes, `UserDefinedStruct`, levels, ...) | Status `unsupported`, exit code 3. The text says whether the files' bytes differ. Never "No changes". |

## What the result guarantees

- **Identity, not position or name.** Entities are matched by GUID (variables,
  components, graphs, nodes, including graphs nested in nodes and their nodes),
  by key-type subobject (Blackboard keys), by object path (other objects), pins
  by direction + name within their node, and a node's optional pin settings
  (`ShowPinForProperties`) by property name.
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
  "changed (undecoded value)" and is never silently equal. A named field built
  from one (a variable's category) shows "(undecoded)", never "(none)".
- **Class defaults say what an unsaved value is.** A default saved on one side
  only is the parent class value on the other side for a parent class
  property, but the type's zero value for one of the Blueprint's own
  variables ("Default set: Speed = 600 (was the zero value)"). A variable's
  default is matched across versions by the variable's GUID, so it follows a
  rename, a swap of two names or a rename onto a freed name. The default of a
  variable added or removed in the same change (including one deleted and
  recreated under the same name) is "Default added: X = v (new variable)" or
  "Default removed: X (was v; variable removed)"; an element added to or
  removed from an existing array variable is an ordinary change. If the
  variables could not all be decoded, or a name can't be tied to one variable,
  the unsaved side is left out and the text says so ("Default set: X = true
  (previous value unknown)"), even for a bool. The zero value is observed for
  bools and object references; for numbers and strings it is inferred.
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
  `ExecuteUbergraph`), `ComponentDelegateBinding`s, structs defined inside a
  generated class (the anim compiler's `AnimBlueprintGeneratedConstantData` /
  `MutableData`), and anim Blueprint extensions (`AnimBlueprintExtension_*`,
  e.g. the compiled property access library that
  `AnimBlueprintExtension_PropertyAccess` writes at compile time), which are
  also left out of the Blueprint's `Extensions` list and of the warnings.
- In `ShowPinForProperties` (anim graph nodes, Make/Break struct nodes): the
  friendly name, tooltip, category and other flags of each entry, and the
  order of the entries. The editor rebuilds the list from the struct
  (`FOptionalPinManager::RebuildPropertyList`) and keeps only `bShowPin` and
  the three override settings, by property name; those are compared, by name.
  An entry on one side only (a property the struct gained or lost) is
  reported as added or removed, even when its pin is hidden.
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
- **Not decoded, compared as opaque values:** `FText` histories other than
  None, Base, NamedFormat and OrderedFormat (ArgumentFormat, AsNumber,
  AsPercent, AsCurrency, AsDate, AsTime, AsDateTime, Transform,
  StringTableEntry, TextGenerator), and Gender format arguments; native data
  after the properties of objects other than graph nodes. A formatted text's
  value is its pattern and arguments as saved, e.g. `{0} items [0=3]`, not the
  text the editor would display (that depends on culture and format modifiers).
- **Anim Blueprint class defaults still carry compiled anim nodes.** The
  compiler writes each anim graph node's runtime struct into the class
  defaults under a generated name (`AnimGraphNode_StateResult_1`, with
  `LinkID`s). Those properties are compared like any class default, so adding
  or removing an anim node can also show `Default changed: ...LinkID 24 → 27`
  lines. Telling them from parent class properties needs the generated
  class's property list, which is not decoded.
- **State machine edits verified:** a transition's settings, a rule graph's
  nodes and links (pilot copy edited through the Unreal MCP). Adding or
  removing states and transitions, renaming a state and moving a transition
  are covered by synthetic tests only: the MCP cannot delete or create
  state machine nodes. A transition's title follows its states, so a
  transition moved between surviving states is reported as its rewired link,
  not also as a title change. When one of its ends is a state added or removed
  in the same change (whose links are only counted on that state's line), the
  title change is reported: `Node changed: Transition Idle to Run → Transition
  Idle to Jump`.
- **Control Rig (RigVM) graphs are not read.** Their model objects (`RigVMLink`,
  unit, variable and comment nodes) sit under a graph but are not `UEdGraphNode`s
  with pins, so they fail as "pins: ..." and the result is `partial`.
- **Pins are matched by name.** An engine resave that renames a pin (e.g. a
  cast node's output after the class's display name changed) shows that pin's
  links as rewired.
- **Unverified layouts:** map-typed pins and variables (value-type layout from
  engine source, no sample), and every engine version other than 5.8.4.
- **Text output is not a stable interface.** The change events and their JSON
  fields are; `text` is a rendering of them and may be reworded.
