/**
 * Feasibility prototype (not production code): writes a before/after review page for one
 * graph, rendered by ueblueprint (https://github.com/barsdeveloper/ueblueprint, MIT), which
 * the page imports from `--renderer` (a URL to its dist/ueblueprint.js; not part of LoreHub).
 *
 *   node --experimental-strip-types scripts/graph-poc/page.ts <before.snapshot.json> <after.snapshot.json>
 *        <diff.json> <graph name> <out dir> --renderer <url>
 *
 * Inputs are `lorehub-diff snapshot` and `lorehub-diff --json` outputs. Writes data.json and
 * index.html into <out dir>.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Snapshot } from "../../packages/uasset-diff/src/snapshot.ts";
import { graphToT3D } from "./t3d.ts";
import { buildOverlay } from "./overlay.ts";

const [beforePath, afterPath, diffPath, graphName, outDir] = process.argv.slice(2);
const renderer = process.argv[process.argv.indexOf("--renderer") + 1];
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const before: Snapshot = read(beforePath), after: Snapshot = read(afterPath);
const diff = read(diffPath);

const pick = (s: Snapshot) => s.blueprint?.graphs.find(g => g.name === graphName || g.label === graphName);
const gb = pick(before), ga = pick(after);
if (!gb && !ga) throw new Error(`no graph ${graphName}`);
const started = performance.now();
const t3dBefore = gb ? graphToT3D(before, gb) : "", t3dAfter = ga ? graphToT3D(after, ga) : "";
const overlay = buildOverlay(diff.changes, gb, ga);
const adaptMs = performance.now() - started;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "data.json"), JSON.stringify({
  graph: graphName, adaptMs,
  before: { t3d: t3dBefore, nodes: gb?.nodes.length ?? 0, overlay: overlay.before },
  after: { t3d: t3dAfter, nodes: ga?.nodes.length ?? 0, overlay: overlay.after },
  list: overlay.list,
}));
writeFileSync(join(outDir, "index.html"), `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>loading</title>
<link rel="stylesheet" href="${renderer.replace(/ueblueprint\.js$/, "css/ueb-style.min.css")}">
<style>
 body { margin: 0; font: 13px system-ui, sans-serif; background: #0d1117; color: #e6edf3; }
 #list { margin: 0; padding: 6px 10px; list-style: none; border-bottom: 1px solid #30363d; }
 #list li { cursor: pointer; padding: 2px 4px; } #list li:hover { background: #161b22; }
 #list li::before { content: attr(data-mark); display: inline-block; width: 70px; color: #8b949e; }
 .sides { display: flex; gap: 4px; } .side { flex: 1; min-width: 0; }
 .side h3 { margin: 4px 8px; font-size: 13px; }
 ueb-blueprint { --ueb-height: 560px; }
 /* read-only: nodes, pins and links take no pointer input; the grid still pans and zooms */
 ueb-blueprint.lh-readonly ueb-node, ueb-blueprint.lh-readonly ueb-link { pointer-events: none; }
 ueb-node[data-lh] .ueb-node-border { outline: 3px solid var(--lh); outline-offset: 3px; }
 ueb-node[data-lh=added] { --lh: #3fb950; } ueb-node[data-lh=removed] { --lh: #f85149; }
 ueb-node[data-lh=modified] { --lh: #d29922; } ueb-node[data-lh=rewired] { --lh: #a371f7; }
 ueb-node[data-lh=moved] .ueb-node-border { outline: 2px dashed #8b949e; }
 ueb-link[data-lh] .ueb-link-path { stroke: var(--lh) !important; stroke-width: 5px !important; }
 ueb-link[data-lh=added] { --lh: #3fb950; } ueb-link[data-lh=removed] { --lh: #f85149; }
 ueb-node.lh-focus .ueb-node-border { box-shadow: 0 0 0 8px rgba(56,139,253,.6); }
 /* ?contain: layout containment, so a node measuring itself does not re-lay out the others */
 body.lh-contain ueb-node, body.lh-contain ueb-link { contain: layout style; }
</style></head><body>
<ul id="list"></ul>
<div class="sides">
 <div class="side"><h3>Before</h3><div id="before"></div></div>
 <div class="side"><h3>After</h3><div id="after"></div></div>
</div>
<script>
const fail = e => { const pre = document.createElement("pre"); pre.id = "result"; pre.textContent = "ERROR " + (e?.stack ?? e); document.body.append(pre); };
addEventListener("error", e => fail(e.error ?? e.message));
addEventListener("unhandledrejection", e => fail(e.reason));
</script>
<script type="module">
import { Blueprint, NodeElement } from "${renderer}";
// ?batch: measure node sizes once per frame for all nodes instead of one forced layout per node.
if (new URLSearchParams(location.search).has("batch")) {
  let proto = NodeElement.prototype;
  while (proto && !Object.hasOwn(proto, "computeSizes")) proto = Object.getPrototypeOf(proto);
  const measure = proto.computeSizes, queue = new Set();
  proto.computeSizes = function () {
    if (!queue.size) requestAnimationFrame(() => { const q = [...queue]; queue.clear(); q.forEach(e => measure.call(e)); });
    queue.add(this);
  };
}
if (new URLSearchParams(location.search).has("contain")) document.body.classList.add("lh-contain");
const data = await (await fetch("data.json")).json();
const t0 = performance.now();
const views = {};
async function mount(side) {
  const host = document.getElementById(side);
  // The element sets attributes in its constructor, so it must come from parsed HTML.
  const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  host.innerHTML = '<ueb-blueprint class="lh-readonly"><template>' + esc(data[side].t3d) + "</template></ueb-blueprint>";
  const bp = host.querySelector("ueb-blueprint");
  // wait for the pasted nodes and their pins/links to render
  for (let i = 0; i < 400 && bp.getNodes().length < data[side].nodes; i++) await new Promise(r => setTimeout(r, 5));
  await Promise.all(bp.getNodes().map(n => n.updateComplete));
  await Promise.all(bp.getLinks().map(l => l.updateComplete));
  const byGuid = new Map(bp.getNodes().map(n => [String(n.entity.NodeGuid), n]));
  for (const [id, mark] of Object.entries(data[side].overlay.nodes)) {
    byGuid.get(id.replace(/-/g, "").toUpperCase())?.setAttribute("data-lh", mark);
  }
  const key = (g, p) => g.replace(/-/g, "").toUpperCase() + "/" + p;
  const changed = new Map(data[side].overlay.links.flatMap(l =>
    [[key(l.from, l.fromPin) + ">" + key(l.to, l.toPin), l.mark], [key(l.to, l.toPin) + ">" + key(l.from, l.fromPin), l.mark]]));
  for (const link of bp.getLinks()) {
    const end = p => String(p.nodeElement.entity.NodeGuid) + "/" + String(p.entity.PinName);
    const mark = changed.get(end(link.origin) + ">" + end(link.target));
    if (mark) link.setAttribute("data-lh", mark);
  }
  views[side] = { bp, byGuid };
}
// ?only=after: mount one side (timing a single view)
const only = new URLSearchParams(location.search).get("only");
await Promise.all(["before", "after"].filter(s => !only || s === only).map(mount));
const renderMs = performance.now() - t0;

/** Center a node in its view; the same node (same GUID) in the other view too. */
async function focusNode(side, id) {
  const v = views[side]; const n = v?.byGuid.get(id.replace(/-/g, "").toUpperCase());
  if (!n) return false;
  v.bp.querySelectorAll(".lh-focus").forEach(e => e.classList.remove("lh-focus"));
  n.classList.add("lh-focus");
  // The grid may expand while scrolling (seamlessExpand), so correct until centered.
  for (let i = 0; i < 4; i++) {
    const vp = v.bp.template.viewportElement.getBoundingClientRect(), r = n.getBoundingClientRect();
    const dx = r.left + r.width / 2 - (vp.left + vp.width / 2), dy = r.top + r.height / 2 - (vp.top + vp.height / 2);
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return true;
    v.bp.scrollDelta(dx, dy);
    await v.bp.updateComplete;
  }
  return true;
}
window.focusNode = focusNode;
const list = document.getElementById("list");
for (const item of data.list) {
  const li = document.createElement("li");
  li.dataset.mark = item.mark; li.textContent = item.text;
  li.onclick = () => { if (item.before) focusNode("before", item.before); if (item.after) focusNode("after", item.after); };
  list.append(li);
}
// Open each side at its first semantic change (layout-only moves come last).
const first = side => data.list.find(i => i.mark !== "moved" && i[side])?.[side];
if (views.before && first("before")) await focusNode("before", first("before"));
if (views.after && first("after")) await focusNode("after", first("after"));
const count = side => views[side] && { nodes: views[side].bp.getNodes().length, links: views[side].bp.getLinks().length, marked: document.querySelectorAll("#" + side + " [data-lh]").length };
const result = {
  adaptMs: +data.adaptMs.toFixed(1), renderMs: +renderMs.toFixed(1), before: count("before"), after: count("after"),
  titles: views.after?.bp.getNodes().map(n => n.nodeDisplayName),
};
document.title = "done";
const pre = document.createElement("pre"); pre.id = "result"; pre.textContent = JSON.stringify(result); document.body.append(pre);
</script></body></html>
`);
console.log(JSON.stringify({ adaptMs, list: overlay.list.length }));
