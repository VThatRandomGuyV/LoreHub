# Design: Blueprint graph visualization (roadmap item 3, research and feasibility)

Status: **proposal**. Nothing here is an approved decision. It covers research and
feasibility only. It adds no production dependency, parser change, storage change,
processor-version bump or deployment.
Date: 2026-12-09. Base: main `758b3cf` (PR #41 merged). Plan read at planning `f212ea6`.

**Revision 2** (planning `d7e21be`, review of head `0193147`). This revision corrects the
design only; the research and the renderer recommendation are unchanged.

| Finding | Section |
|---|---|
| F108: storage inside the existing single-payload result | §5.4 |
| F109: graph-specific highlight projection | §5.5 |
| F110: data exposure, allowlist, validation, authorization | §5.8 |
| F111: layout-only eligibility, graph-level events | §5.6 |
| F112: deterministic focused views, overflow and coverage | §5.7 |

Stages (§7) and owner decisions (§9) are updated to match.

**Revision 3** (planning `7357827`, review of `efdae3f`). These are narrow corrections for the
two residual findings. Everything else is unchanged.

| Finding | Correction | Section |
|---|---|---|
| F108 residual | Budget clamped at zero and computed from the effective `maxStoredBytes`. The optional section can be dropped whole. Final serialized size is checked. Views pass through an explicit sanitizer and the forbidden checks, with a safe semantic-only fallback; the publisher is unchanged. | §5.4, §7 |
| F111 residual | The differ's incomplete-collection and duplicate-GUID rules apply to eligibility and layout. A failed extraction is never read as an added or removed graph. | §5.6, §5.7, §7 |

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
  2. carry bounded per-graph views inside the existing single stored report, with no
     transport change, and serve them lazily with a server-side highlight projection;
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

The stored report already holds what highlighting needs. The uasset-diff output in each entry
keeps the full events: node GUIDs, owners and link endpoints. Blueprint events are not capped;
`omittedChanges` applies only to generic comparisons. Only the API projection drops these
fields. Results travel from runner to API as one digest-bound payload and are published as
one file (§5.4).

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
worker (existing handler run)                       one stored report (existing transport)        API (no parsing)                         apps/web
uasset-diff snapshots + events ──▶ graph views ──▶ files[i].graphViews inside the same envelope ──▶ graph index / graph view + highlights ──▶ T3D adapter ─▶ ueblueprint (vendored)
   (+5 kept display fields)      (eligible graphs,     (one payload, one digest, one file,           (from the same validated report,           marks applied by
                                  bounded, ordered)     same 16 MiB cap, budgeted)                    same generation, same authorization)       GUID / pin name
```

| Piece | Source | New LoreHub code |
|---|---|---|
| Node/pin/wire rendering, titles, pin colours and widgets | **ueblueprint** | none |
| Change identity and classification | **existing events** (GUID nodes, named pins) | none |
| Result transport, digest, publication, recovery | **existing runner protocol and report store** (§5.4) | none |
| Missing display fields | existing parser | keep pin flags, friendly name, NodeWidth/Height, AdvancedPinDisplay, bCommentBubbleVisible (estimate 30–60 lines + tests) |
| Graph views: eligibility, ordering, caps | projection of existing `Graph` (no new schema), §5.6–5.7 | estimate 150–200 lines + tests |
| Envelope section validation and budget | `report-store` | estimate ~150 lines + tests |
| Graph index, graph view and highlight projection | API, from stored events (§5.5) | estimate 200–250 lines + tests |
| T3D adapter | POC `t3d.ts` | ~110 lines (exists) |
| Applying marks | POC `overlay.ts`, reduced to applying server-computed marks | under 65 lines (exists) |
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

### 5.4 Storage inside the single result envelope (F108)

**Today's contract (source, main `758b3cf`).**
- The worker writes one stored-report envelope. `produce.ts:513` refuses it with
  `report_too_large` above `MAX_STORED_BYTES` (16 MiB).
- The runner uploads those bytes as **one** `application/octet-stream` body with one SHA-256
  digest (`runner.ts:557-570`). The route admits at most 16 MiB, with `Content-Length` and the
  digest header required (`runner-routes.ts:205-226`).
- Publication re-reads the spooled bytes, checks the digest, takes the key lock and renames
  **one** file onto `<processorVersion>.json` (`publication.ts:380-435`, `store.ts:330-340`).
- Recovery reasons about that one file per generation.

**Proposal: graph views travel inside that same envelope.** Nothing in the runner protocol,
digest, spool, admission reservation, publication, replacement or recovery changes. "Lazy" is
a property of the HTTP API (§5.5), not of storage.

- **Placement.** An optional, versioned section on the file entry it belongs to:
  `files[i].graphViews = { version: 1, budget, eligible, views[], omitted[] }`.
  - It sits on the entry, not at top level. Paths are not unique (a removed file can share a
    path with another entry), so the entry index within one generation is the binding.
  - Only entries with `processing.handler = "uasset-diff"`, status `diffed`, and output status
    `ok` or `partial` can carry it. Added, removed and unchanged files are `skipped` and have
    no views.
- **Production and budget (revised for the residual F108).** `M` is the **effective configured
  limit**, the producer's `maxStoredBytes` (`produce.ts:81`). It defaults to, and never
  exceeds, `MAX_STORED_BYTES`. Every budget is clamped at zero:
  `B = max(0, min(VIEW_BUDGET, M − S − RESERVE))`.
  1. **Worker.**
     - The uasset handler builds candidate views from the snapshots it already holds, under the
       per-view caps (§5.7) and the identity rules (§5.6). These ride on its output as an
       additive field, which `lorehub-diff --json` does not print.
     - The worker measures its own report without views, `S_w`, and keeps candidates within
       `max(0, min(VIEW_BUDGET, M − S_w − RESERVE))`, using the prefix order below.
     - Its report therefore stays within `M`, so the existing `report_too_large` check in
       `worker.ts:69` keeps its meaning.
     - Worker memory: one file's candidates are capped at `VIEW_BUDGET` (the rest are omitted as
       `file_budget`), and candidates past the budget in report order are dropped at once. So at
       most about 2 × `VIEW_BUDGET` is held.
  2. **Parent producer: semantic envelope first, unchanged.**
     - `produce.ts:498-514` builds the envelope exactly as today:
       - `storedCommitReport` (`sanitize.ts:38`) keeps its allowlist and **does not** carry
         graph views;
       - `validateStoredReport`;
       - the whole-envelope forbidden-string check;
       - serialization and the `M` check.
     - Every failure here keeps today's code: `invalid_report`, `forbidden_content` or
       `report_too_large`.
     - The result is the **semantic envelope** `E0`, of serialized size `S`.
  3. **Parent producer: optional views.**
     - A new allowlist sanitizer beside `storedCommitReport`, `storedGraphViews` in
       `sanitize.ts`, rebuilds each candidate section from the worker's report field by field
       (§5.8). Unknown fields are dropped, as for every other stored field.
     - Each view is then validated by `report-store` and checked against the **same forbidden
       list** the envelope check uses (`produce.ts:509-510`).
     - A view that fails either check is omitted (`invalid_view` or `withheld`). It is never
       substituted, and the reason is a fixed code, not the matched string.
     - Views are added in a fixed order and **stop at the first view that does not fit** in
       `B` (a prefix, never skip-and-continue):
       1. entries in report order;
       2. within an entry, semantic graphs (§5.6, ordered by their first event's index), then
          layout-only graphs (ordered by graph GUID).
     - That view and every later one become per-entry omission counts, `{ reason:
       "report_budget", count }`.
     - Sections and counts are charged to `B`. If not even an entry's section metadata fits,
       **the whole optional section is left out** for that entry and every later one.
  4. **Parent producer: final checks, with a fallback.**
     - The envelope with views, `E1`, goes through the same `validateStoredReport`,
       whole-envelope forbidden check, serialization and **actual serialized size ≤ `M`**
       check.
     - If any of these fails, the producer publishes `E0` instead. `E0` already passed every
       check, and it has no graph views at all.
     - Optional graph content therefore never causes a refusal by itself. Semantic content keeps
       failing closed exactly as today.
     - The fallback is logged on the operator's console only, as other diagnostics are.
- **Determinism.** The order, the caps, the forbidden list and the serialized sizes depend only
  on the input, the configuration and the recorded limits. The same run therefore gives a
  byte-identical `graphViews` section. The caps are recorded in the section (`budget`), as
  `limits` already are in the envelope.
- **Publisher: checks preserved, and fail-closed.** `validateResult` (`publication.ts:266-281`)
  is unchanged: size, digest, `validateStoredReport` in refusing mode and the whole-envelope
  forbidden check with the API's own list. Bytes are digest-bound, so the publisher never edits
  or strips content.
  - The API's list includes its data directory, store root and spool directory
    (`processing.ts:260`). The runner's generator does not have them today: it adds only its
    own work root and config directory (`runner.ts:491`).
  - So Stage 2 also passes the API's directories to a supervised runner (profile A) as
    `privateDirectories`. This is configuration through the existing supervisor, not a
    protocol change. The generator's list then covers the publisher's, and step 3 withholds any
    view the publisher would refuse.
  - For runners not supervised by the API, the operator configures the same directories
    (documented). If the lists still differ and only view content matches, the publisher
    refuses the result as today (`forbidden_content`, nothing published).
  - The operator can then rerun that revision with the runner's `graphViews: false` setting,
    which skips step 3 and publishes `E0`. This is a configuration switch with no protocol
    change.
- **Validation on read.**
  - `report-store` validates the section strictly, with exact keys (§5.8).
  - A section that fails validation on read makes only that entry's views unavailable
    (`graph_views_invalid`). The entry's semantic status and the report status are unchanged,
    because the views are display data.
  - An entry with no section answers `graph_view_missing` / `not_stored`. The page says "no
    graph view was stored for this file", never "no changes".
- **Schema.** `lorehub.stored-report/v1` stays. Today's validator checks exact keys only for
  `key` (`envelope.ts:129`). The section carries its own `version`, and the
  `PROCESSOR_VERSION` bump (§5.9) keeps old and new reports under different keys.
- **Cost.** Uploads, spool files and the API's bounded read of a report grow by up to `B`. The
  worst case is unchanged, because `M` already bounds the report today. The typical growth is
  measured in Stage 2, and D3 lowers `VIEW_BUDGET` if it matters.

Rejected for F108 (§6): sidecar files, a second upload, or a multi-part body. Each would need
its own digest, admission, atomic multi-file publication and partial-set recovery: a second
protocol.

### 5.5 Lazy API, graph-specific highlight projection and generation binding (F109)

The existing report projection (`report-projection.ts:176-185`) sends `op`, `kind`, `name`,
`graph` and `text`, and may omit events past its limits. It deliberately has no node ids,
owners or link endpoints. It stays exactly as it is, plus one additive count per entry:
`graphViews: { semantic, layout }`.

Graph data is served by two new read-only routes. Both read the same stored report through the
existing lookup (§5.8) and build their response field by field.

1. **Graph index:** `GET /api/repos/:server/:repo/revisions/:rev/report/graphs?generation=G&entry=i`.
   - Returns, for one entry, the stored views' `{ graph id, name, label, kind, eligibility:
     semantic|layout, eventCount, layout: { moved, resized }, coverage }`.
   - Also returns the `omitted` records.
   - Bounded by `MAX_VIEWS_PER_FILE` (proposed 64, D3); the remainder is counted.
2. **Graph view:** `GET .../report/graphs/:graphId?generation=G&entry=i`. Returns:
   - `before` and `after` views (null on a side without the graph) and their coverage;
   - the **highlight projection** described below;
   - `layout`: per matched node, `before`/`after` position and size, for layout-only marks.

**Highlight projection.** A pure function computes it from the file's **stored events** and
the stored views of the same report. It never runs the differ again or reparses anything.
Target rules, derived only from fields the events already carry (`events.ts`):

| Stored event | Targets |
|---|---|
| `kind: node`, op `added` / `removed` | that node GUID on the side where it exists |
| `kind: node`, op `renamed` / `changed` | the node GUID on both sides: `modified` |
| `kind: pin` or `property` with `owner.kind = node` | `owner.id` on both sides: `modified` |
| `kind: link`, op `added` / `removed` | wire `(from.node, from.pin) → (to.node, to.pin)` on its side, and `rewired` on both endpoint nodes |
| `kind: link`, op `rewired` | new endpoint on the after side; `before` endpoint on the before side |
| `kind: graph` (id = G), or `owner.kind = graph` (owner.id = G) | **graph-level item**: listed, no node target |
| default, variable, component, blueprint events | not graph events; not in any graph response |

- **Selection.** Events belong to graph G when `graph.id = G`, or when they are graph-level for
  G as defined in the table.
- **Responses are bounded.**
  - Marks reference only GUIDs present in the returned views, so there are at most `nodes +
    wires` of the stored views.
  - The event list reuses `maxEventsPerFile` and `maxDisplayChars`. It is filled after the
    views and marks, with the same byte-charging rule as the summary projection.
  - `eventsInGraph`, `eventsShown` and `eventsNotStored` (the existing `omittedChanges`) are
    reported.
  - The stored per-view byte caps (§5.7) are set so that two views and their maximum marks fit
    in `maxResponseBytes` (4 MiB today) with a display reserve. Stage 2 checks this with a
    worst-case test.
- **Truthful per-event coverage.** Each listed event carries a `located` status:
  - `located`: every target is in the stored view;
  - `partial`: some targets are missing;
  - `not_stored`: no target is in the view, because of focus caps or budget;
  - `graph_level`;
  - `ambiguous`: a wire endpoint whose pin name is not unique among that node's same-direction
    pins in that side's view. The node is still marked; the wire is not.

  The response never guesses.
- **PinIds.** They never match before against after. They appear only inside one side's view,
  to wire that side's T3D `LinkedTo`.
- **Generation binding.**
  - The page takes `generation` and entry indices from the summary lookup and sends them with
    every graph request.
  - The route answers from one read of one validated file. If that file's generation differs,
    it answers **409 `report_replaced`** and the page reloads the summary.
  - Views, marks and event indices therefore always come from the same report.
- **Caching.** The existing lookup's single read and file-identity cache are reused. Per-graph
  responses are cached in a byte-bounded LRU keyed by file identity, entry and graph id
  (proposed 32 MiB, D3).
- **Outcomes.**

  | Outcome | Meaning |
  |---|---|
  | 400 | bad parameters |
  | Report route's refusal | the repository is not authorized (§5.8) |
  | 404 `report_missing` | no report |
  | 404 `graph_view_missing` | with `reason`: `not_eligible`, `omitted:<reason>` or `no_views_in_report` (processor version 2) |
  | 409 `report_replaced` | the report's generation changed |
  | `too_large_to_show` | only if a worst-case bound is wrong; the test above guards it |

- **The browser** receives marks and the event list, converts views to T3D and applies the
  marks by GUID and pin name. It holds no raw events and no differ.

### 5.6 Eligibility: semantic graphs and layout-only graphs (F111)

The earlier draft stored views only for graphs with events, yet required a viewer for
`BP_Exp-MoveNode`, which has 0 events. That was contradictory.

A graph G (by GUID) of an eligible entry gets a candidate view if any of these holds:

| Rule | Condition | Eligibility |
|---|---|---|
| S1 | a stored event has `graph.id = G` | semantic |
| S2 | a stored event is graph-level for G: `kind: graph` with `id = G` (added, removed, renamed, `diff.ts:507-511`), or `owner.kind = graph` with `owner.id = G` (graph property, `diff.ts:512`). These carry no `graph` reference, so the existing `graphIds` misses them. | semantic |
| S3 | G is **unmatched under the differ's matching rules** (below): its GUID is unique on both sides, it exists on one side only, and neither side marks `graphs` incomplete. This includes a nested graph whose owning node came or went, for which the differ deliberately emits no graph event (`diff.ts:501-508`). | semantic |
| L | G is a **matched pair** (unique GUID on both sides), has no S1–S3 event, and some **comparable** node (below) differs in `pos` or size | layout-only |

**Identity rules (residual F111).** Eligibility and layout comparison use exactly the differ's
matching, `match` and `unlessIncomplete` (`diff.ts:32-47`, applied to graphs at `diff.ts:499`
and to nodes at `diff.ts:300`). Views never infer more than the events do.

- **Incomplete graph collection.** If either side lists `graphs` in `incomplete` (for example,
  a nested graph that failed to decode, `snapshot.ts:517`), unmatched graphs are **unknown,
  not added or removed**. They get no S3 view. Matched pairs remain eligible under S1, S2 and
  L.
- **Duplicate graph GUIDs.** A GUID that is not unique on either side is never paired and
  never one-sided. It gets no view and is counted per entry as `omitted: ambiguous_identity`.
- **Failed extraction.** A side whose snapshot failed (file status `error`) or whose asset
  class changed (`diff.ts:536-539`) produces no views at all. So a failed extraction can never
  appear as an added or removed graph. Only generic comparisons and `skipped` files are
  otherwise excluded (§5.4).
- **Incomplete node list** (`nodes:<graph id>`, `snapshot.ts:499-505`):
  - unmatched nodes in that graph are unknown: never `added`, `removed` or `moved`;
  - the view carries `complete: false`, and coverage says "node list incomplete".
- **Duplicate node GUIDs.** These nodes are never paired, so they are never targets and never
  compared for layout. They are stored only for display, flagged `ambiguousId`, and ranked
  with nodes that have no GUID (§5.7).
- **Comparable node, for layout.** A node is comparable only if it is paired by unique GUID in a
  graph whose node list is complete on both sides, and has decoded on both sides. Nodes the
  differ treats as failed (`failed(props)`, `diff.ts:306-307`) have no trusted position.

- **Semantic results are untouched.** Layout data never enters `changes`, `eventCount`,
  `omittedChanges`, `status`, `identical` or the existing `graphIds`.
- MoveNode stays `ok` with 0 events. Its summary shows the new `graphViews: { semantic: 0,
  layout: 1 }`, and the UI may say "no semantic changes; layout changed in 1 graph".
- Inside a semantic view, a matched node with a position or size difference and no event is
  marked `moved` (dashed) and listed under "Layout only".
- `layout` positions come from the stored views. They are display data, as positions are today.
- Unchanged graphs get no view.
- `identical` files and generic comparisons have no Blueprint graphs.

### 5.7 Focused views, caps, overflow and coverage (F112)

**Deterministic priority order.** For each eligible graph, the worker ranks the union of node
GUIDs on both sides:
1. **Semantic targets**, in the order they first appear in the entry's stored `changes`.
   Within one event the order is node, owner, `from.node`, `to.node`, then the `before`
   endpoint node. The differ's event order is already deterministic.
2. **Layout-only nodes** (moved or resized, no event), by GUID ascending.
3. **One-hop neighbours** of ranks 1–2 on either side: for each ranked node in order, its
   linked nodes by GUID ascending, skipping nodes already ranked.
4. **All other nodes**, by GUID ascending.

Nodes without a GUID, and nodes whose GUID is duplicated on a side (§5.6), are ranked last
by object name. They are never targets and never layout-only nodes.

**Stored subset.** Each side's view stores its nodes **sorted by this rank**.
- If the graph fits the per-side caps, it is stored whole (`mode: full`). Proposed caps (D3):
  1,000 nodes and 1.25 MiB serialized per side.
- Otherwise the worker stores the longest rank **prefix** that fits both sides' caps, applying
  each node on every side where it exists (`mode: focused`). The prefix stops at the first node
  that does not fit; it does not skip and continue.
- Both sides therefore hold the same GUID set, wherever the nodes exist.

**Connections.**
- A wire is stored only if both endpoints are stored.
- A wire with one stored endpoint is counted on that node's pin as `outside` and is not written
  into T3D `LinkedTo`.
- Totals are kept per view: `links.total`, `links.stored` and `links.outside`.

**Coverage record**, per side:
`{ mode, nodes: { total, stored }, changed: { total, stored }, layout: { total, stored }, links:
{ total, stored, outside } }`. It is shown to the user verbatim, for example: "Showing 1,000 of
2,400 nodes; 1,000 of 1,350 changed nodes; 37 connections lead outside this view".

**Changed nodes beyond the caps.**
- They are not stored. Their events stay in the event list with `located: not_stored`, and
  the list stays the truthful fallback.
- Navigation from such a row says "not in the stored graph view" rather than moving the canvas.
- No pagination is proposed now.

**Rendering (browser) uses the same order.**
- One cap `R` applies to all nodes rendered at once; it is measured in Stage 3 (D10).
- If both sides together fit in `R`, they are shown side by side.
- Otherwise one side is shown first: after, or before for a removed graph. A toggle switches
  sides.
- On a single side with more than `R` stored nodes, the first `R` in stored order are rendered.
- Navigating to a stored change outside the rendered set re-renders a window. The window is
  that node plus its one-hop neighbours by GUID ascending, truncated to `R`, and is announced
  as "focused on this change, n of N nodes".
- If the renderer fails, the page falls back to the event list. It never shows an empty canvas
  as "no changes".

### 5.8 Data exposure, field allowlist, validation and authorization (F110)

**This is new exposure, and the owner must accept it (D7).**
- Today the report API sends event `op`/`kind`/`name`/`graph`/`text` and never sends snapshot
  details (`docs/report-api.md`, "What is sent"). Event `text` already includes changed values,
  such as a default changing from "ready" to "go".
- A graph view additionally reveals decoded content of **unchanged** nodes in eligible graphs:
  - titles and comments;
  - pin defaults, which can contain string literals;
  - referenced class, function, variable and asset paths;
  - pin types;
  - positions and connections.
- The same principals can already download the raw `.uasset` bytes through `/blob`
  (`docs/browser-api.md`). So the readers are not new, but the decoded form and the routes are.

**Field allowlist.** Views are built and returned field by field. Nothing passes through.

| Level | Allowed |
|---|---|
| Graph | `id`, `name`, `label`, `kind`, `parent { graph, node }`, `complete` (false when the differ marked this graph's nodes incomplete) |
| Node | `id` (GUID); `ambiguousId` (duplicate GUID on this side, §5.6); `object` (the last path segment only, not the full object path); `class`; `classPath`; `title`; `pos`; `size`; `comment`; `enabled`; `advancedPinDisplay`; `commentBubbleVisible`; `rank`; `display` |
| `display` (node props, exhaustive) | the member references `EventReference`, `FunctionReference`, `VariableReference` and `DelegateReference`, each with only `MemberParent`, `MemberName`, `MemberGuid` and `bSelfContext`; `CustomFunctionName`; `DelegatePropertyName`; `ComponentPropertyName`; `OperationName`; `StructType`; `TargetType`; `bIsPureFunc`; `bDefaultsToPureFunc`; `bOverrideFunction`; `MacroGraphReference`; `CommentColor`; `FontSize`; `InputAction` |
| Pin | `id` (PinId, same side only); `name`; `friendlyName`; `direction`; `pinType` (the existing fields); `defaultValue`; `flags { hidden, notConnectable, advanced, orphaned }`; `links` (stored same-side `{ node, pin }` only); `outside` count |

- **Never included:** the `props` catch-all; raw values or bytes; full object paths;
  `derivedTitle`; parse errors or warnings text; source URLs or content ids.
- **There is no raw snapshot endpoint.**

**Validation** in `report-store`, at publication by the generator and on every read:
- exact keys at every level; `version: 1`;
- GUIDs and PinIds of the snapshot's fixed GUID text form, at most `MAX_GRAPH_ID` characters;
- enumerations for `direction`, `kind`, `mode` and the marks;
- positions and sizes are safe integers within ±10⁷;
- every count is a safe integer ≥ 0, and stored counts never exceed totals;
- strings are bounded, in UTF-16 code units, with a `…` cut flag: names and titles 256,
  comments 4,096, defaults 1,024, class and member paths 512;
- every stored link resolves to a stored node and pin on the same side;
- array lengths are within the caps.

Asset strings remain untrusted in the browser. The safe-text row in §5.10 applies.

**Authorization and repository identity.** Both graph routes run the report route's lookup
unchanged (`docs/report-api.md`, "How a lookup works"; `docs/access-control.md`):
- a full revision hash;
- a fresh repository listing, never the 30-second name map;
- authorization of **the resolved repository id** before the job store, report store or any
  cache is read, with the same refusal as the report route;
- `repositoryId` and `generation` in every answer, which the page compares with the ids it
  shows.

A repository recreated under the same name has a new id, so old views are never served for
it.

**Community and development modes.**
- With `auth.community` on, a community repository's graph views are readable by every
  signed-in person, exactly like its report and `/blob`.
- Turning community off, or unmarking the repository, removes that access at the next request.
- Development mode remains loopback-only and unauthenticated, as for every route.
- No separate graph-view grant is proposed. If the owner wants views narrower than `/blob`
  (for example, not for community readers), that is D7 option (b).

### 5.9 Backward compatibility and processor version

- Adding `graphViews` changes stored output for the same input. Per `key.ts` this needs a
  `PROCESSOR_VERSION` bump, **in Stage 2, with owner approval (D2)**. It is not bumped here.
- Existing version-2 reports stay valid and readable. Their summary has no `graphViews` count,
  and the graph routes answer `graph_view_missing` / `no_views_in_report`. Regeneration follows
  the existing processing rules, and none is done in this PR.
- The differ's events are not changed by the new fields. Pin flags, sizes and the other added
  fields are display data and are not compared, so `lorehub-diff --json` output stays
  byte-identical for existing samples (Stage 2 acceptance).
- The runner protocol, digest, publication and recovery are unchanged (§5.4), so a runner and
  an API of the same build need no protocol version.

### 5.10 Guarantees preserved

| Guarantee | How |
|---|---|
| Identity | Marks come only from stored events (§5.5). Nodes are matched by GUID, pins and wires by `nodeGuid/pinName`. PinIds are used only within one side. Ambiguous endpoints are reported as `ambiguous`, never guessed. |
| Semantic counts and status | Views and layout never change `changes`, counts, statuses, `identical` or `graphIds` (§5.6). An invalid views section affects only that entry's views (§5.4). |
| Incomplete data | Per-graph `complete`, per-side coverage, per-event `located`, omission reasons, and `eventsNotStored`. No missing data is shown as "no changes". |
| Authorization | The report route's lookup and authorization, by resolved repository id, before any read (§5.8). New exposure is explicit (D7). |
| Resource limits | Report budget inside the existing 16 MiB cap; per-side, per-file and response caps; a bounded cache; lazy loading; render cap `R`. |
| Transport | One envelope, one upload, one digest, one published file; no protocol change (§5.4). |
| Package boundaries | `uasset-diff` gains fields and a pure view builder with no UI, Lore or renderer import. Section validation and the highlight function live in `report-store`, which the API already uses; the API keeps importing the differ for types only (SD-6). Renderer, adapter and mark application live in `apps/web` only. |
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
| Sidecar files, a second upload, or a multi-part result (F108) | A second protocol: extra digests, admission, multi-file atomic publication and partial-set recovery. The single envelope achieves lazy delivery at the HTTP layer instead. |
| A separate graph-view budget beyond 16 MiB | Would change the admitted body size and the publication cap. Views take a budgeted share of the existing cap (§5.4). |
| Sending raw events or snapshots to the browser and computing marks there | Exposes more than needed, duplicates logic and makes bounds harder. The server computes a bounded highlight projection (§5.5). |
| Store T3D instead of structured views | Ties storage to one renderer's input format, is harder to validate, and blocks the fallback. Browser generation costs 1–3 ms. |
| Use a renderer's own diff | Duplicates and contradicts our identity rules. One semantic source of truth (events) is kept. |
| New generic graph schema | Not needed. Views are an allowlisted projection of the existing snapshot `Graph`. |
| Counting layout-only moves as semantic events | Changes the differ's established rule and the report status. Layout stays display data (§5.6). |

---

## 7. Implementation stages

This follows the three-PR decomposition. Each stage needs separate owner authorization.

**Stage 1 — this PR.** Research and feasibility; documentation and an isolated prototype only.

**Stage 2 — snapshot fields, envelope section and graph routes** (`uasset-diff`,
`report-store`, worker, API). Acceptance:
1. **Fields decoded.** Pin flags, friendly name, `NodeWidth/Height`, `AdvancedPinDisplay` and
   `bCommentBubbleVisible` are decoded for every existing sample with no new parse errors.
   - The KismetSystemLibrary `self` pin of Print String reads `hidden = true`.
   - Its friendly name reads `Target`, where present.
2. **Events unchanged.** `lorehub-diff --json` output is byte-identical to main for every
   existing sample.
3. **Transport unchanged.**
   - `runner.ts`, `runner-routes.ts`, `publication.ts` and the publish path of `store.ts` have
     no behavioural change.
   - A report with views is uploaded, digested, published and recovered by the existing tests
     and paths.
   - For the same input, a new report with every `graphViews` field removed equals the report
     produced without views, apart from `key.processorVersion` and generation-specific fields.
4. **Budget.**
   - A synthetic report whose semantic part leaves less than the view budget publishes, with
     views omitted as `report_budget` in the §5.4 order.
   - Views never cause `report_too_large`.
   - Two runs on the same input produce byte-identical `graphViews` sections.
5. **Eligibility (§5.6).**
   - ChangeCall: one semantic view.
   - MoveNode: one layout-only view, 0 events, status `ok`, counts unchanged.
   - A synthetic added or removed graph (an S2 graph-level event, no `graph` reference): a
     one-side view.
   - A nested graph whose owner node was added (S3): a one-side view.
   - Unchanged graphs: no view.
6. **Focused views (§5.7).** A synthetic graph of 2,000 nodes with 1,500 changed nodes:
   - the stored prefix equals the specified rank order;
   - coverage counts are exact;
   - wires with an outside endpoint are counted and not stored;
   - changed nodes beyond the cap list as `not_stored`.
7. **Highlights (§5.5).**
   - Marks equal the prototype overlay's marks on ChangeCall, Multi and a rewired-link fixture.
   - A duplicate pin name yields `ambiguous`: the node is marked, the wire is not.
   - Graph-level events list as `graph_level`.
8. **Routes.**
   - Authorization matches the report route: unauthorized, community on and off, development
     mode.
   - The repository id comes from a fresh listing.
   - A generation mismatch answers `409 report_replaced`.
   - Entry and graph id are validated.
   - No asset is read on the request path.
   - A worst-case stored view answers within `maxResponseBytes`.
   - The LRU stays within its byte bound.
   - A version-2 report answers `no_views_in_report`.
9. **Validation (§5.8).** Malformed sections fail validation and affect only that entry's
   views. Exact keys are enforced; links to unstored nodes are refused.
10. **Budget and sanitization boundary (residual F108).** Focused cases:
    - **Budget clamped.** A semantic envelope with `S > M − RESERVE` clamps `B` to 0. It
      publishes with no `graphViews` sections, byte-identical to a run with views disabled.
    - **Effective limit.** A producer configured with `maxStoredBytes` below 16 MiB budgets
      from that value.
    - **No room for metadata.** When even the omission metadata does not fit, the optional
      section is dropped whole. The final serialized size is ≤ `M`.
    - **Final size check.** A case whose views pass the per-view checks but whose final
      envelope would exceed `M` publishes `E0`.
    - **Sanitizer.** An unknown field the worker adds inside a graph section never reaches the
      stored envelope. `storedCommitReport` output is unchanged.
    - **Forbidden content in a view.** A view containing a forbidden string (for example, the
      work directory in a pin default) is `withheld`, and the report publishes.
    - **Forbidden content in semantic data** still fails `forbidden_content`, exactly as on
      main.
    - **Publisher unchanged.** An uploaded envelope whose view holds an API-only forbidden
      string is refused `forbidden_content`. With profile A, the API's directories appear in the
      supervised runner's `privateDirectories`, so the generator withholds such a view first.
      `graphViews: false` publishes `E0`.
11. **Incomplete and duplicate identities (residual F111).** Focused cases:
    - **`graphs` incomplete** on one side: no one-sided (S3) views. Paired graphs keep their
      views.
    - **Duplicate graph GUID:** no view, counted as `ambiguous_identity`.
    - **`nodes:<id>` incomplete:** no added, removed or moved marks for unmatched nodes; the
      view is `complete: false`.
    - **Duplicate node GUIDs:** flagged `ambiguousId`, never targets, never layout-only.
    - **Node that failed to decode:** excluded from layout comparison.
    - **Failed extraction or changed asset class:** no views.
    - Event output for all these cases is unchanged.
12. **Measurement.** On a pilot-like revision: report growth, upload size and summary-lookup
    time before and after. If growth is material, D3 is revisited.
13. **One controlled editor-export comparison (D5, recommended).**
    - On one original `BP_Exp` fixture in the LoreHubTest project, export the graph with
      `FEdGraphUtilities::ExportNodesToText`, through K2-Workbench or Blueprint-Diff-Edit, as
      a development oracle only.
    - Compare pin hidden and advanced flags, friendly names, comment sizes and positions with
      our snapshot and adapter output.
    - Record the result in the PR. Commit no editor output or asset bytes.
14. **Version.** The `PROCESSOR_VERSION` bump is approved and applied (D2).

**Stage 3 — viewer** (`apps/web`). Acceptance:
1. **Vendoring.** ueblueprint is vendored at `841b3ae`, with licence, notice and patch list.
   Font licence resolved (D4).
2. **Fixtures.** For ChangeCall, Multi, MoveNode and FirstPersonCharacter:
   - highlighted nodes and wires per side equal the route's marks;
   - every located change-list row centres its node on the correct side, including the
     before-side endpoint of a rewired link;
   - `not_stored` rows explain instead of navigating;
   - moves appear only in the layout group.
3. **Graph selection.** The graph is chosen by GUID from the index, including nested graphs
   (label as breadcrumb).
4. **Read-only.** Drag, delete, paste, typing into defaults and keyboard shortcuts leave the
   graph unchanged (automated).
5. **Display fields.** Hidden pins are not drawn, and friendly names are shown.
6. **State machines.** Anim state-machine graphs show readable state and transition names via
   LoreHub titles, or a list fallback. No overlapping unreadable boxes.
7. **Render cap measured directly (D10).**
   - Single-side render time at 100, 200, 300 and 400 synthetic nodes, median of 3 runs in
     headless Chrome on the reference machine.
   - The same for the densest real sample (most pins and wires) available.
   - `R` is set to the largest measured size at or under 2 s single-side.
   - Side-by-side only when both sides fit in `R`; single side first otherwise.
8. **Coverage text.** Coverage banners match the route's coverage exactly (focused views,
   omitted views, outside connections).
9. **Hostile strings.** Asset strings containing `<script>`, quotes, `"'` T3D delimiters and
   newlines render as inert text (automated).
10. **Lazy loading.** The renderer bundle and graph data load only when a graph is opened.

**Stage 4 — optional, demand-led, not proposed for scheduling:**
- a ueblueprint measurement patch to lift `R`;
- Material graphs (needs Material snapshotting first);
- reroute normalization;
- image/HTML export;
- pagination of focused views.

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
- **Super-linear layout cost.** Measured 8.7 s for one 1000-node view. Mitigated by `R`, single
  side first and focused windows. A real fix is fork-level. The 300-node figure is interpolated
  until Stage 3 measures it.
- **Larger reports.** Views share the 16 MiB envelope, so uploads, publication and the summary
  lookup's bounded read grow. The worst case is unchanged; typical growth is measured in Stage
  2.
- **Budget omission in big commits.** Later entries' views may be omitted as `report_budget`.
  This is visible per entry, and events are unaffected.
- **New data exposure.** Decoded content of unchanged nodes in eligible graphs (§5.8). The
  readers are the same as for `/blob`, but the form is new: D7.
- **Unsupported node kinds.** Anim states and transitions, Enhanced Input and other uncommon K2
  nodes render generically. Titles can be overridden; shapes cannot without templates.
- **Adapter coverage.** The T3D adapter writes an allowlist of props. Nodes that need other props
  for their look render less faithfully. This is not yet verified against an editor export (D5).
- **Measurements.** One machine, one run per point, headless. The synthetic graphs are uniform
  (2 node types), so real graphs with wider nodes may cost more.
- **Fixtures.** The largest real sample graph is 42 nodes. Performance claims above that rely on
  synthetic data.
- **Third-party claims.** bue-render anim/material support, Klee Redux features, TheCodeDiff and
  BlueprintReview behaviour are claims, not tested here.
- **Positions.** ueblueprint offsets pasted nodes to the view centre and snaps to its grid.
  Relative layout is preserved, but absolute coordinates are not displayed as saved.
- **Pre-existing:** the summary's `graphIds` omits graph-level events (S2). This design leaves it
  unchanged to preserve the existing response; the graph index is the complete list.

---

## 9. Decisions for the owner

None of these is approved by this document. Reviewer recommendations are not owner approval.

| # | Decision | Recommendation |
|---|---|---|
| D1 | Adopt ueblueprint as the renderer, vendored at `841b3ae` with local patches (vs npm dependency, fork or React Flow) | Vendor, conditional on Stage 3 acceptance |
| D2 | Add the five display fields to the snapshot and the `graphViews` envelope section, with a `PROCESSOR_VERSION` bump in Stage 2 | Approve for Stage 2 |
| D3 | Budgets and caps: view budget `max(0, min(8 MiB, M − S − 64 KiB))`, where `M` is the effective `maxStoredBytes`; 8 MiB is also the per-file candidate cap; per side 1,000 nodes and 1.25 MiB; 64 views per file; response within the existing 4 MiB `maxResponseBytes`; 32 MiB graph-response cache | Accept as starting values; revisit after the Stage 2 measurement |
| D4 | Font handling: verify and ship the Roboto notice, or substitute a font | Verify; substitute if provenance is unclear |
| D5 | One controlled editor-export comparison in Stage 2 (dev-only oracle, editor started on LoreHubTest by the owner) | Yes, once, in Stage 2 |
| D6 | Keep `scripts/graph-poc/` as isolated prototype code until Stage 3 replaces it | Keep |
| D7 | Data exposure (§5.8): (a) serve allowlisted views to every principal who can read the repository's report, community readers included, the same audience as `/blob`; or (b) narrower, for example no views for community-only readers, or unchanged nodes' defaults and comments withheld | (a) |
| D8 | Single versioned envelope (§5.4): views inside `files[i].graphViews`; no transport change; stored-report schema string kept at v1 with a section `version`. Semantic-only fallback for optional content. API directories passed to a supervised runner as `privateDirectories`. Runner switch `graphViews: false`. | Approve |
| D9 | Layout-only eligibility (§5.6): store views for graphs with only position/size changes, without changing semantic counts or status | Approve |
| D10 | Render cap `R` set from the Stage 3 direct measurement (§7), not the interpolated 300 | Approve |
