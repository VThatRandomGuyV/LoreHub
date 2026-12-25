// Development-only browser smoke checks and render timing for the graph viewer (Stage 3), over the
// rig in serve.ts. Not part of the test suite.
//
//   node --experimental-strip-types --no-warnings scripts/graph-viewer/serve.ts > serve.out &
//   CHROME=<path to chrome> node scripts/graph-viewer/check.mjs serve.out <out dir>
//
// Drives headless Chrome over the DevTools protocol (Node 22's global WebSocket). Checks: lazy
// loading, no CSP violations, drawn marks equal the route's, change rows centre the right side,
// rows that can't be located explain why, layout-only rows apart, state machines listed, read-only (drag, Delete, select
// all, copy, cut, paste, duplicate, undo, typing into a default), hostile strings inert, hidden pins
// not drawn, friendly names shown, state machine titles, node sizes as in Unreal. Then times one side at 100 to 1,000
// synthetic nodes and on the densest sample side: the median of three runs each.
// Writes results.json and screenshots to <out dir>; screenshots of sample assets stay there.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [rigOut, outDir] = process.argv.slice(2);
if (!rigOut || !outDir) throw new Error("usage: check.mjs <serve.ts output> <out dir>");
const rig = JSON.parse(readFileSync(rigOut, "utf8").split(/\r?\n/).find(l => l.startsWith("{")));
mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME ?? [
  "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(existsSync);
if (!CHROME) throw new Error("set CHROME to a Chrome binary");

const HOSTILE = [
  `<script>window.__lorehubPwned=1</script>`,
  `<img src=x onerror="window.__lorehubPwned=2">`,
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = { checks: [], timing: null };
let failures = 0;
function check(name, ok, detail = "") {
  results.checks.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// ── Chrome over CDP ───────────────────────────────────────────────────────

const profile = mkdtempSync(join(tmpdir(), "lorehub-graph-chrome-"));
const PORT = 9333;
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  "--window-size=1600,1200", "about:blank",
], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} ; setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500); };
process.on("exit", cleanup);

async function json(path, method = "GET") {
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch(`http://127.0.0.1:${PORT}${path}`, { method })).json(); } catch { await sleep(100); }
  }
  throw new Error("Chrome did not start");
}
const target = await json("/json/new?about:blank", "PUT");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
let nextId = 0;
const pending = new Map(), listeners = [];
ws.onmessage = m => {
  const msg = JSON.parse(m.data);
  if (msg.id !== undefined) {
    const p = pending.get(msg.id); pending.delete(msg.id);
    msg.error ? p.fail(new Error(`${msg.error.message}`)) : p.ok(msg.result);
  } else for (const l of listeners) l(msg);
};
const send = (method, params = {}) => new Promise((ok, fail) => { const id = ++nextId; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params })); });
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}
async function waitFor(expression, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(100);
  }
  return false;
}
const requests = [];
listeners.push(m => { if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url); });
await send("Page.enable");
await send("Network.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1200, deviceScaleFactor: 1, mobile: false });
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: "window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push([e.violatedDirective,e.blockedURI,e.sample,e.target&&e.target.tagName,e.target&&e.target.className,e.sourceFile+':'+e.lineNumber+':'+e.columnNumber].join(' ')));",
});
async function navigate(url) {
  await send("Page.navigate", { url });
  await waitFor("document.readyState === 'complete'");
}
async function shot(name) {
  const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(data, "base64"));
}
const mouse = (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, ...extra });
async function drag(x, y, dx, dy, button = "left") {
  const buttons = button === "left" ? 1 : 2;
  await mouse("mouseMoved", x, y);
  await mouse("mousePressed", x, y, { button, buttons, clickCount: 1 });
  for (let i = 1; i <= 8; i++) await mouse("mouseMoved", x + (dx * i) / 8, y + (dy * i) / 8, { button, buttons });
  await mouse("mouseReleased", x + dx, y + dy, { button, buttons: 0, clickCount: 1 });
}
async function key(key, code, vk, modifiers = 0) {
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, modifiers });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
}

// ── the API, as the page sees it ───────────────────────────────────────────

const REV = rig.revision.split("/").pop();
const api = `${rig.origin}/api/repos/local/smoke/revisions/${REV}/report`;
const lookup = await (await fetch(api, { headers: { host: new URL(rig.origin).host } })).json();
const generation = lookup.report.generation;
const getJson = async url => (await fetch(url)).json();
const indexOf = entry => getJson(`${api}/graphs?generation=${generation}&entry=${entry}`);
const viewOf = (entry, id) => getJson(`${api}/graphs/${id}?generation=${generation}&entry=${entry}`);
const pageOf = (entry, id) => `${rig.entries[entry].page}${id ? `&graph=${id}` : ""}`;
const byName = name => rig.entries.find(e => e.path.includes(name));

/** A listed side (a state machine): pages/Graph.tsx, NodeList. */
const LIST = `'ul[aria-label$="the graph\\'s nodes"]'`;
/** Waits until every drawn side finished (or failed); returns what each canvas drew. */
async function drawnState() {
  await waitFor(`(() => { const c = [...document.querySelectorAll('.lh-canvas')]; return document.querySelector('[role=alert]') || document.querySelector(${LIST})
    || (c.length > 0 && c.every(x => x.dataset.renderMs)); })()`, 60000);
  await sleep(150);
  return evaluate(`[...document.querySelectorAll(${LIST})].map(l => ({
    side: l.getAttribute('aria-label').startsWith('Before') ? 'before' : 'after', list: true, drawnNodes: l.children.length,
    nodes: [...l.children].map(li => ({ guid: li.dataset.lhGuid ?? null, mark: li.dataset.lhMark ?? null, title: li.firstChild.textContent, object: null })),
  })).concat([...document.querySelectorAll('.lh-canvas')].map(c => ({
    side: c.getAttribute('aria-label').startsWith('Before') ? 'before' : 'after',
    renderMs: Number(c.dataset.renderMs), drawnNodes: Number(c.dataset.drawnNodes), drawnLinks: Number(c.dataset.drawnLinks),
    markedWires: Number(c.dataset.markedWires), missingNodes: Number(c.dataset.missingNodes), missingWires: Number(c.dataset.missingWires),
    hiddenWires: Number(c.dataset.hiddenWires),
    nodes: [...c.querySelectorAll('ueb-node')].map(n => ({ guid: n.dataset.lhGuid ?? null, mark: n.getAttribute('data-lh-mark'), title: n.nodeDisplayName, object: n.entity.getObjectName() })),
  })))`);
}
const cspOk = async label => {
  const v = await evaluate("window.__csp");
  check(`${label}: no CSP violation`, v.length === 0, v.join("; ").slice(0, 300));
};

// ONLY=timing skips straight to the timing (section 7).
if (process.env.ONLY !== "timing") {

// ── 1. lazy loading ────────────────────────────────────────────────────────

await navigate(rig.revision);
await waitFor("document.body.innerText.includes('View graphs')");
const lazy = u => /\/assets\/(Graph|renderer)-/.test(u);
check("lazy: revision page fetched no graph viewer or renderer chunk", !requests.some(lazy), requests.filter(lazy).join(", "));
// A state machine is listed, not drawn: the viewer loads, the renderer doesn't.
const open = async name => {
  const start = requests.length;
  await evaluate(`[...document.querySelectorAll('a')].find(a => a.textContent.trim() === 'View graphs' && decodeURIComponent(a.href).includes('${name}')).click()`);
  await drawnState();
  return requests.slice(start);
};
const listedFetch = await open("ABP_ExpSM-StateMachine");
check("lazy: opening a listed state machine fetched the viewer, not the renderer", listedFetch.some(u => /\/assets\/Graph-/.test(u)) && !listedFetch.some(u => /\/assets\/renderer-/.test(u)),
  listedFetch.filter(lazy).map(u => u.replace(/.*\/assets\//, "")).join(", "));
await navigate(rig.revision);
await waitFor("document.body.innerText.includes('View graphs')");
const fetched = await open("BP_Exp-ChangeCall");
check("lazy: opening a drawn graph fetched the renderer", fetched.some(u => /\/assets\/renderer-/.test(u)),
  fetched.filter(lazy).map(u => u.replace(/.*\/assets\//, "")).join(", "));
await cspOk("revision → graph");
if (process.env.STOP_AFTER === "lazy") process.exit(failures ? 1 : 0);

// ── 2. marks, rows, layout, coverage: every sample view ───────────────────

const close = (a, b) => Math.abs(a - b) < 40;
const focusExpr = side => `(() => {
  const l = [...document.querySelectorAll(${LIST})].find(x => x.getAttribute('aria-label').startsWith('${side === "before" ? "Before" : "After"}'));
  if (l) { const f = [...l.children].find(li => li.classList.contains('bg-chg-soft')); return f ? { guid: f.dataset.lhGuid, dx: 0, dy: 0 } : null; }
  const c = [...document.querySelectorAll('.lh-canvas')].find(x => x.getAttribute('aria-label').startsWith('${side === "before" ? "Before" : "After"}'));
  const f = c?.querySelector('ueb-node.lh-focus'); if (!f) return null;
  const vp = c.querySelector('ueb-blueprint').template.viewportElement.getBoundingClientRect(), r = f.getBoundingClientRect();
  return { guid: f.dataset.lhGuid, dx: Math.round(r.left + r.width / 2 - vp.left - vp.width / 2), dy: Math.round(r.top + r.height / 2 - vp.top - vp.height / 2) };
})()`;

for (const e of rig.entries.filter(e => e.views > 0 && e.path.includes("/Samples/"))) {
  const index = await indexOf(e.entry);
  for (const g of index.views) {
    const view = await viewOf(e.entry, g.id);
    const name = `${e.path.replace(/.*\//, "").replace(".uasset", "")} › ${g.label ?? g.name}`;
    await navigate(pageOf(e.entry, g.id));
    const drawn = await drawnState();
    // Marks drawn equal the route's for every drawn node; every marked stored node drawn is marked.
    let bad = [];
    for (const d of drawn) {
      const marks = new Map(view.marks[d.side].nodes);
      for (const n of d.nodes) if (n.guid && (marks.get(n.guid) ?? null) !== n.mark) bad.push(`${d.side} ${n.guid}: ${n.mark} vs ${marks.get(n.guid)}`);
      const storedNodes = view[d.side].nodes.length;
      if (storedNodes <= 300 && d.drawnNodes !== storedNodes) bad.push(`${d.side}: drew ${d.drawnNodes} of ${storedNodes}`);
      if (!d.list && d.markedWires !== view.marks[d.side].wires.length) bad.push(`${d.side}: ${d.markedWires} wires marked, route ${view.marks[d.side].wires.length}`);
      // F119: the mount's own check against what it was asked to draw.
      if (!d.list && (d.missingNodes !== 0 || d.missingWires !== 0)) bad.push(`${d.side}: mount reports ${d.missingNodes} nodes, ${d.missingWires} marked wires not drawn`);
    }
    check(`marks: ${name}`, bad.length === 0, bad.slice(0, 4).join("; ") || drawn.map(d => `${d.side} ${d.drawnNodes} nodes, ${d.nodes.filter(n => n.mark).length} marked, ${d.markedWires} wires`).join(" | "));

    // Coverage text matches the route's counts.
    const text = await evaluate("document.querySelector('section[aria-labelledby=graph-title]').innerText");
    const cov = ["before", "after"].filter(s => view[s]).map(s => view[s].coverage);
    check(`coverage: ${name}`, cov.every(c => text.includes(c.mode === "focused" ? `Showing ${c.nodes.stored} of ${c.nodes.total} nodes` : `All ${c.nodes.total} node`)
      && (c.links.outside === 0 || text.includes(`${c.links.outside} connection`)) && (c.changed.total === 0 || text.includes(`${c.changed.stored} of ${c.changed.total} changed`))),
      cov.map(c => `${c.mode} ${c.nodes.stored}/${c.nodes.total}, outside ${c.links.outside}`).join(" | "));

    // Rows: each navigable row centres its target on the drawn sides.
    const rows = await evaluate("[...document.querySelectorAll('section[aria-labelledby=graph-changes] > ul')[0]?.querySelectorAll('button') ?? []].length");
    const rowBad = [];
    for (let i = 0; i < rows; i++) {
      const ev = view.events[i];
      await evaluate(`document.querySelectorAll('section[aria-labelledby=graph-changes] > ul')[0].querySelectorAll('button')[${i}].click()`);
      const sides = drawn.map(d => d.side).filter(s => ev.target[s]);
      if (sides.length === 0 && !["before", "after"].some(s => ev.target[s])) {
        const ok = await waitFor("!!document.querySelector('section[aria-labelledby=graph-changes] [role=status]')", 2000);
        if (!ok) rowBad.push(`row ${i} (${ev.located}): no explanation`);
        continue;
      }
      await sleep(250);
      const want = sides.length ? sides : ["before", "after"].filter(s => ev.target[s]).slice(0, 1);
      for (const s of want) {
        await waitFor(`(${focusExpr(s)})?.guid === '${ev.target[s]}'`, 5000);
        const f = await evaluate(focusExpr(s));
        if (!f || f.guid !== ev.target[s] || !close(f.dx, 0) || !close(f.dy, 0)) rowBad.push(`row ${i} ${ev.op} ${s}: ${JSON.stringify(f)} want ${ev.target[s]}`);
      }
    }
    const rewired = view.events.filter(ev => ev.op === "rewired").length;
    check(`rows: ${name}`, rowBad.length === 0, rowBad.slice(0, 4).join("; ") || `${rows} rows${rewired ? `, ${rewired} rewired (before end checked)` : ""}, ${view.events.filter(e => !e.target.before && !e.target.after).length} explained`);

    // Layout-only changes are listed apart, never as events.
    const moved = view.graph.layout.moved.length + view.graph.layout.resized.length;
    if (moved) {
      const t = await evaluate("document.querySelector('section[aria-labelledby=graph-changes]').innerText");
      check(`layout group: ${name}`, t.includes("Layout only (not counted as changes)") && !view.events.some(ev => /moved/i.test(ev.op)), `${moved} layout rows`);
    }
    await cspOk(name);
  }
}

// ── 3. state machines: listed, titles readable ─────────────────────────────

for (const e of rig.entries.filter(e => e.path.includes("/ABP_"))) {
  const index = await indexOf(e.entry);
  for (const g of index.views.filter(v => v.kind === "state_machine")) {
    await navigate(pageOf(e.entry, g.id));
    const drawn = await drawnState();
    const titles = drawn.flatMap(d => d.nodes.map(n => n.title));
    check(`state machine: ${e.path.replace(/.*\//, "")} › ${g.name}`, drawn.length > 0 && drawn.every(d => d.list) && titles.every(t => t && !/lore\s*hub\s*node/i.test(t)),
      `listed: ${drawn.map(d => `${d.side} ${d.drawnNodes}`).join(", ")}; titles: ${[...new Set(titles)].join(", ").slice(0, 200)}`);
    await shot(`state-machine-${e.entry}-${g.name.replace(/\W/g, "")}`);
  }
}

// ── 4. read-only ───────────────────────────────────────────────────────────

{
  const e = byName("BP_Exp-ChangeCall");
  await navigate(pageOf(e.entry));
  await drawnState();
  const C = "[...document.querySelectorAll('.lh-canvas')].find(x => x.getAttribute('aria-label').startsWith('After'))";
  const state = () => evaluate(`(() => { const c = ${C}, bp = c.querySelector('ueb-blueprint');
    return { nodes: [...c.querySelectorAll('ueb-node')].map(n => [n.dataset.lhGuid, n.locationX, n.locationY, n.getAttribute('data-selected')]),
      links: c.querySelectorAll('ueb-link').length, zoom: bp.zoom, scroll: [bp.scrollX, bp.scrollY], translate: [bp.translateX, bp.translateY],
      defaults: [...c.querySelectorAll('ueb-pin')].map(p => String(p.entity.DefaultValue ?? '')), text: c.innerText }; })()`);
  const nodeAt = await evaluate(`(() => { const r = ${C}.querySelector('ueb-node').getBoundingClientRect(); return [r.left + r.width / 2, r.top + 12]; })()`);
  const s0 = await state();
  await drag(nodeAt[0], nodeAt[1], 140, 90);
  const s1 = await state();
  const same = (a, b) => JSON.stringify(a.nodes) === JSON.stringify(b.nodes) && a.links === b.links && JSON.stringify(a.defaults) === JSON.stringify(b.defaults);
  check("read-only: dragging a node moves no node (the drag pans)", same(s0, s1), `pan ${JSON.stringify(s0.translate)} → ${JSON.stringify(s1.translate)}`);
  check("read-only: drag still pans", JSON.stringify(s0.translate) !== JSON.stringify(s1.translate) || JSON.stringify(s0.scroll) !== JSON.stringify(s1.scroll));
  await mouse("mouseWheel", nodeAt[0], nodeAt[1], { deltaX: 0, deltaY: 240 });
  await sleep(200);
  const s2 = await state();
  check("read-only: wheel still zooms (out; the renderer zooms in no further than 1:1)", s2.zoom !== s1.zoom, `zoom ${s1.zoom} → ${s2.zoom}`);
  // Click a node, then every editing key.
  const at = await evaluate(`(() => { const r = ${C}.querySelector('ueb-node').getBoundingClientRect(); return [r.left + r.width / 2, r.top + 12]; })()`);
  await mouse("mousePressed", at[0], at[1], { button: "left", buttons: 1, clickCount: 1 });
  await mouse("mouseReleased", at[0], at[1], { button: "left", buttons: 0, clickCount: 1 });
  for (const [k, code, vk, mod] of [["Delete", "Delete", 46, 0], ["Backspace", "Backspace", 8, 0], ["a", "KeyA", 65, 2], ["c", "KeyC", 67, 2], ["x", "KeyX", 88, 2],
    ["v", "KeyV", 86, 2], ["d", "KeyD", 68, 2], ["z", "KeyZ", 90, 2], ["y", "KeyY", 89, 2], ["Delete", "Delete", 46, 0]]) await key(k, code, vk, mod);
  // A paste event carrying a node, as the clipboard would.
  await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text', 'Begin Object Class=/Script/BlueprintGraph.K2Node_CallFunction Name="Pasted"\\nEnd Object\\n');
    for (const t of [document, document.body, ${C}.querySelector('ueb-blueprint')]) t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true })); })()`);
  // Typing into a default value: click a pin's input and type.
  const input = await evaluate(`(() => { const i = ${C}.querySelector('ueb-input, [contenteditable]'); if (!i) return null; const r = i.getBoundingClientRect(); return [r.left + 4, r.top + r.height / 2]; })()`);
  if (input) {
    await mouse("mousePressed", input[0], input[1], { button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", input[0], input[1], { button: "left", buttons: 0, clickCount: 1 });
  }
  await evaluate(`(() => { const i = ${C}.querySelector('ueb-input, [contenteditable]'); i?.focus(); })()`);
  await send("Input.insertText", { text: "zzz" });
  await sleep(300);
  const s3 = await state();
  const moved = s3.nodes.map(n => [n[0], n[1], n[2]]), was = s2.nodes.map(n => [n[0], n[1], n[2]]);
  check("read-only: Delete, Ctrl+A/C/X/V/D/Z/Y, paste, typing change nothing",
    JSON.stringify(moved) === JSON.stringify(was) && s3.links === s2.links && JSON.stringify(s3.defaults) === JSON.stringify(s2.defaults) && !s3.text.includes("zzz"),
    `nodes ${s2.nodes.length} → ${s3.nodes.length}, links ${s2.links} → ${s3.links}, input found: ${!!input}`);
  check("read-only: nothing selectable", s3.nodes.every(n => n[3] !== "true" && n[3] !== ""), JSON.stringify(s3.nodes.map(n => n[3])));
  await cspOk("read-only");
}

// ── 5. hostile strings, hidden pins, friendly names ───────────────────────

{
  const e = byName("BP_0Hostile");
  const index = await indexOf(e.entry);
  const view = await viewOf(e.entry, index.views[0].id);
  await navigate(pageOf(e.entry));
  const drawn = await drawnState();
  const page = await evaluate(`({ pwned: window.__lorehubPwned ?? null,
    injected: document.querySelectorAll('main script, ueb-blueprint script, ueb-blueprint img, ueb-blueprint b, img[src="x"]').length,
    text: document.body.innerText,
    pins: [...document.querySelectorAll('.lh-canvas')].map(c => [...c.querySelectorAll('ueb-pin')].map(p => ({ name: String(p.entity.PinName), shown: p.getClientRects().length > 0, text: p.innerText }))) })`);
  check("hostile: no script ran", page.pwned === null, String(page.pwned));
  check("hostile: no element made from asset text", page.injected === 0, `${page.injected}`);
  check("hostile: every stored node drawn, none injected", drawn.every(d => d.drawnNodes === view[d.side].nodes.length && d.nodes.every(n => /^LoreHubNode_\d+$/.test(n.object))),
    drawn.map(d => `${d.side} ${d.drawnNodes}/${view[d.side].nodes.length}`).join(", "));
  check("hostile: title and comment shown as literal text", page.text.includes(HOSTILE[0]) && page.text.includes(HOSTILE[1]));
  const pins = page.pins.flat();
  check("hidden pin not drawn", !pins.some(p => p.name === "self" && p.shown), JSON.stringify(pins.filter(p => p.name === "self")));
  check("friendly name shown for its pin", pins.some(p => p.text.includes(HOSTILE[0])), JSON.stringify(pins.filter(p => p.name.startsWith('"')).map(p => p.text)).slice(0, 200));
  await shot("hostile");
  await cspOk("hostile");
}

// ── 6a. F117: a change's ends on both sides, one side drawn, beyond the first R ──

{
  const e = byName("BP_0Rewire");
  const index = await indexOf(e.entry);
  const view = await viewOf(e.entry, index.views[0].id);
  const rewires = view.events.map((ev, i) => ({ ev, i })).filter(x => x.ev.op === "rewired");
  const rank = (s, g) => view[s].nodes.findIndex(n => n.id === g);
  const beyond = rewires.every(({ ev }) => rank("before", ev.target.before) >= 400 && rank("after", ev.target.after) >= 400);
  check("F117 fixture: two rewires whose ends are beyond the first 400 on both sides", rewires.length === 2 && beyond,
    rewires.map(({ ev }) => `before #${rank("before", ev.target.before)}, after #${rank("after", ev.target.after)}`).join("; "));
  await navigate(pageOf(e.entry));
  await drawnState();
  const toggle = side => evaluate(`[...document.querySelectorAll('[aria-label="Side shown"] button')].find(b => b.textContent.trim() === '${side === "before" ? "Before" : "After"}').click()`);
  const row = i => evaluate(`document.querySelectorAll('section[aria-labelledby=graph-changes] > ul')[0].querySelectorAll('button')[${i}].click()`);
  const shownSide = () => evaluate(`[...document.querySelectorAll('.lh-canvas')].map(c => c.getAttribute('aria-label').startsWith('Before') ? 'before' : 'after')`);
  const at = async (side, guid) => {
    await waitFor(`(f => f?.guid === '${guid}' && Math.abs(f.dx) < 40 && Math.abs(f.dy) < 40)(${focusExpr(side)})`, 30000);
    const f = await evaluate(focusExpr(side));
    const text = await evaluate("document.querySelector('section[aria-labelledby=graph-title]').innerText");
    return { ok: f?.guid === guid && close(f.dx, 0) && close(f.dy, 0) && text.includes("Focused on this change"), f, sides: await shownSide() };
  };
  const steps = [];
  for (const { ev, i } of [rewires[1], rewires[0]]) {
    await row(i);
    steps.push([`row ${i} on after`, await at("after", ev.target.after)]);
    await toggle("before");
    steps.push([`row ${i} toggled to before`, await at("before", ev.target.before)]);
    await toggle("after");
    steps.push([`row ${i} toggled back to after`, await at("after", ev.target.after)]);
  }
  // From the before side: a row keeps the side and centres its before end.
  await toggle("before");
  await row(rewires[1].i);
  steps.push([`row ${rewires[1].i} clicked on before`, await at("before", rewires[1].ev.target.before)]);
  const bad = steps.filter(([, r]) => !r.ok);
  check("F117: rows and the side toggle centre each side's own end of the selected rewire, focused windows beyond R", bad.length === 0,
    bad.map(([n, r]) => `${n}: ${JSON.stringify(r.f)} ${r.sides}`).join("; ") || `${steps.length} steps`);
  await cspOk("F117");
}

// ── 6b. F118: saved relative positions kept (no per-node grid snapping) ───

{
  const e = byName("BP_0OffGrid");
  const index = await indexOf(e.entry);
  const view = await viewOf(e.entry, index.views[0].id);
  await navigate(pageOf(e.entry));
  await drawnState();
  const drawnPos = await evaluate(`[...document.querySelectorAll('.lh-canvas')].map(c => ({
    side: c.getAttribute('aria-label').startsWith('Before') ? 'before' : 'after',
    nodes: [...c.querySelectorAll('ueb-node')].map(n => [n.dataset.lhGuid, n.locationX, n.locationY]) }))`);
  const bad = [];
  for (const d of drawnPos) {
    const stored = new Map(view[d.side].nodes.map(n => [n.id, n.pos]));
    const [g0, x0, y0] = d.nodes[0];
    const [sx0, sy0] = stored.get(g0);
    for (const [g, x, y] of d.nodes) {
      const [sx, sy] = stored.get(g);
      if (x - x0 !== sx - sx0 || y - y0 !== sy - sy0) bad.push(`${d.side} ${g}: drawn offset ${x - x0},${y - y0}, stored ${sx - sx0},${sy - sy0}`);
    }
    if (new Set(d.nodes.map(n => `${n[1]},${n[2]}`)).size !== d.nodes.length) bad.push(`${d.side}: positions merged`);
  }
  check("F118: off-grid saved positions keep their relative offsets (uniform translation only)", bad.length === 0 && drawnPos.length === 2,
    bad.slice(0, 4).join("; ") || drawnPos.map(d => `${d.side}: ${d.nodes.length} nodes`).join(", "));
}

// ── 6c. node sizes and names as in the Unreal editor ──────────────────────

{
  await navigate(pageOf(byName("BP_0Sizes").entry));
  await drawnState();
  const drawn = await evaluate(`[...document.querySelectorAll('.lh-canvas')].at(-1).querySelectorAll('ueb-node').values().map(n => {
    const top = n.getBoundingClientRect();
    return [n.dataset.lhGuid.slice(8, 17).replace(/^-0*/, ""), { h: Math.round(top.height), title: n.querySelector('.ueb-node-name-text')?.textContent.trim() ?? "",
      pins: [...n.querySelectorAll('ueb-pin')].map(p => p.querySelector('.ueb-pin-name')?.textContent.trim() ?? ""),
      at: [...n.querySelectorAll('.ueb-pin-icon')].map(i => { const r = i.getBoundingClientRect(); return Math.round(r.top + r.height / 2 - top.top); }) }];
  }).toArray()`);
  const by = Object.fromEntries(drawn);
  // Height and the pins' centres, measured in Unreal 5.8 for the same kinds of node.
  const want = [
    ["1", "a call with a value and a checkbox", 131, [43, 77, 111, 43]], ["2", "a variable", 38, [19]], ["3", "an enum comparison", 60, [17, 44, 30]],
    ["5", "an array's length", 76, [38, 38]], ["6", "a split struct", 68, [19, 49]],
  ];
  const bad = want.flatMap(([n, what, h, at]) => {
    const d = by[n];
    const ok = d && Math.abs(d.h - h) <= 1 && d.at.length === at.length && at.every(y => d.at.some(z => Math.abs(z - y) <= 1));
    return ok ? [] : [`${what}: ${JSON.stringify(d)}, in Unreal ${h} high with pins at ${at}`];
  });
  check("sizes: nodes are as high as in Unreal, with the pins at the same height", bad.length === 0, bad.join("; ") || want.map(([, what, h]) => `${what} ${h}`).join(", "));
  check("names: compact nodes have Unreal's title, a split struct's fields no GUID", by["3"]?.title === "==" && by["5"]?.title === "LENGTH" && by["6"]?.pins.join() === "Quest Reward,Quest Place",
    JSON.stringify([by["3"]?.title, by["5"]?.title, by["6"]?.pins]));
}

// ── 6. render cap: side by side within R, else one side, the first R ─────

{
  const small = byName("BP_Chain0100"), big = byName("BP_Chain0600");
  await navigate(pageOf(small.entry));
  const a = await drawnState();
  check("cap: 100 + 100 nodes drawn side by side", a.length === 2 && a.every(d => d.drawnNodes === 100), a.map(d => `${d.side} ${d.drawnNodes}`).join(", "));
  await navigate(pageOf(big.entry));
  const b = await drawnState();
  const text = await evaluate("document.querySelector('section[aria-labelledby=graph-title]').innerText");
  check("cap: 600 nodes: one side, the first 400, with a toggle", b.length === 1 && b[0].side === "after" && b[0].drawnNodes === 400
    && text.includes("Drawing the first 400 of 600 stored nodes") && text.includes("one side is drawn at a time"), b.map(d => `${d.side} ${d.drawnNodes}`).join(", "));
  await cspOk("cap");
}

}

// ── 7. render timing: one side, median of three ───────────────────────────

// NO_TIMING=1 skips it.
if (!process.env.NO_TIMING) {
  const chain = byName("BP_Chain0100");
  await navigate(pageOf(chain.entry));
  await drawnState();
  const candidates = [];
  for (const e of rig.entries.filter(e => e.views > 0)) {
    const index = await indexOf(e.entry);
    for (const g of index.views) {
      const v = await viewOf(e.entry, g.id);
      for (const s of ["before", "after"]) if (v[s]) candidates.push({ entry: e, id: g.id, side: s, nodes: v[s].nodes.length, synthetic: e.path.includes("/Synthetic/") });
    }
  }
  const densest = candidates.filter(c => !c.synthetic).sort((a, b) => b.nodes - a.nodes)[0];
  const runs = [...[100, 200, 300, 400, 600, 1000].map(n => ({ label: `synthetic ${n}`, c: candidates.find(c => c.entry.path.includes(`BP_Chain${String(n).padStart(4, "0")}`) && c.side === "after") })),
    { label: `densest sample (${densest.nodes} nodes)`, c: densest }];
  const timing = [];
  for (const { label, c } of runs) {
    if (!c) { console.log(`time ${label}: no stored view in this report (budget); skipped`); continue; }
    const ms = await evaluate(`(async () => {
      const url = performance.getEntriesByType('resource').map(r => r.name).find(n => /\\/assets\\/renderer-[^/]*\\.js$/.test(n));
      const { mountSide } = await import(url);
      const view = await (await fetch('${api}/graphs/${c.id}?generation=${generation}&entry=${c.entry.entry}')).json();
      const side = view['${c.side}'];
      const times = [], mounts = [];
      for (let run = 0; run < 3; run++) {
        const host = document.createElement('div');
        host.className = 'lh-canvas'; host.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:520px;z-index:99';
        document.body.append(host);
        const t0 = performance.now();
        const m = await mountSide(host, side, side.nodes.map((_, i) => i), { nodes: new Map(view.marks['${c.side}'].nodes), wires: new Map() });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        times.push(performance.now() - t0); mounts.push(m.renderMs);
        if (m.drawn.nodes !== side.nodes.length) throw new Error('drew ' + m.drawn.nodes + ' of ' + side.nodes.length);
        m.destroy(); host.remove();
        await new Promise(r => setTimeout(r, 200));
      }
      return { nodes: side.nodes.length, times, mounts };
    })()`);
    const med = a => [...a].sort((x, y) => x - y)[1];
    timing.push({ label, nodes: ms.nodes, medianMs: Math.round(med(ms.times)), runsMs: ms.times.map(Math.round), mountMedianMs: Math.round(med(ms.mounts)) });
    console.log(`time ${label}: ${ms.nodes} nodes, median ${Math.round(med(ms.times))} ms (${ms.times.map(Math.round).join(", ")})`);
  }
  results.timing = timing;
}

writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
console.log(`${results.checks.length - failures} of ${results.checks.length} checks passed`);
ws.close();
process.exit(failures ? 1 : 0);
