# Design: Blueprint graph visualization (roadmap item 3, research and feasibility)

Status: **proposal**. Nothing here is an approved decision. It covers research and
feasibility only. It adds no production dependency, parser change, storage change,
processor-version bump or deployment.
Date: 2026-12-09. Base: main `758b3cf` (PR #41 merged). Plan read at planning `f212ea6`.

Goal: make Blueprint changes visually reviewable in LoreHub without Unreal Engine. The question
the assignment asks is *how much of this can we get from existing implementations, and what is
the smallest amount of new code LoreHub needs.*

**Short answer.**
- Rendering, typed pins, wires and node titles come from
  [ueblueprint](https://github.com/barsdeveloper/ueblueprint) (MIT, unminified, DOM/CSS). It is
  fed by a ~110-line adapter that turns our existing snapshot into Unreal clipboard text (T3D).
- Change identity, highlighting and "what changed" come from the semantic events LoreHub
  already produces. A ~65-line overlay maps them onto the rendered nodes and wires.
- The genuinely new LoreHub work is:
  1. keep five fields the parser already reads and throws away;
  2. store a bounded per-graph view next to the report and serve it lazily;
  3. a small viewer that adds a read-only mode, the change list, navigation and size limits.
- ueblueprint's layout cost grows super-linearly. It needs a per-view node cap (or a later
  measurement patch) for large graphs.

Evidence labels used below: **tested** means measured or observed in this PR's prototypes.
**source** means read in the project's code at the pinned commit. **claim** means stated by the
project and not verified here.

---

## 1. What LoreHub already has

Read: [mcp-research.md](../mcp-research.md), [format-support.md](../format-support.md),
`packages/uasset-diff` (`snapshot.ts`, `diff.ts`, `events.ts`, `uasset/pins.ts`),
`packages/report-store` and `apps/api/src/report-projection.ts`.

### 1.1 Already extracted per graph (snapshot, `snapshot.ts`)

| Need for a review view | Snapshot field | Status |
|---|---|---|
| Graph identity, name, kind | `Graph.id` (GraphGuid), `name`, `kind` | have |
| Nested graphs (functions, macros, anim/state graphs) | `Graph.parent {graph,node}`, `label` (e.g. `AnimGraph > Locomotion > Idle`) | have |
| Node identity | `GraphNode.id` (NodeGuid); `path` (object path, last segment = object name) | have |
| Node class | `class`, `classPath` | have |
| Title | `title` (deterministic), `derivedTitle` | have |
| Saved position | `pos [x,y]` | have |
| Node comment, enabled state | `comment`, `enabled` | have |
| Node settings (function/variable/event references, comment colour, ...) | `props` (catch-all) | have |
| Typed pins | `pins[]`: `id` (PinId), `name`, `direction`, `pinType {category, subCategory, subCategoryObject, container, isReference, isConst, value?}`, `defaultValue` | have |
| Connections | `pins[].links` (`nodeGuid/pinName`, sorted), `pins[].linkedPins [{node, pinId}]` | have |
| Change events | `added / removed / renamed / changed / rewired` over node, pin, link, property and default; endpoints carry node GUID, node name and pin name | have |

Identity rules stay as they are:
- Nodes and graphs match by GUID.
- Pins match by direction and name, **never by PinId**. PinId changed between saves in our
  samples.
- Links compare as `nodeGuid/pinName`.

Positions and sizes are deliberately not compared. The `BP_Exp-MoveNode` sample yields 0 events.

### 1.2 Missing for a faithful view (parser reads it, then discards it)

| Field | Where it is dropped | Visible effect without it (tested) |
|---|---|---|
| Pin bit field: bHidden, bNotConnectable, bAdvancedView, bOrphanedPin | `pins.ts:70` reads `u32` and discards it | Hidden `Self` / `World Context Object` pins are drawn on Print String (see Multi screenshot) |
| `PinFriendlyName` | `pins.ts:55` `readText` and discards it | Raw pin names: `self` instead of `Target`, and similar |
| `NodeWidth`, `NodeHeight` (comment boxes, resizable nodes) | `NODE_COVERED`, `snapshot.ts:268` | Comment boxes drawn at a default size, so they don't frame their nodes |
| `AdvancedPinDisplay` | `NODE_COVERED`, `snapshot.ts:270` | Advanced pins can't be collapsed as in the editor |
| `bCommentBubbleVisible` | `NODE_COVERED` | Node comment bubbles can't follow the editor's visibility |

Pin bit-layout cross-check (**source**): K2-Workbench's MIT-0 `rust-uasset` reads the same
trailer in the same order (`graph.rs:316-339`). It decodes `hidden = bit 0`,
`not_connectable = bit 1`, `advanced = bit 4` and `orphaned = bit 5`. We would add these as
snapshot fields, not as compared properties: they are display data, like position.

Nothing else is missing for the six required behaviours (saved positions, typed pins,
connections, titles and comments, change highlights, navigation). **No parser replacement is
justified.** The only parser work is to keep about 5 fields it already decodes.

### 1.3 What the stored report holds today

- `report-store` keys a report by `<server>/<repositoryId>/<revision>/<processorVersion>.json`.
- `PROCESSOR_VERSION = "2"`, with a 16 MiB cap (`MAX_STORED_BYTES`).
- The report stores **events only, never snapshots**.
- The API projection (`report-projection.ts`) sends identity and display text under a byte
  budget. It never sends raw values or snapshot details.

So a graph view needs new stored data. It cannot be rebuilt from the current reports, and the
API must not parse assets (architecture: "no parsing on interactive API").

---

## 2. Renderers

### 2.1 Sources and licences (inspected at these commits)

| Project | Commit (date) | Licence (project: LICENSE file; deps: npm metadata) | Size / stack | Activity |
|---|---|---|---|---|
| [barsdeveloper/ueblueprint](https://github.com/barsdeveloper/ueblueprint) | `841b3ae5c0d2b035f35db3c19e5ea44073aa361c` (2026-10-28) | MIT | 13.6k lines JS; dist 530 KB (257 KB min) + 28 KB CSS; deps `lit ^3` (BSD-3-Clause, npm 3.3.3), `parsernostrum ^1` (ISC, npm 1.2.6, same author); npm `ueblueprint@3.0.0`, MIT | 129★, 0 open issues. README: *"I have no plans to further work on this project ... I will look into [issues] compatible with my limited free time"* |
| [blueprintue/blueprintue-self-hosted-edition](https://github.com/blueprintue/blueprintue-self-hosted-edition) (`www/bue-render`) | `434534117ce6a3f08811e4b95dbc76f9667de50b` (2026-12-10) | MIT | `render.js` 212 KB + `diff.js` 15 KB + CSS, **minified only**; no readable source found (all GitHub hits are copies) | 187★, active site |
| [Joined-Forces/klee](https://github.com/Joined-Forces/klee) | `3c694f280ea1702624f81e7b0d20b9292d635cc5` (2025-10-12) | MIT | 5.8k lines TS, canvas, no runtime deps | 68★, low activity |
| [Geijoh/klee-redux](https://github.com/Geijoh/klee-redux) | `aff363e6efed69ef293c75378e7508a0d831992a` (2026-08-09) | MIT | 8.9k lines TS, canvas; fork line via mariojgt/eu-blueprint-visualizer | 0★, single maintainer |
| [xyflow/xyflow](https://github.com/xyflow/xyflow) (React Flow) | `b3d570725e1e36cfe380417a417159a444c2ac3c` | MIT | `@xyflow/react` 12.12.1, generic node editor | 39k★, very active |
| [XenolithEngine/xenolith-graph](https://github.com/XenolithEngine/xenolith-graph) | `6d7b1c3a4d60dd97367761a177e0b29913051448` | MIT | Generic WebGL graph editor (beta); successor of strelok2012/BluePrintRenderer (archived, no licence) | 9★ |

Derivatives found (all embed bue-render's `render.js` unmodified with MIT attribution, so no new
renderer):
- [goderyu/obsidian-blueprint-renderer](https://github.com/goderyu/obsidian-blueprint-renderer) (MIT, 29★);
- [HaJH/unreal-graph-skills](https://github.com/HaJH/unreal-graph-skills) (MIT);
- npm `blueprintue-react-components` and `blueprint-render` (wrappers).

[blueprintue/uasset-reader-js](https://github.com/blueprintue/uasset-reader-js) (`bd0fd29bfe91c8d5ca7a7136c6744e222a9beb49`, MIT, 2.0k lines)
reads the package summary only, not graphs.

**AGPL-3.0 compatibility.** LoreHub is AGPL-3.0. MIT, BSD-3-Clause, ISC and Apache-2.0
components can be combined into it, provided their notices are kept.

Two asset/provenance points:
- **ueblueprint ships Roboto and Roboto Condensed `.woff2` files without a licence file.**
  Roboto is published under Apache-2.0 (older releases) or OFL-1.1 (current). Both are
  compatible, but we must verify which upstream release these files came from and ship its
  notice, or substitute our own font. Its icons are hand-written SVG inside the MIT source.
- **bue-render is MIT but distributed minified only.** For an AGPL network service, LoreHub must
  offer the Corresponding Source, the "preferred form for making modifications", of the work it
  serves. We cannot offer that for a minified-only file, and we could not reasonably patch it.
  This is the main reason it is not the primary choice. It is a compliance judgement for the
  owner, not a legal opinion.

### 2.2 Comparison matrix

| Criterion | ueblueprint | bue-render | Klee / Klee Redux | React Flow | XenolithGraph |
|---|---|---|---|---|---|
| AGPL-compatible incl. deps/assets | Yes (MIT, BSD-3, ISC); font notice to add (**source**) | Licence yes; minified-only is a source-availability concern (**source**) | Yes, MIT, no deps (**source**) | Yes, MIT (**source**) | Yes, MIT (**source**) |
| Input format | T3D clipboard text via `<template>` paste path (**tested**) | T3D (**tested**) | T3D, `display(text)` (**source**) | Any structured data (**tested**) | Own JSON model (**source**) |
| Consumes LoreHub snapshot | Via 112-line T3D adapter (**tested**) | Via same adapter (**tested**) | Via same adapter (not run) | Directly, ~70-line node component (**tested**) | Would need adapter + all Unreal visuals |
| Visual fidelity | High: node shapes, pin colours/icons, titles (nodeTitle logic ~520 lines), defaults widgets (**tested**) | High; one quirk: "Select Asset" widget on self pin (**tested**) | Medium–high (claim; screenshots) | Low: generic boxes; node widths differ from Unreal, so saved positions overlap (**tested**) | Low (generic) |
| Customization | Lit light DOM, so any node/wire styled by CSS; `nodeDisplayName` overridable (**tested**) | CSS on minified DOM; no code changes possible | Canvas: drawing code changes needed | Full | Full |
| Semantic diff highlighting | CSS outlines/classes on nodes and wires, driven by our overlay (**tested**) | Own diff only (GUID nodes, **text-matched links**); our overlay would need DOM hooks (**tested**) | Needs draw-code changes | Full (**tested**) | Needs work |
| Programmatic navigation | `scrollDelta`, `setZoom`, `getNodes`, `getLinks` (**tested**) | Lock/unlock sync of two views; no node API found | Redux: `resetNodePositions`, `klee:nodeactivate` with graph references (**source**) | `setCenter`, `fitView` (**tested**) | API (**source**) |
| Read-only | **No mode**: inputs are always created; CSS `pointer-events:none` used in the POC (**tested**). Needs a small patch. | `MODE_READ` (**source**, **tested**) | Viewer only | Flags (`nodesDraggable=false` etc.) (**tested**) | Editor; flags |
| Nested graphs | None (one graph per element); LoreHub selects graph (**source**) | None | Redux emits graph-reference activation (**source**) | N/A | N/A |
| Large graphs (2 views unless noted) | 100 nodes 0.57 s; 500 5.0 s; 1000 18.1 s; 2000 71.9 s. **Super-linear** (**tested**) | 100 0.13 s; 500 0.49 s; 1000 0.99 s; 2000 2.3 s. Linear (**tested**) | Not measured | 1 view: 100 0.10 s; 500 0.43 s; 1000 0.65 s; 2000 1.38 s (**tested**) | Not measured |
| Material / other graphs | Material, Niagara, PCG, MetaSound code paths (**source**); **no anim state-machine templates** (**tested**) | Blueprint, material, anim (claim) | Redux: material graphs (claim) | Anything we draw | Generic |
| Maintenance | Author has stopped feature work; 0 open issues; unminified, so forkable | Active site, closed renderer source | Low / single maintainer | Very active | Beta, small |

### 2.3 Feasibility prototypes

All prototypes use LoreHub snapshot data from `lorehub-diff snapshot` and the existing
`lorehub-diff --json` events. Fixtures:
- **original `BP_Exp-*` experiment assets** from our LoreHubTest project (gitignored `samples/`;
  only screenshots of them are committed);
- the UE 5.6 `BP_FirstPersonCharacter` template;
- an MCP-edited copy of a template AnimBP. It was used for testing only; its screenshots are not
  committed because both derive from Epic template content;
- **original synthetic graphs** (`scripts/graph-poc/synth.mjs`) for sizes the samples don't
  reach.

The largest real sample graph has 42 nodes; most have ≤12.

**Committed prototype code** (`scripts/graph-poc/`, isolated, not imported by any package):

| File | Lines | Role |
|---|---|---|
| `t3d.ts` | 112 | Snapshot graph → T3D: object names, class paths, whitelisted props (function/variable/event/delegate references, struct/target types, purity, macro reference, comment colour/font size, input action), pins with `PinType.*`, `LinkedTo` (same-side PinIds only), defaults, position, comment, enabled state |
| `overlay.ts` | 64 | Events + both snapshot graphs → per-side node/wire marks (`added`, `removed`, `modified`, `rewired`) and a change list; `moved` (layout only) computed from positions, never from events |
| `page.ts` | 154 | Before/after review page: mounts two ueblueprint views, tags nodes by GUID and wires by `nodeGuid/pinName`, outlines changes, read-only via CSS, navigates to a change, records timings |
| `synth.mjs` | 45 | Original synthetic N-node graphs with a 1 % add/remove diff |

The renderer is not committed. `page.ts` loads it from a `--renderer` URL, a local checkout of
ueblueprint at the pinned commit.

Measurement method:
- headless Chrome driven over the DevTools protocol on the owner's Windows 11 development PC;
- portable Node 22.23 for the scripts, because the installed Node 22.12 is below the repo's
  22.13 floor;
- one run per point, not averaged. Treat the numbers as orders of magnitude.

`renderMs` is the time from mounting to every node and wire reporting `updateComplete`.

#### Required behaviours (ueblueprint), tested

| Behaviour | Result |
|---|---|
| Nodes at saved positions | Yes. Relative layout preserved. Paste offsets the whole selection to the view centre and snaps to grid (**source**); relative offsets unchanged (**tested**) |
| Typed pins | Yes: colours/icons by `PinType.PinCategory`, sub-category object, containers; default widgets for bool, string, float, colour, enum |
| Connections | Yes: exec and data wires from `LinkedTo` |
| Titles | Yes for K2 calls, variables, events, macros, math operators (`MAX`/`MIN` compact titles). Overridable via `nodeDisplayName` (tested). **Not** for anim states/transitions and Enhanced Input events |
| Comments | Node comments yes. Comment boxes need `NodeWidth/Height` (missing, §1.2) |
| Added / removed | Red outline on the removed node (before side), green on the added node (after side) |
| Modified | Amber outline on both sides (e.g. pin default change) |
| Rewired | Purple outline on both endpoints; wire marked; old endpoint on the before side. Tested on the AnimBP transition sample (rewired + added link) |
| Moved (layout only) | Dashed outline, listed separately as "Moved (layout only)", never counted as a change |
| Navigation | Each side opens centred on its first change; a list entry centres its node (iterative `scrollDelta` + `updateComplete`, because the grid's seamless expand shifts the view) |

ChangeCall: `FMax` removed, `FMin` added. Adapter 2.6 ms, render 117 ms, both views:

![ueblueprint: removed FMax (red, before) and added FMin (green, after)](../images/graph-poc-ueblueprint-changecall.png)

Multi: Print String `InString` "ready" → "go" (modified, amber) and a layout-only move of
Get Health (listed, dashed, off-screen here). Note the hidden `Self` and
`World Context Object` pins drawn because the pin flags are missing:

![ueblueprint: modified Print String, with the change list above](../images/graph-poc-ueblueprint-multi.png)

Other real-graph timings (two views, **tested**):

| Graph | Render time |
|---|---|
| ChangeCall / Multi / MoveNode (7 nodes) | 117–127 ms |
| AnimBP AnimGraph (8 nodes) | 95 ms |
| FirstPersonCharacter EventGraph (19 nodes) | 166 ms |

Adapter: 1–3 ms on real graphs, 7–81 ms on 100–2000-node synthetic graphs.

#### Same fixture in the alternatives

bue-render's built-in diff viewer (`blueprintUE.diff.Main`) took our T3D unchanged, in 60 ms.
Its own summary is less precise than our events. It reports the `FMax→FMin` wire change as 4
link add/remove lines. In Multi it reports a pin default change as `removed-pin` plus a moved
node, because it matches links and pins by text, not by our identity rules.

![bue-render diff: correct rendering, text-matched summary](../images/graph-poc-bue-changecall.png)

React Flow, with a ~70-line custom node reading the snapshot directly:
- It is fast and fully controllable.
- Node widths differ from Unreal's, so nodes at saved positions overlap (`FMin` covers `SET`).
- Pins show raw names, `self` object paths and unformatted defaults.
- Matching the ueblueprint picture means porting its title, colour, icon and widget logic, which
  is most of ueblueprint.

![React Flow: same graph, generic rendering](../images/graph-poc-reactflow-changecall.png)

#### Large graphs (ueblueprint), tested

| Nodes per view | Two views | One view | Notes |
|---|---|---|---|
| 100 | 0.57 s | 0.34 s | Scroll frame ≈21 ms |
| 500 | 5.0 s | 2.6 s | |
| 1000 | 18.1 s | 8.7 s | |
| 2000 | 71.9 s | — | Scroll frame up to ≈206 ms, heap ≈100 MB, ≈154k DOM elements |

Profile at 500 nodes (self time):

| Function | Self time |
|---|---|
| `computeSizes` | 1637 ms |
| `IInputPinTemplate.firstUpdated` | 1346 ms |
| `updated` | 591 ms |
| `#updateWrapClass` | 559 ms |

The cost is forced synchronous layout: `getBoundingClientRect` per node, pin and wire, interleaved
with DOM writes.

Two cheap fixes were tried:
- CSS `contain: layout style` gained ~5 %.
- Batching `computeSizes` into one animation frame gained little, because pin and wire
  measurement remain.

A real fix is a patch across node, pin and wire measurement, so fork-level work. Within the
measured points, about **300 nodes per view** stays near ~1–1.5 s for one view. That figure is
interpolated between the 100 and 500 points, not measured.

#### Structured data or clipboard text?

**Store structured data; generate T3D in the browser.** Reasons:
- T3D is a renderer input format, used by all three Unreal renderers. It is not a format
  LoreHub reasons about.
- Structured data stays validatable and boundable with the existing report-store rules.
- It keeps the React Flow fallback open, and the overlay needs it anyway (GUIDs, pin names,
  positions).
- Generating T3D costs 1–3 ms per real graph.
- Size is similar either way: about 1.6–2 KB per node per side as T3D (synthetic 1000-node page
  data 3.3 MB for both sides; a 7-node real page 28 KB).

---

## 3. Unreal MCPs and extractors

These are used as references and **development-only oracles**. None is a runtime dependency.

| Project | Commit | Licence | Kind | Relevant findings (**source**) |
|---|---|---|---|---|
| [Geodesic-Games/GeoBlueprintJson](https://github.com/Geodesic-Games/GeoBlueprintJson) | `485edd457eff776cdb75c7ebb60ab1f568fa8611` | **none** (reference only) | Editor plugin, 1.4k lines | Titles via `GetNodeTitle`; editor-only |
| [AmmarW/UE5_GraphCapture](https://github.com/AmmarW/UE5_GraphCapture) | `c3bb4c1fb263b49157dca0d62366a5211a1b17d3` | MIT | Editor plugin | Graph screenshots up to 16200² px (visual oracle); JSON with positions, pins, `LinkedTo`; comment regions by spatial containment |
| [Incurian/BP_Toolkit](https://github.com/Incurian/BP_Toolkit) | `0f5b2f61068bed24d3e32b7b4afff3cea9dad76c` | MIT | Python over UAssetGUI/UAssetAPI | No K2 pin decoding |
| [Incurian/AgentBridge](https://github.com/Incurian/AgentBridge) | `ad3946f99fa762f2637b5b643ebf728768a44dae` | MIT | UE 5.6 editor MCP, 74.6k lines | Uses `bHidden`, `GetNodeTitle`, `GetAllGraphs` |
| [MarcedForLife/UnrealBPInspect](https://github.com/MarcedForLife/UnrealBPInspect) | `f239a655f9194e47e2ee5e19c1c373731d0cefea` | Apache-2.0 | Offline Rust, 80k lines | Bytecode → pseudocode, `--diff`; pin reader uses heuristic signature scanning and discards the bit field; CommentBox containment via `NodeWidth/Height` |
| [Gahzi/BlueprintBridge](https://github.com/Gahzi/BlueprintBridge) | `b1871db8a911e3ba2aeae2ef129edd56f315b6fc` | MIT | Editor named-pipe JSON bridge, 20k lines | Node/pin/position inspection |
| [atenfyr/UAssetAPI](https://github.com/atenfyr/UAssetAPI) | `05910ba8f6d278201120e10d87adbb06dfb3a097` | MIT | C# offline | Does not decode K2 pins (also mcp-research.md) |
| [Zulranty/K2-Workbench](https://github.com/Zulranty/K2-Workbench) | `c8838c3219a8e23d85915ee598bc342f6317cf40` (2026-12-08) | MIT (plugin), **MIT-0** (`rust-uasset`) | Editor MCP + offline Rust reader (17.5k lines) | Offline reader decodes pin flags (`graph.rs:336-339`) and friendly name; editor side exports real clipboard T3D via `FEdGraphUtilities::ExportNodesToText` (`MCPBlueprintTools.cpp:198`) |
| [Zulranty/Blueprint-Diff-Edit](https://github.com/Zulranty/Blueprint-Diff-Edit) | `7366b73cd92a2d205a64f093959dbf6a690f684c` | MIT | Editor diff plugin (UE 5.6.1) | Side-by-side revision vs editable asset for Blueprint, Widget, Material; `ExportNodesToText` (`SBlueprintDiffEdit.cpp:2018`) |
| [ZhengzhongSun/BPDiffer](https://github.com/ZhengzhongSun/BPDiffer) | `e0ac5bb82fff8228c1009a06df09cdb3de655f2c` | MIT | Editor plugin | Opens Epic's diff tool against an external file |
| [MediaCBL/UnrealAssetTextDiff](https://github.com/MediaCBL/UnrealAssetTextDiff) | `a4cb9f430715ef07fe27ad005b751a5408f4bf04` | **none** (reference only) | C# + editor commandlet | Exports to text, diffs in TortoiseMerge; needs the editor |

Also found and reference-only because they have no licence: CeeLav/ue-blueprint-parser
(Python), jeremy-mccarty/blueprint-viewer and Th3ScriptViewer.

Takeaways:
- Every editor tool gets titles from `GetNodeTitle` and comment regions from spatial
  containment. Neither is available offline. Our deterministic `title` and a containment test
  over `pos` plus `NodeWidth/Height` are the offline equivalents.
- No offline extractor gives us something our parser lacks beyond the pin flags and friendly
  name. K2-Workbench's reader independently confirms the bit layout.
- **Oracle plan, not run in this PR.** K2-Workbench or Blueprint-Diff-Edit can export a real
  clipboard T3D for a fixture graph, and UE5_GraphCapture can export a screenshot. Comparing
  them with our adapter's T3D and the rendered page would check pin flags, friendly names and
  comment sizes. The Unreal MCP on the LoreHubTest project was not started for this PR.

---

## 4. Competing products (behavioural references only)

**BlueprintReview** ([site](https://blueprintreview.efenggamedev.com/)). The app is proprietary
(EULA), a Rust desktop app with a `bp-layout` crate. The GitHub Action wrapper
[blueprintreview/action](https://github.com/blueprintreview/action) is MIT but downloads the
proprietary tool. Read: [docs](https://github.com/blueprintreview/blueprintreview) at `249ce763fbc1b07212224979f7a5230cf62bc24b`, action
`889da457a9837fa984db268f07073e4cafcdbbb6`.

Patterns (**claim**, from its docs):
- old version on the left, new on the right;
- a *Changes* list "in the editor's wording", where clicking a row takes you to it;
- added nodes green, removed red, changed cyan;
- *Report*: change list plus one image per changed graph, savable as a single HTML file;
- PR comment with a summary line, collapsed per-graph tables and side-by-side images;
- time-lapse history; merge view; git/Perforce difftool; editor sync (Pro);
- **cosmetic changes are separated**: moving or resizing a node, comment colour or bubble, a
  pin's Advanced flag and node object names; also re-routing through reroute nodes when the
  logical connection is unchanged. "Only cosmetic changes (3 nodes moved or resized)".

**TheCodeDiff.** Commercial git/Perforce client that, per its developer's
[forum post](https://forums.unrealengine.com/t/thecodediff-a-git-and-perforce-client-that-diffs-blueprints-and-materials-without-the-editor/2849107),
reads `.uasset` directly and draws Blueprint and Material graph diffs without the editor (Pro
tier). These are claims only: there is no source or documentation to inspect.

**Epic's built-in diff** ([docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/ue-diff-tool-in-unreal-engine)):
unchanged nodes grey, changed nodes outlined with a colour per change type.

Adopted patterns: side-by-side, a clickable change list in plain words, colour per change type
and **layout-only changes kept apart from logic**. LoreHub already does the last of these at the
event level.

Not adopted now:
- reroute-node normalization (a semantic change to the differ, separate decision);
- image export;
- editor sync, merge and time-lapse (out of scope).

---

## 5. Recommendation

### 5.1 Reuse, and what LoreHub provides

```
uasset-diff (existing)                 report-store / generator          API                    apps/web
snapshot + events  ──▶ graph-view projection ──▶ stored per-graph views ──▶ lazy GET ──▶ T3D adapter ─▶ ueblueprint (vendored)
   (+5 kept fields)     (bounded, changed graphs)   (next to report)       (no parsing)    overlay from report events
```

| Piece | Source | New LoreHub code |
|---|---|---|
| Node/pin/wire rendering, titles, pin colours and widgets | **ueblueprint** | none |
| Change identity and classification | **existing events** (GUID nodes, named pins) | none |
| Missing display fields | existing parser | keep pin flags, friendly name, NodeWidth/Height, AdvancedPinDisplay, bCommentBubbleVisible (estimate 30–60 lines + tests) |
| Bounded per-graph view | projection of existing `Graph` (no new schema) | estimate ~100 lines + tests |
| Storage and lazy endpoint | report-store conventions, existing auth | estimate ~150 lines + tests |
| T3D adapter | POC `t3d.ts` | ~110 lines (exists) |
| Overlay and change list | POC `overlay.ts` + report events | ~65 lines (exists) |
| Viewer: read-only, navigation, caps, graph picker | POC `page.ts` logic | estimate 200–300 lines |
| Anim state machine / Enhanced Input titles | ueblueprint `nodeDisplayName` override with our `title` | small |
| ueblueprint read-only patch | vendored patch | small (skip input creation / ignore events) |

The line counts for code not yet written are estimates.

### 5.2 Dependency, vendoring or fork

**Recommend vendoring ueblueprint at the pinned commit**, as `uassets@bebf758` was vendored
for the parser. Reasons:
- The author has stopped feature work, so there is no upstream to follow.
- We need small local patches: read-only mode, and later measurement batching.
- A vendored, unminified source tree is the simplest way to meet AGPL corresponding-source
  obligations.

The vendored tree keeps the upstream `LICENSE`, a `NOTICE` with the source URL and commit, and
a `PATCHES.md` listing each modification. `lit` comes from npm as a normal dependency, and
`parsernostrum` is either vendored with its ISC notice or taken from npm. Owner decision D1.

### 5.3 Licensing and attribution

- Keep the MIT notice for ueblueprint, BSD-3-Clause for lit and ISC for parsernostrum.
- Verify the Roboto files' upstream release and ship the matching Apache-2.0 or OFL-1.1 notice,
  or replace them with a font we already ship. List all of these in a third-party notices file
  served with the web app.
- No code is copied from licence-less projects (GeoBlueprintJson, UnrealAssetTextDiff and
  others) or from proprietary products.

### 5.4 Report storage and API

- **What is stored:** for each graph with at least one event in a file's report entry, a
  before and an after *graph view*. A view is the existing snapshot `Graph` reduced to:
  - for nodes: `id`, object name, `class`, `classPath`, `title`, `pos`, size, `comment`,
    `enabled`, and whitelisted display props;
  - for pins: name, direction, `pinType`, default, `links`, same-side `linkedPins` and the new
    flags/friendly name.

  It is a projection, not a new generic graph schema.
- **Where:** next to the report under the same key, written in the same generation and
  published atomically with it. The report keeps a small index per entry (graph id, node
  counts, stored/truncated/omitted reason). The 16 MiB report cap and the existing report shape
  are unaffected.
- **API:** one new read route, e.g. `GET /api/repos/:server/:repo/revisions/:rev/report/graph`,
  with entry and graph id as parameters.
  - Same repository read authorization as the report route.
  - The graph id is validated against the stored index (`MAX_GRAPH_ID`).
  - Returns stored data only (no asset parsing) under a response byte cap.
  - Clear `404` and `limit` outcomes.
- **Lazy:** the report page loads views only when the user opens a graph, and loads the
  renderer bundle only then too (~257 KB minified + CSS).

### 5.5 Size limits (proposed defaults, owner decision D3)

| Limit | Proposed | Basis |
|---|---|---|
| Nodes stored per view (full) | 1,000 | ≈2–4 MB JSON per side at measured ~2 KB/node |
| Above that | store changed nodes + 1-hop neighbours, marked `truncated` | keeps every changed node viewable |
| Graph-view bytes per report | 16 MiB (separate from the report's 16 MiB) | same order as the existing cap |
| Nodes rendered per view before switching to a focused view | 300 | interpolated ~1–1.5 s per view (§2.3) |
| Two views vs one | two views up to the cap; single-side toggle always available | halves render cost |

When any limit applies, the UI says so explicitly. It never presents missing data as "no
changes".

### 5.6 Backward compatibility and processor version

- Storing graph views changes report output for the same input. Per `key.ts` this needs a
  `PROCESSOR_VERSION` bump, **in the storage PR, with owner approval (D2)**. It is not bumped
  here.
- Existing version-2 reports stay valid and readable. The viewer shows "graph view not
  available for this report (generated before graph views)" until a report is regenerated
  under the new version. Regeneration follows the existing processing rules, and none is done
  in this PR.
- The diff's events are not changed by the new fields. Pin flags, sizes and the other added
  fields are display data and are not compared, so event output for existing samples stays
  byte-identical (Stage 2 acceptance).

### 5.7 Layout-only movement

- Moves and resizes are computed in the browser from the two stored views' `pos`/size for nodes
  matched by GUID that carry no event.
- They are shown dashed in a separate "Layout only" group. They are never added to events,
  counts or report status.
- This keeps the existing rule (positions not compared) and matches the competitors' "cosmetic"
  separation.

### 5.8 Guarantees preserved

| Guarantee | How |
|---|---|
| Identity | Highlights come only from events. Nodes are matched by GUID, pins and wires by `nodeGuid/pinName`. **PinIds are used only inside one side**, to write that side's T3D `LinkedTo`, and never to match before and after. An event whose endpoint is ambiguous (duplicate pin names, missing GUID) is listed without a highlight, not guessed. |
| Incomplete data | Parse errors, truncated or omitted views and missing nodes are shown as such. An event whose node is not in the stored view is listed without navigation. |
| Authorization | Same check as the report route. No new public data: views carry only what events already reveal, plus layout and pins of changed graphs. |
| Resource limits | Stored and response byte caps; per-view render cap; lazy loading. |
| Package boundaries | `uasset-diff` gains fields and a pure projection with no UI, Lore or renderer import. Renderer, adapter and overlay live in `apps/web` only. |
| Safe text | Asset strings (comments, defaults, names) are untrusted. ueblueprint renders through Lit text bindings; its `innerHTML` uses are reads only (**source**). The adapter escapes T3D quoting, and the mount must escape the template text. Stage 3 includes a hostile-string test. |

---

## 6. Rejected alternatives

| Alternative | Reason |
|---|---|
| React Flow (or XenolithGraph) as the primary renderer | Fast (**tested**), but every Unreal visual must be rebuilt: titles, pin colours/icons, node shapes, widths, default widgets. Generic widths make saved positions overlap (**tested**). Kept as the fallback if ueblueprint is abandoned, because the stored structured views feed it directly. |
| bue-render | Best performance and a built-in read mode (**tested**), but minified-only. We cannot patch it, and it is an AGPL corresponding-source concern. Its own diff is less precise than our events (text-matched links, a pin default shown as a removed pin). |
| Klee / Klee Redux | Canvas rendering means diff highlighting needs drawing-code changes. Low activity; Klee Redux has a single maintainer and 0★. Not prototyped. |
| Replace the parser (UAssetAPI, UnrealBPInspect, K2 `rust-uasset`) | No significant benefit: the missing data is about 5 fields we already read. UAssetAPI lacks K2 pins. UnrealBPInspect's pin reader is heuristic. `rust-uasset` is a useful cross-check, not a reason to switch. |
| Editor-rendered images (UE5_GraphCapture, editor MCPs) | Would make Unreal Editor a runtime requirement (forbidden). Allowed as a development oracle only. |
| Store T3D instead of structured views | Ties storage to one renderer's input format, is harder to validate, and blocks the fallback. Browser generation costs 1–3 ms. |
| Use a renderer's own diff | Duplicates and contradicts our identity rules. One semantic source of truth (events) is kept. |
| New generic graph schema | Not needed. Views are a projection of the existing snapshot `Graph`. |

---

## 7. Implementation stages

This follows the reviewer's proposed three-PR decomposition. Each stage needs owner
authorization.

**Stage 1 — this PR.** Research and feasibility. No product code changes.

**Stage 2 — snapshot fields and stored graph views** (`uasset-diff`, `report-store`, generator,
API). Acceptance:
1. Pin flags, friendly name, `NodeWidth/Height`, `AdvancedPinDisplay` and
   `bCommentBubbleVisible` decoded for every existing sample with no new parse errors.
   Specifically:
   - the KismetSystemLibrary `self` pin of Print String reads `hidden = true`;
   - its friendly name reads `Target`, where present.
2. `lorehub-diff --json` event output is byte-identical to main for every existing sample.
3. Views are stored only for graphs with ≥1 event, and published atomically with the report.
   Caps (§5.5) are enforced with explicit `truncated`/`omitted` reasons. Report status and
   counts are unchanged.
4. The graph route returns a stored view under the report route's authorization:
   - `403/404` for an unauthorized user or an unknown graph;
   - a limit outcome above the response cap;
   - no asset read on the request path.
5. A version-2 report still loads, and its graph route returns "not available".
6. `PROCESSOR_VERSION` bump approved and applied (D2).
7. Optional oracle check: at least one fixture's pin flags and friendly names compared with an
   editor `ExportNodesToText` export.

**Stage 3 — viewer** (`apps/web`). Acceptance:
1. ueblueprint vendored at `841b3ae`, with licence, notice and patch list. Font licence resolved.
2. For ChangeCall, Multi, MoveNode and FirstPersonCharacter:
   - the number of highlighted nodes and wires per side equals the number implied by the
     report's events;
   - every change-list row centres its node on the correct side;
   - moves appear only in the layout group.
3. Read-only: drag, delete, paste, typing into defaults and keyboard shortcuts leave the graph
   unchanged (automated).
4. Hidden pins are not drawn, and friendly names are shown (uses Stage 2 fields).
5. Anim state-machine graphs show readable state and transition names via LoreHub titles, or a
   list fallback. No overlapping unreadable boxes.
6. A 300-node synthetic view renders in ≤2 s per view in headless Chrome on the reference
   machine. Above the cap, the focused view opens instead.
7. Asset strings containing `<script>`, quotes and newlines render as inert text (automated).
8. The renderer bundle is loaded only when a graph is opened.

**Stage 4 — optional, demand-led, not proposed for scheduling:**
- a ueblueprint measurement patch to lift the render cap;
- Material graphs (needs Material snapshotting first);
- reroute normalization;
- image/HTML export.

Testing follows D028:
- targeted tests while developing;
- the full suite once at each merge gate;
- the 30-minute stop rule;
- per D030, focused manual smoke checks plus pure tests for UI while the component suite remains
  suspended.

---

## 8. Risks and limitations

- **Unmaintained renderer.** ueblueprint's author has stopped feature work. We own fixes once
  vendored. Mitigation: the source is unminified and small enough (13.6k lines), and React Flow
  remains a viable fallback over the same stored views.
- **Super-linear layout cost.** Measured 8.7 s for one 1000-node view. Mitigated by caps and a
  focused view. A real fix is fork-level.
- **Unsupported node kinds.** Anim states and transitions, Enhanced Input and other uncommon K2
  nodes render generically. Titles can be overridden; shapes cannot without templates.
- **Adapter coverage.** The T3D adapter writes a whitelist of props. Nodes that need other props
  for their look render less faithfully. This was not verified against an editor export (oracle
  plan, §3).
- **Measurements.** One machine, one run per point, headless. The synthetic graphs are uniform
  (2 node types), so real graphs with wider nodes may cost more.
- **Fixtures.** The largest real sample graph is 42 nodes. Performance claims above that rely on
  synthetic data.
- **Third-party claims.** bue-render anim/material support, Klee Redux features, TheCodeDiff and
  BlueprintReview behaviour are claims, not tested here.
- **Positions.** ueblueprint offsets pasted nodes to the view centre and snaps to its grid.
  Relative layout is preserved, but absolute coordinates are not displayed as saved.

---

## 9. Decisions for the owner

| # | Decision | Recommendation |
|---|---|---|
| D1 | Adopt ueblueprint as the renderer, vendored at `841b3ae` with local patches (vs npm dependency, fork or React Flow) | Vendor |
| D2 | Add the five display fields to the snapshot and store graph views, with a `PROCESSOR_VERSION` bump in Stage 2 | Approve for Stage 2 |
| D3 | Size limits in §5.5 | Accept as starting defaults |
| D4 | Font handling: verify and ship the Roboto notice, or substitute a font | Verify; substitute if provenance is unclear |
| D5 | Whether to run the editor-export oracle check (needs the Unreal MCP/editor started on the test project) | Optional, in Stage 2 |
| D6 | Commit `scripts/graph-poc/` as isolated prototype code (this PR), or drop it after review | Keep until Stage 3 replaces it |
