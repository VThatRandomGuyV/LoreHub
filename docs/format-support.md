# lorehub-diff: supported formats, assumptions and limitations

What `lorehub-diff` reads, what it assumes about the files, and where its
answers stop. Design notes and the snapshot schema are in
[mcp-research.md](mcp-research.md). The output contract (change events) is
[`packages/uasset-diff/src/events.ts`](../packages/uasset-diff/src/events.ts).

This page covers Unreal `.uasset` files. `lorehub-diff` sends Godot `.tscn` / `.tres` and
`project.godot` files to the Godot differ ([godot-diff.md](godot-diff.md)) and Unity `.unity` / `.prefab` / `.asset` /
`.mat` / `.anim` / `.controller` files to the Unity differ ([unity-diff.md](unity-diff.md)), and `.ini` files to the Unreal
config differ ([unreal-config-diff.md](unreal-config-diff.md)), each with its own formats and
limits.

## Input files

| Accepted | Refused (status `unsupported`, with the side and the reason; exit code 3) |
|---|---|
| A single editor-saved `.uasset` package: header and export data in one file, properties written as tagged (versioned) properties. | **Cooked packages**: `PKG_FilterEditorOnly` set (editor-only data such as graphs is stripped), or `PKG_UnversionedProperties` set (properties have no tags). Split `.uasset`/`.uexp` files, `.pak` and IoStore (`.utoc`/`.ucas`) containers are cooked formats and are not read. |
| `FileVersionUE5` from **1012** to **1018**. | Older than 1012: UE 5.3 and earlier use a different property-tag layout. Newer than 1018: not verified, so not decoded on a guess. |

The range lives in `SUPPORTED_UE5_VERSIONS` (`packages/uasset-diff/src/uasset/package.ts`) and is
checked before anything is decoded. A refused format is a known limit, not a failure: the result is
`unsupported` with `reason` (e.g. "before: package format UE5 1004 (UE 5.0.2) is older than UE 5.4
(1012) and not supported"), `unreadable` gives it as a typed code for each side that was not read
(`unreal_before_5_4` for this one, `other` for the rest; processor version 15, #77), and
`before`/`after` name the asset where the package tables do. Status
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
| `WidgetBlueprint` and its subclasses (public projects, UE 5.4 to 5.7) | Everything a Blueprint has, plus its widgets and animations, matched by name: a widget's class, the panel it is in, the order of a panel's children, its saved properties and its place in the panel (`Slot.…`); an animation with everything in it. The compiled copy of both is compared too ([below](#what-the-result-guarantees)). |
| Other classes whose name ends in `Blueprint` (Control Rig, ...) | Read with the same Blueprint rules. Their extra data (e.g. RigVM models) is diffed only by the catch-all. A graph owned by a node is listed as a graph (kind `subgraph`) whatever its class. Untested beyond the pilot files. |
| Anything else (materials, meshes, textures, animations, input assets, `UserDefinedStruct`, levels, ...) | The [generic comparison](#generic-comparison): objects by path, their decoded properties, and hashes of everything it does not decode. Status `partial` for every class until a class is verified (the list is empty). |

## What the result guarantees

- **Identity, not position or name.** Entities are matched by GUID (variables,
  components, graphs, nodes, including graphs nested in nodes and their nodes),
  by key-type subobject (Blackboard keys), by object path (other objects), pins
  by direction + name within their node, a node's optional pin settings
  (`ShowPinForProperties`) by property name, and the widgets and animations of a
  Widget Blueprint by name.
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
  links are reported only between nodes matched and decoded on both sides
  (inputs, next, are the exception).
- **An input says what it uses.** The editor ignores the default of a linked
  input pin, and resets it to the type's own default when the pin is linked. So
  an input that gains or loses its connection is one change between its default
  and what is linked to it: `Pin connected: Set Max.Max "10.0" → from Get Limit`,
  `Pin disconnected: Set Max.Max from Get Limit → "0.0"`. The JSON event (field
  `value`) also keeps the default left behind. An input that is linked to
  something else is a rewired link, and one with no default to name (an object,
  a pose) a link added or removed. Each names the other node even when it was
  added or removed in the same change; the other links of such a node (exec pins,
  outputs, pins that are new themselves) are only counted on its own line.
  Reroute nodes only lay out a wire, so the output behind them is named: `Link rewired:
  Apply.Damage ← Get B.Value, through a reroute (was Get A.Value)`. When that is the
  same output as before, only the route changed, and the line says so: `(same source,
  now through a reroute)`. An end that can't be read is said to be so. A default that
  changed while neither side uses it (the pin is linked on both, or split into its
  members) is still reported, as "not in use".
- **Widgets are matched by name, never by their place in a list.** The editor keeps
  the names in a Widget Blueprint unique. A widget moved into another panel is one
  change of its `parent`; a panel whose children changed places says their order. An
  added or removed widget or animation is one line, without its own properties (as for
  components and nodes). The line of an added, removed or moved widget says which one it
  comes after in its panel. A rename is told only when the asset proves it: newer engine
  versions save an id per widget variable, which follows a rename, also when another
  widget has the old name now or had the new one before; without it, a renamed widget is
  one removed and one added. If a file's widget list doesn't hold exactly the widgets of
  its tree, or the panels and their slots disagree, nothing is guessed: the lists are
  compared as saved, by position.
- **Inside a widget animation, a binding goes by the widget it animates and a track by
  the property**: `Animation Fade: MovieScene.ObjectBindings[Title].Tracks[RenderOpacity]…`
  (`[Title.Slot]` is the widget's place in its panel). The engine sorts the bindings by a
  random id, so animating one more widget moves the others in the list. A binding goes by
  its id where the asset doesn't tie that id to one widget, the same on both sides. Entries
  that nothing tells apart, and the sections of a track, are compared by position.
- **The compiled copy of the widgets is counted, not repeated.** The generated class
  holds a copy of the widgets and animations, which the compiler makes. It is compared
  the same way (an animation by its label when the copy's object has another name). A
  change the copy shares with the Blueprint, with the very same content (the whole widget
  and its place, for one added or removed), is only counted, on one line: `Compiled copy:
  has the same 113 changes to widgets and animations, not listed again`. Every other
  change of the copy is listed as its own: `Compiled copy: Widget Title: Text A → B`. A
  widget added or removed in both, but with other content, says so (`not the same as the
  Blueprint's`). A copy saved without its widgets is one line (`saved widgets 27 → 0`).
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
  the text says whether the bytes differ. The generic comparison says "No
  changes" only for identical bytes, and otherwise "No semantic changes (bytes
  differ in data LoreHub does not compare)"; the web app shows "No semantic changes", with the rest
  in its details. Plain "No changes" means status `ok`:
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
  also left out of the Blueprint's `Extensions` list and of the warnings. The
  compiled copy of a Widget Blueprint's widgets and animations is compared
  (above).
- The order of a Widget Blueprint's list of all widgets (`AllWidgets`): the editor
  empties it on load and fills it from the widget tree on save. The order inside
  each panel is compared.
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

## Generic comparison

Every asset that is not a Blueprint (any class ending in `Blueprint`) or `BlackboardData` is
compared by `packages/uasset-diff/src/generic.ts`. It knows no class: it compares what every
editor-saved package has, and says which parts it decoded and which it only hashed. The format
gate above applies first; the dedicated Blueprint, anim Blueprint and Blackboard paths are
unchanged.

### Domains

The file is cut into ranges that cover every byte exactly once. The result's `coverage` gives
each side's byte count per domain; the domains sum to the file size.

| Domain | Bytes | Compared as | Reported as |
|---|---|---|---|
| Header | From the start to the summary's `TotalHeaderSize`: summary, name, import and export tables, thumbnails, asset registry data | Not compared (only `identical`) | — |
| Objects | Each export, by full object path, with its class | Added, removed, class changed | `Object added: …`, `Object removed: …`, `class A → B` |
| Tagged properties | Each export's properties | Decoded values, as the Blueprint catch-all does. A value the decoder can't read keeps its byte hash. | `P a → b`, `P changed (undecoded value)` |
| Large arrays | An array of more than 128 elements (`LARGE_ARRAY`) | Its length and the hash of its value, as one value. Undecoded values inside it still count as undecoded (coverage, warning, `partial`), and the kept value records how many. | `P changed (N → M elements; compared as a whole)` |
| Native data | Each export's bytes before and after its properties (`SerialOffset` to `ScriptSerializationStartOffset`, `ScriptSerializationEndOffset` to the end) | SHA-256 hash and length | `native data changed, not decoded (a → b)` |
| An object whose properties fail to decode | Its whole range | SHA-256 hash and length | `changed, compared as bytes because its properties could not be decoded` |
| After the exports | From the last export to `PayloadTocOffset` (inline bulk data, if any) | SHA-256 hash and length | `Package data changed, not decoded: package data after the exports …` |
| Package trailer | From `PayloadTocOffset` to the end: the payload table and the payloads stored in the file (texture pixels, mesh source data) | SHA-256 hash and length | `Package data changed, not decoded: package trailer …` |
| Gaps | Bytes between exports that no export claims | SHA-256 hash and length | `Package data changed, not decoded: bytes between exports …` |
| Sidecar files (`.ubulk`, `.uptnl`) | Not part of this file | They are separate paths in the commit, each with its own outcome | — |

The ranges are checked before anything is compared. A header size (`TotalHeaderSize`) that is
negative, past the end of the file or before the export table, an export range outside the file,
property offsets outside their export, an export that starts inside the header, or two exports
that overlap make the result `error` ("package byte layout is not valid"). A hashed region is
never called complete bulk-data coverage: it is only "data LoreHub does not decode".

The property reader is bounded too. A tag with a negative size, a value that would run past the
end of the properties, or a list whose end lies past it is not a property list: that object is
compared as its bytes (`partial`). An object whose reader stopped outside its declared property
range is treated the same way. So no byte is counted twice and no domain is negative.

Measured on the 461 `.uasset` files of the pilot working copy (UE 5.8): every first export starts
exactly at `TotalHeaderSize`; no gaps or overlaps; every property reader stopped inside its
range; thumbnails and the asset registry data are in the header; the region after the exports
holds 4 bytes; texture and mesh payloads are in the trailer.

### Identity

- Objects are matched by full object path (`Outer.Name`, with FName instance numbers). A path
  that occurs twice on one side is left out on both sides, named in `warnings`, and makes the
  result `partial`. No object is matched by position, class or content.
- A renamed or moved object is removed + added. A class change on the same path is one event.
- Arrays are matched by index, except the keyed arrays below, where each element is matched by a
  declared key. A key that occurs twice on one side, or a side that is not keyed, falls back to
  index matching.

| Class | Array | Key |
|---|---|---|
| `MaterialInstanceConstant` | `ScalarParameterValues`, `VectorParameterValues`, `DoubleVectorParameterValues`, `TextureParameterValues`, `TextureCollectionParameterValues`, `RuntimeVirtualTextureParameterValues`, `SparseVolumeTextureParameterValues`, `FontParameterValues` | `ParameterInfo.Name`; a layer or blend parameter also by its association and index |

### Absent values

Unreal does not save a property equal to its class default, and the generic comparison does not
know the default. A property saved on one side only is reported with the default as unknown:
`P = v (previously not saved: the class default, value unknown)` or `P no longer saved (was v;
now the class default, value unknown)`. Nothing is inferred, not even for a bool (the event has
`unsaved: "unknown"`).

### Status

In this order:

1. **`error`:** a side can't be read, or its byte layout is not valid (above).
2. **`unsupported`:** a side fails the format gate.
3. **`partial`** when any of these holds, each with its reason in the text and `partialReasons`:
   - the asset class differs between the sides (contents not compared);
   - an object's properties failed to decode, or an object path is duplicated;
   - a value is not decoded (compared as its hash), on either side, even if equal;
   - data LoreHub does not decode (native data, package data, an object compared as bytes)
     changed;
   - more than 1,000 changes (`MAX_GENERIC_EVENTS`): 1,000 are stored, edits to existing objects
     first ([below](#over-the-limit)), and `omittedChanges` counts the rest. The report API carries
     that count (`eventsNotStored`) and the revision page says how many changes were found, stored
     and received. The cap bounds the number of events, not their bytes: the worker's and the
     stored report's own limits still apply;
   - the class is not on the verified list.
4. **`ok`:** only for a verified class, with every property decoded and every hashed region
   unchanged. Header bytes may differ (the summary, the tables and the thumbnail change on every
   save); `identical` says whether they do.

The verified list (`VERIFIED_GENERIC_CLASSES`) is **empty**. A class joins it only with an
authorized edit pair that names the edit and a plain resave pair, recorded below, and the owner's
approval. Until then every generic result is `partial`, and the text ends with "Partial
comparison: … (see warnings)".

### Over the limit

Added and removed objects are found before edits. Until processor version 14 a result kept the
first 1,000 changes, so a level with thousands of new objects kept none of its edits (issue #74).
Now a result with more than 1,000 changes, and only such a result, keeps:

1. every package data change;
2. edits to objects both sides have: the first edit of every object, then the second of every
   object, and so on, so that one object with many edits can't hide the others. Data LoreHub does
   not decode comes after every decoded edit;
3. whole objects added or removed, the outermost first: an actor before its components.

It stores the kept edits in the order they were found, then the kept objects, then package data.
Whatever shortens the list later (the API's response limit, the page) leaves out objects before
edits.

`omittedByKind` says what was left out: `op`, `kind`, for whole objects their `class`, and `count`,
the most first. At most 40 kinds are listed on their own (`MAX_OMITTED_KINDS`); the rarer ones are
added up per `op` and `kind`, without a class. A class name is cut at 200 characters. The counts
always add up to `omittedChanges`.

### Evidence (UE 5.8, LoreHubTest editor, through the Unreal MCP)

Each asset was duplicated from a pilot template copy, saved (v0), resaved (v1), and edited once
(v2). The editor saves only a dirty package, so the resave set one property and set it back
before saving: v0 → v1 is a resave after a reverted edit, not an untouched resave. The files
stayed in a scratch directory and are not committed.

| Class | Resave v0 → v1 | Edit v1 → v2 | Edit event | Other events in the edit pair |
|---|---|---|---|---|
| `InputAction` | No changes (byte-identical) | Value type | `ValueType = EInputActionValueType::Axis1D (previously not saved …)` | none |
| `InputMappingContext` | No changes (byte-identical) | A mapping's key | `DefaultKeyMappings.Mappings[0].Key.KeyName SpaceBar → J` | none |
| `AnimSequence` | No semantic changes (header only) | Rate scale | `RateScale = 1.5 (previously not saved …)` | none |
| `MaterialInstanceConstant` | `LightingGuid`, `ParameterStateId` | A scalar parameter | `ScalarParameterValues[MetalPaintRoughness].ParameterValue 0.10000000149011612 → 0.7699999809265137` | `LightingGuid`, `ParameterStateId` |
| `Texture2D` | `LightingGuid` | Address X | `AddressX = TA_Clamp (previously not saved …)` | `LightingGuid`; `Source.LayerFormat changed (undecoded value)` |
| `Material` | `LightingGuid`, `StateId` | Two sided | `TwoSided = true (previously not saved …)` | `LightingGuid`, `StateId` |
| `StaticMesh` | `ExtendedBounds.SphereRadius`; native data of the mesh and of `BodySetup_1` | Light map resolution | `LightMapResolution 512 → 256` | native data of the mesh and of `BodySetup_1` |

**Candidate exclusions, not applied:** `LightingGuid` (MIC, Texture2D, Material),
`ParameterStateId` (MIC) and `StateId` (Material) change on every save; they look like derived
data. No exclusion is applied: one needs the owner's approval and is then listed here per class,
and each result counts the excluded properties in a warning.

**What this evidence does not show.** It does not meet the proposal's §2.7 criteria in full, and
no class is verified on it:

- The "resave" pairs are resaves after a reverted edit, not untouched resaves.
- Four of the seven edit pairs carry other events besides the edit (the GUIDs above; native data
  for `StaticMesh`; an undecoded `Source.LayerFormat` for `Texture2D`).
- A texture whose pixels alone change was not produced in the editor. Only a synthetic test
  covers it (a trailer change is `partial` with "Package data changed, not decoded").
- No anim notify was added (the `AnimSequence` edit is its rate scale), and the other 14 classes
  of the pilot have no editor pair.

`InputAction` and `InputMappingContext` come closest (one edit, one event; the reverted-edit
resave byte-identical). Whether that is enough to verify them is the owner's decision.

### Pilot coverage

The 200 files the pilot's r4 report marked `unsupported` all get a generic result (200 `partial`,
0 `unsupported`, 0 `error`, compared with themselves). 171 have a unique UE 5.8 template copy
with the same name, used as a stand-in for the earlier side. That copy is **not** the r3
revision and includes an engine migration resave, so these pairs show resave noise, not edits:
168 `partial` (141 with property or object changes, 21 with changes only in data LoreHub does
not decode, 6 with header changes only) and 3 `unsupported` (UE 5.0 template copies). The
largest file (a 19.9 MiB texture) takes 37 ms; the slowest file 126 ms; the most extra heap
11.9 MiB.

### Limitations and records (processor version 7)

The handler passes typed `limitations` for a partial result
([report-api.md](report-api.md#limitations-and-records)): generic comparison: a duplicated object
path → `duplicate_identity`, objects not decoded → `failed_objects`, undecoded values →
`undecoded_properties`, a large array compared whole → `compared_as_whole`, data LoreHub does
not decode changed → `opaque_data_changed`, bytes between exports → `unclaimed_bytes` (one per
side), changes past the cap → `changes_truncated`, a class not verified → `unverified_class`,
an asset class change → `class_changed`; Blueprint and Blackboard: objects that failed →
`failed_objects`, duplicate ids → `duplicate_identity`, a collection not fully decoded →
`undecoded_properties`. It also passes one record per event (`src/records.ts`): an export as its
outer chain (`object:<path>` per level, Level → actor → component), a Blueprint graph and node
(`graph:<GUID>`, `node:<GUID>`), a variable, component, key or interface by its id, and the
decoded values as JSON (exact unless cut or undecoded; a change's two long values are cut around their
first difference from processor version 15, #73, as in [unity-diff.md](unity-diff.md#limits)).

### Known limitations of the generic comparison

- `float` values are shown widened to double (`0.10000000149011612`), as in the Blueprint path.
- The header (summary, tables, thumbnails, asset registry data) is not compared.
- Class-specific native data (mesh geometry, skeletal mesh LODs, texture pixels, Niagara scripts)
  is one hash per object or region; a change says where, not what.
- A rename is removed + added, also for the objects under it.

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
  new node with a new GUID. An input that took its value from the old node and
  now takes it from the new one is a rewired link, unless the new node is an exact
  copy: the same class, title, saved properties and output, and the same on every
  input that takes a value, through copied nodes as well (for a reroute, that is
  what is behind it). When two nodes read the same but are not copies, the line
  says so: `Apply.Damage ← Damage.Value (was another Damage.Value)`. Pairing the
  nodes as a replacement would be a presentation feature on top of the events, not
  part of the diff.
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
