# Research: Unreal MCP plugins and raw `.uasset` parsers

Spike goal: a deterministic CLI (no editor, no LLM) that diffs two versions of a
Blueprint or Blackboard `.uasset` and prints one readable line per change.
Target engine: UE 5.8.4. Research date: 2026-11-29.

This doc covers (1) what in-editor MCP plugins expose and how they serialize
it, so our snapshot schema speaks the same language, and (2) which raw-file
parser to build on.

---

## 1. Unreal MCP plugins (reference only)

All of these run inside the Unreal editor and read live `UObject`s
(`UBlueprint::NewVariables`, `UEdGraph::Nodes`, `UEdGraphPin::LinkedTo`, …).
We cannot depend on them. We use them to decide *which fields matter* and
*what to call them*.

| Repo | License | Stars / last push | What it exposes that we care about | Code reuse |
|---|---|---|---|---|
| [mirno-ehf/ue5-mcp](https://github.com/mirno-ehf/ue5-mcp) | **MIT** (LICENSE file) | 81 / 2026-05 | Full Blueprint → JSON (`SerializeBlueprint/Graph/Node/Pin`), plus a `diff_blueprints` tool | OK with attribution |
| [ChiR24/Unreal_mcp](https://github.com/ChiR24/Unreal_mcp) | **MIT** (LICENSE file) | 1070 / 2026-11 | Variable introspection, SCS components, graph read (nodes + links), **Blackboard keys**, in-editor asset diff (`McpAssetDiffBlueprint`) | OK with attribution |
| [kevinpbuckley/VibeUE](https://github.com/kevinpbuckley/VibeUE) | **MIT** | 845 / 2026-11 | Blueprint service via Python API (graph layout, nodes, wires) | OK with attribution |
| [chongdashu/unreal-mcp](https://github.com/chongdashu/unreal-mcp) | **Unclear**: README badge says MIT, but the repo has no LICENSE file | 2124 / 2025-04 | Component/node creation; returns `node_id` = `NodeGuid` | Reference only until a LICENSE file exists |
| [flopperam/unreal-engine-mcp](https://github.com/flopperam/unreal-engine-mcp) | **None** | 1120 / 2026-06 | (fork lineage of chongdashu) | Reference only |
| [kvick-games/UnrealMCP](https://github.com/kvick-games/UnrealMCP) | **None** | 616 / 2025-06 | Editor control | Reference only |
| [runreal/unreal-mcp](https://github.com/runreal/unreal-mcp) | MIT | 121 / 2025-06 | Python remote-execution bridge; no Blueprint schema of its own | n/a |

Repos with no license grant no reuse rights. We have **not copied any code**
from any of them. The schema below is our own, and field *names* are not
copyrightable. If code is ever lifted from an MIT repo, keep its copyright
notice (LoreHub is AGPL-3.0, which can include MIT code).

### 1.1 Fields the MCPs consider useful

Merged across the repos above:

| Entity | Fields | Where it lives in Unreal | Identity used by MCPs |
|---|---|---|---|
| **Blueprint** | `name`, `path`, `parentClass`, `blueprintType`, `interfaces` | `UBlueprint` | asset path |
| **Variable** | `name`, `type` (pin category), `subtype` (class/struct object), `isArray`/`isSet`/`isMap`, `category`, `defaultValue`, `replicated`, `public`, `exposeToCinematics`, `metadata` (ChiR24) | `UBlueprint::NewVariables[]` (`FBPVariableDescription`) | **name** (all of them). `VarGuid` exists but none use it |
| **Graph** (event graph / function / macro) | `name`, `schema`, `graphType`/`kind` (`event_graph`, function, …), `nodeCount` | `UbergraphPages`, `FunctionGraphs`, `MacroGraphs` | **name** |
| **Node** | `id` = `NodeGuid`, `class` (e.g. `K2Node_CallFunction`), `title`, `comment`, `posX/posY`, plus a kind-specific field: `variableName` (VariableGet/Set), `functionName`, `macroName`, `castTarget`, `eventName` | `UEdGraph::Nodes[]` | **`NodeGuid`** (chongdashu, ChiR24, mirno-ehf serializer) |
| **Pin** | `name`, `direction` (Input/Output), `type`, `subtype`, `defaultValue`, `connections[]` | `UEdGraphNode::Pins[]` | name within its node |
| **Link** | `{nodeId, pinName}` on each connected pin (mirno-ehf); `from`/`to` strings (ChiR24) | `UEdGraphPin::LinkedTo` | (node, pin) pair |
| **Component** | `componentName`, `componentType`/class, `parentComponent`, `isRoot`, `inherited`, `transform` | `SimpleConstructionScript` → `USCS_Node` | **name** |
| **Blackboard key** | `keyName`, `keyType` (Bool, Int, Float, Vector, Rotator, Object, Class, Enum, Name, String), `baseClass` (Object/Class keys), `enumType`, `isInstanceSynced`, `keyIndex` | `UBlackboardData::Keys[]` (`FBlackboardEntry`) | **name** |

### 1.2 How they serialize a Blueprint to JSON

mirno-ehf is the most complete and closest to what we need. Its shape:

```jsonc
{
  "name": "BP_Enemy", "path": "/Game/AI/BP_Enemy", "parentClass": "Character",
  "blueprintType": "Normal",
  "variables": [
    { "name": "Health", "type": "real", "subtype": "", "isArray": false,
      "isSet": false, "isMap": false, "category": "Default", "defaultValue": "100.0" }
  ],
  "interfaces": [ ... ],
  "graphs": [
    { "name": "EventGraph", "schema": "EdGraphSchema_K2",
      "nodes": [
        { "id": "<NodeGuid>", "class": "K2Node_VariableGet", "title": "Get Health",
          "variableName": "Health", "nodeType": "VariableGet",
          "pins": [
            { "name": "Health", "direction": "Output", "type": "real",
              "connections": [ { "nodeId": "<NodeGuid>", "pinName": "A" } ] }
          ] }
      ] }
  ]
}
```

ChiR24 splits this into separate tools (variables, components, graph-read
returning `nodes[] {id, nodeId=Guid, type}` + `links[]`). Its Blackboard key
JSON is `{keyIndex, keyName, keyType, baseClass?, enumType?, isInstanceSynced}`.

### 1.3 How they diff (the lesson for us)

- **mirno-ehf `diff_blueprints`** matches graphs by name, nodes by *title*,
  connections by `"srcTitle|srcPin|tgtTitle|tgtPin"`, and variables by name.
  A rename therefore appears as *only-in-A* plus *only-in-B*, which is exactly
  the behavior this spike must avoid.
- **ChiR24 `McpAssetDiffBlueprint`** matches SCS components and graphs by name,
  then hands each graph pair to the engine's `FGraphDiffControl::DiffGraphs`.
  That function (Unreal's own Blueprint diff) matches nodes by `NodeGuid`.
- None of them use `VarGuid` for variables or any stable identity for
  Blackboard keys.

**Takeaway:** keep the MCP field names, but match on GUIDs wherever the asset
stores one. That is the one thing we add over them.

---

## 2. Raw `.uasset` parsers

Our samples (`BB_AI_Base-Before/After.uasset`) are uncooked editor packages:
legacy file version −9, `FileVersionUE4` 522, `FileVersionUE5` **1018**
(`IMPORT_TYPE_HIERARCHIES`), engine string `++UE5+Release-5.8`. Properties
are *versioned* tagged properties in the UE 5.4+ format
(`PROPERTY_TAG_COMPLETE_TYPE_NAME`, 1012), so no `.usmap` is needed.

| Parser | Lang | License | UE 5.8 / v1018 | Decodes nested struct values? | Notes |
|---|---|---|---|---|---|
| [1danielcoelho/uassets](https://github.com/1danielcoelho/uassets) ("UAsset Viewer") | TS (Bun) | MIT | **Yes**: summary handles 1014/1015/1016/1018, tag format 1012+ | **No.** Non-native structs are read as raw bytes, and an array of them becomes one opaque blob | Browser hex-viewer. Output is a byte-range *annotation tree*, not a value model. Pure code: no I/O, no network, no dynamic imports (audited). |
| [lorepit-oss/lorepit-uassets](https://github.com/lorepit-oss/lorepit-uassets) (fork of the above) | TS | MIT | Same as upstream (the fork adds **no** version support) | No | **Not used.** 5 commits on top of upstream `bebf758`: exports the table parsers, adds a windowed reader, keeps FName instance numbers. Maintained by lorepit, a product that overlaps with LoreHub (Lore web preview, wiki, CLI). Org created 2026-11-12. See §2.2. |
| [atenfyr/UAssetAPI](https://github.com/atenfyr/UAssetAPI) | C# (.NET) | MIT | **Yes**: `EngineVersion.VER_UE5_8`, `ObjectVersionUE5.IMPORT_TYPE_HIERARCHIES` | **Yes**: full recursive tagged properties, JSON round-trip | Mature (UAssetGUI backend, 522★, active Nov 2026). Has no Blueprint-graph-specific code, so K2Node native pin data stays opaque. Needs a .NET process next to a web app. |
| [FabianFG/CUE4Parse](https://github.com/FabianFG/CUE4Parse) | C# | Apache-2.0 | `GAME_UE5_8` present | Yes | Built for *cooked* game packages (pak/IoStore). Editor-only graph data is not its focus. |
| [AstroTechies/unrealmodding](https://github.com/AstroTechies/unrealmodding) (`unreal_asset`) | Rust | MIT | Not verified | Yes | Last push 2026-07. Not checked further. |

Note: `danielcoelho/uassets` (as written in the brief) returns 404. The real
upstream is `1danielcoelho/uassets`: the same author, Daniel Coelho, whose
GitHub account dates from 2014 and links to a personal site.

### 2.1 Why a renamed Blackboard key reads as "No changes"

Byte comparison of the two samples: after the renamed name-table entry
(`HasLineOfSight` → `JohnPORK`, both at byte offset 0x261, in the same
sorted slot), the files are
identical except for export-table `SerialOffset`s, which shift by 6 bytes.
**The Blackboard export payload is byte-for-byte identical.** `EntryName` is
an FName, which on disk is an index into the name table, and that index did
not change.

So a tool that compares the summary, the export list, or per-export
bytes/hashes cannot see this rename. The fix is to decode
`Keys[i].EntryName` and **resolve it through the name table** into the
snapshot. uassets as shipped cannot do this either: `Keys` is
`ArrayProperty<StructProperty<BlackboardEntry>>`, which it leaves as raw bytes.

### 2.2 Decision: upstream uassets (pinned), plus our own value decoder

Pick **uassets, vendored from upstream `1danielcoelho/uassets@bebf758`**
("Add LICENSE", 2026-08-30), and add a small LoreHub-owned layer that decodes
tagged-property *values* recursively (structs inside arrays, FGuid, FName,
object refs).

**Why not the lorepit fork:** lorepit overlaps with LoreHub, and the fork
saves us almost nothing. Of its three changes we need only one: keeping the
FName instance number. That is a few lines, and we write it ourselves. We
need a small patch to upstream anyway: our decoder needs the name table and
each export's offsets, which upstream's `parseUAsset` doesn't return. LoreHub
contains no lorepit code.

Why:
- **Same language as the web UI.** TypeScript runs in Node and in the browser,
  with no .NET sidecar process.
- **The version-sensitive part is done for 5.8.** We use upstream for the
  package summary and the name/import/export tables. We use its 1012+
  property-tag reader as the reference for our own value decoder, since
  upstream only annotates bytes. Our decoder (`packages/uasset-diff/src/uasset/props.ts` plus
  `pins.ts`) came to about 400 lines.
- **Small, auditable code.** MIT, no runtime dependencies, and we vendor only
  `src/parser/**`. Our local patch is listed in the vendored folder's README.

Our patch must keep the FName instance number on exports. Blackboard key
subobjects are named `BlackboardKeyType_Bool_0`, `_1`, … Upstream reads that
number and throws it away, which leaves the keys indistinguishable. That name
is our stable identity for keys (see §3).

**UAssetAPI is the fallback.** If our decoder hits a struct we can't handle
(see the risks below), use UAssetAPI as a dev-time oracle: dump the same file
to JSON with it and compare. Switch to it outright only if hand-decoding grows
large.

**Verified on the samples:** the vendored table parser reads all four 5.8.4
samples correctly.

### 2.3 What we decode ourselves, and what is still unverified

Built in `packages/uasset-diff/src/uasset/` and checked against the samples:

- **Tagged property values**, including structs inside arrays, sets and maps.
  Every property in all four samples decodes. Anything unknown is kept as
  `$unparsed` and surfaces as a CLI warning, never silently dropped.
- **K2Node pins and links**, which are native data after the properties
  (`UEdGraphPin::Serialize`). Every node in both Blueprints parses to its exact
  last byte. The only leftover is a 4-byte `UserDefinedPins` count on
  `K2Node_EditablePinBase` nodes.
- **5.8 format details** not found in the references:
  - A Base-history FText ends with an extra uint32, 0 in every sample.
  - Soft object paths in property data are int32 indices into the package's
    soft-path table.
  - The table's sub-path is a UTF-8 string with no NUL terminator.

Since then, Blueprint variables and component template property changes
are covered by the experiment samples (`BP_Exp-*`, made in a 5.8.4 test project
through the Unreal MCP). Supported formats, version assumptions and known
limitations are collected in [format-support.md](format-support.md).

Not covered by any sample yet:

- **Map-typed pins and variables.** The value-type layout comes from engine
  source.
- **FText histories other than None and Base**, e.g. string-table and
  formatted text. These are reported as `$unparsed`.
- **Native data after the properties** of objects other than graph nodes.
  It's 4–8 bytes per object in the samples and isn't decoded; only its hash
  is compared.

Noise we ignore deliberately: pin tooltips and friendly names (the editor
regenerates them), node positions and sizes, compiler messages on nodes,
which documents were last open, compiled output (generated class,
`Function`s including `ExecuteUbergraph`, `ComponentDelegateBinding`s), and
the thumbnail. `ComponentDelegateBinding_N` even got a new name number
between the two sample saves.

---

## 3. Snapshot schema and match keys

Implemented in `packages/uasset-diff/src/snapshot.ts`. Run `npm run diff -- snapshot <file>` to
see one. The field names follow §1.1, plus an explicit `id` used for
matching:

```jsonc
{
  "asset": { "path": "/Game/Dev/IA/Base/BB_AI_Base", "class": "BlackboardData", "engine": "5.8.4 (CL 58902052) [++UE5+Release-5.8]" },
  "blackboard": {
    "parent": null,
    "keys": [ { "id": "BlackboardKeyType_Bool_0", "index": 2, "keyName": "HasLineOfSight", "keyType": "Bool",
                "baseClass": null, "enumType": null, "isInstanceSynced": false, "category": "", "description": "" } ]
  },
  "blueprint": {
    "parentClass": "AIBaseController",
    "interfaces": [],
    "variables":  [ { "id": "<VarGuid>", "name": "Health", "type": "float", "category": "", "defaultValue": "100" } ],
    "components": [ { "id": "<SCS VariableGuid>", "name": "SightPerception", "class": "AIPerceptionComponent", "parent": null } ],
    "graphs": [ { "id": "<GraphGuid>", "name": "EventGraph", "kind": "event_graph",
      "nodes": [ { "id": "<NodeGuid>", "class": "K2Node_CallFunction", "title": "MakeLiteralName", "pos": [1456, 912],
                   "comment": "", "enabled": true,
                   "pins": [ { "name": "Value", "direction": "in", "type": "name", "defaultValue": "TargetActor", "links": [] },
                             { "name": "ReturnValue", "direction": "out", "type": "name", "defaultValue": "None",
                               "links": [ "<NodeGuid>/KeyName" ] } ] } ] } ],
    "defaults": { "BehaviorTreeAsset": "/Game/Dev/IA/Base/BT_AI_Main.BT_AI_Main" }
  },
  "errors": [],
  "warnings": [],
  "identical": false
}
```

Every entity also has `props`: the saved properties its named fields don't
cover (§3.1). They're left out of the example above, as are the full
references kept beside each short name (`parentClassPath`, `interfacePaths`,
`classPath`, `pinType`, `baseClassPath`, …), each pin's `id` (PinId) and its
`linkedPins` (linked node id + PinId, as saved). The diff compares the full
references, so two classes with the same name in different packages differ.

| Entity | Match key | When missing |
|---|---|---|
| Variable | `VarGuid` | name |
| Component | SCS node `VariableGuid` | name |
| Graph / function | `GraphGuid` | name |
| Node | `NodeGuid` | (always present) |
| Pin | direction + pin name, within its node. Not `PinId`: one pin got a new `PinId` between the two sample saves. | n/a |
| Link | (node GUID, pin name) at both ends | n/a |
| Blackboard key | key-type subobject name (e.g. `BlackboardKeyType_Bool_0`). A rename keeps it; a key deleted and re-added gets a new one (`_Object_1` → `_Object_2` in the `BB_Exp-ReplaceLast` experiment). | n/a. An earlier "same index and same `keyType`" fallback turned exactly that delete + add into a false rename, and no real rename ever needed it. |
| Widget, animation (Widget Blueprints) | name; a renamed one by the id of its Blueprint variable (`WidgetVariableNameToGuidMap`), where the asset saves it | The lists are compared as saved, by position, when a tree and its list of widgets don't agree. |
| Binding and track of a widget animation | the animated widget's name (from the binding's id, `AnimationBindings`), otherwise that id; the track's property path | The list is compared by position. |
| Class default | property path on the CDO. Unreal saves a default only when it differs from the value it is compared with, so a property can vanish when it's set back to that value. For a parent class property that value is the parent class's; for one of the Blueprint's own variables (the parent does not have the property) it is the type's zero value (false, 0, empty, None; structs are always saved). A variable's default is saved under the variable's name and matched across versions by the variable's GUID, so it follows a rename, and the default of a variable added or removed in the change is reported as added or removed (`variable` on the event), never as a parent class value. For a bool the unsaved value is known (the opposite of the saved one). | n/a |

The diff matches by `id` only. A matched pair whose name differs is a
**rename**. Only unmatched items are reported as added or removed. Links on
an added or removed node are counted on that node's line instead of listed
one by one, except where an input of another node gained, lost or changed its
source.

Identity is validated first (`identityIssues`, `packages/uasset-diff/src/snapshot.ts`). In every
collection above, an id that occurs twice on one side (two Blackboard keys
pointing at one key-type subobject, two nodes with one GUID, two pins with one
name and direction) cannot be matched: those entities are left out of the
diff, named in `warnings`, and the status is `partial`. A collection that
could not be fully decoded is listed in the snapshot's `incomplete`, and
nothing in it is reported as added or removed (see
[format-support.md](format-support.md#what-the-result-guarantees)).

A variable rename is applied to the "before" graphs before they are compared:
Get/Set nodes with a self-context `VariableReference` whose `MemberGuid` is
the renamed variable get the new name in their title, their value pin and the
links to that pin. Nothing else is rewritten, so a default change, a type
change or a rewired link in the same save is still reported. A reference to
another class's variable is left alone even when the GUID matches, since a
duplicated Blueprint keeps its VarGuids. Without this, one rename also showed
as a title change, a pin removed + added and two rewired links on every
Get/Set node. An unset variable default (`""`) equals the type's zero value,
because the editor writes `0.000000` for it during a rename.

### 3.1 The catch-all: changes no rule covers

The named fields above are what we know how to describe well. To make sure
nothing else changes unreported, every entity's remaining saved properties go
into its `props`, and the diff compares those too:

- **Subobjects are inlined** where they're referenced, with `$class`. For
  example, a perception component's `SensesConfig[0]` holds the sight config's
  own properties, and the CDO's `PathFollowingComponent` holds that default
  subobject's. Other references to the owner's own subobjects are made
  relative, so renaming a component doesn't change them.
- **Graphs owned by nodes are graphs, not inlined subobjects.** An anim state
  machine, its states and its transition rules are graphs whose outer is a
  node. They are listed in `graphs` after the graph that holds their node, with
  `kind` (`state_machine`, `state`, `transition`, `conduit`, else `subgraph`),
  `parent` (`{ graph, node }` ids) and `label` (e.g. `AnimGraph > Locomotion >
  Idle`). The owning node refers to its graph as `graph:<GraphGuid>`.
- **Optional pin lists are keyed by property name.** `ShowPinForProperties`
  becomes `{ "[Alpha]": { bShowPin, bIsOverrideEnabled, bIsSetValuePinVisible,
  bIsOverridePinVisible } }`: the settings the editor keeps by name when it
  rebuilds the list; the rest of each entry is regenerated from the struct.
- **Widgets and animations are also given by name**, in `widgets`, and their
  compiled copy in `compiledWidgets`: each with its class, the panel it is in, the
  order of its children and its properties (`Slot` is its place in the panel). The
  lists as saved stay in `props` and `otherObjects`, for a file whose names don't
  tell the widgets apart.
- **Missing means inherited.** As with class defaults, a property that's saved
  on one side only equals the inherited value on the other side: the class
  default for components and nodes, the parent class for the CDO. Bools are
  resolved; other types say "(was the default)" or "reset to the default".
- **Array elements** that exist on one side only are reported once each, as
  added or removed.
- **Undecoded data is compared, not skipped.** `$unparsed` values keep a hash
  of their bytes, and `$native` is a hash of an object's native data after the
  properties. A change to either is reported as "undecoded … changed".
- **When a node's title changes**, the properties the title is built from
  (`FunctionReference`, `VariableReference`, …) aren't listed again.
- Objects no entity claims, other than compiler output, go into
  `otherObjects` by path. In the samples there are none.

## 4. Diff output

The diff produces typed **change events** (`packages/uasset-diff/src/events.ts`, `diffEvents` in
`packages/uasset-diff/src/diff.ts`). An event is data only: what changed, by identity, with both
sides' values. Text is a separate layer (`packages/uasset-diff/src/format.ts`). `diffFiles` (and
`--json`) returns a `DiffResult` (`packages/uasset-diff/src/files.ts`) whose `changes` are the events
with their `text` rendering attached:

```jsonc
{
  "status": "ok",              // ok | partial | unsupported | error
  "before": { "path": "/Game/Dev/IA/Base/BB_AI_Base", "class": "BlackboardData", "engine": "5.8.4 …" },
  "after":  { … },
  "changes": [
    { "op": "renamed", "kind": "key", "id": "BlackboardKeyType_Bool_0", "name": "JohnPORK", "type": "Bool",
      "before": "HasLineOfSight", "after": "JohnPORK", "text": "Key renamed: HasLineOfSight → JohnPORK (Bool)" }
  ],
  "warnings": []
}
```

- `op` is one of added, removed, renamed, changed or rewired. `kind` is the
  entity type: key, variable, component, graph, node, pin, link, default,
  property and so on. Together they select one of the event types in
  `packages/uasset-diff/src/events.ts` (entity added/removed, rename, field change, property,
  pin, link).
- `id` is the match key from §3, and `name` is the name after the change.
- `graph`, `owner`, `field`, `before`/`after`, `inherited` and (class
  defaults) `variable` appear where they apply. Links have `from`/`to` endpoints; a rewire's `end` says which
  end moved and `before` is where it was. Where the link comes from a reroute node,
  `source` (and `sourceBefore`) is the output behind it.
- Reference fields (class, parent, base class, enum, type) carry full object
  paths in `before`/`after`; the text shows short names unless that would
  make the two sides look the same.
- `text` is the one-line form the CLI prints by default. It is a rendering,
  not part of the contract.
- `identical` says whether the two files are byte-identical.

| Status | Meaning | Exit code |
|---|---|---|
| `ok` | `changes` is the diff; empty means no changes. | 0 |
| `partial` | Something was left out (listed in `warnings`): objects that couldn't be decoded, entities whose id isn't unique, or collections not fully decoded, where nothing is reported as added or removed. Empty `changes` means none found, and the text says so. | 0 |
| `unsupported` | The asset class has no snapshot support. `identical` says whether the files' bytes differ at all. Never reported as "No changes". | 3 |
| `error` | A file can't be read, isn't a `.uasset`, is cooked or outside the supported format range (see [format-support.md](format-support.md)), or its asset object can't be decoded. | 1 |
