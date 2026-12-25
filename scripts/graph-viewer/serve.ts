/**
 * Development-only smoke rig for the Blueprint graph viewer (Stage 3; docs/web-app.md, "Graph
 * views"). Not imported by any package and not part of the test suite.
 *
 *   npm run web:build
 *   node --experimental-strip-types --no-warnings scripts/graph-viewer/serve.ts [--port 4317] [--samples samples]
 *
 * Runs the real LoreHub API (buildServer, development access, loopback only) serving the built web
 * app under its real Content-Security-Policy, over a temporary report store holding one
 * processor-version-3 report. Its entries:
 * - one per Blueprint sample pair `<name>-Before.uasset` / `<name>-After.uasset` in --samples (the
 *   gitignored samples folder; nothing from it is committed), run through the uasset handler and
 *   the report generator's own steps (storedCommitReport, attachGraphViews), as a real run stores
 *   them;
 * - synthetic, original graphs: hostile strings, rewires beyond the render cap (F117), off-grid
 *   positions (F118), node kinds with known sizes in Unreal, and chains of 100 to 1,000 nodes for
 *   render timing.
 * Lore is faked: repository "smoke" on server "local", one revision whose changes are those entries.
 * Prints the revision page's URL and each entry's graph page URL as JSON, then serves until killed.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CommitReport, FileReport, HandlerOutput } from "../../packages/core/src/index.ts";
import { PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, type StoredReport } from "../../packages/report-store/src/index.ts";
import { serverKey } from "../../packages/lore-client/src/index.ts";
import { uassetHandler } from "../../packages/uasset-diff/src/handler.ts";
import { compareSnapshots, formatText } from "../../packages/uasset-diff/src/files.ts";
import { buildGraphViews } from "../../packages/uasset-diff/src/graph-views.ts";
import type { Graph, GraphNode, GraphPin, Snapshot } from "../../packages/uasset-diff/src/snapshot.ts";
import { attachGraphViews } from "../../apps/cli/src/report/graph-section.ts";
import { storedCommitReport } from "../../apps/cli/src/report/sanitize.ts";
import { Access } from "../../apps/api/src/access.ts";
import { ReportService } from "../../apps/api/src/reports.ts";
import { buildServer, type RepositoryBrowser } from "../../apps/api/src/server.ts";
import { loadWebApp } from "../../apps/api/src/web.ts";

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1]! : fallback; };
const PORT = Number(arg("--port", "4317"));
const SAMPLES = resolve(arg("--samples", "samples"));
const SERVERS = [{ id: "local", label: "Smoke", url: "lore://smoke.invalid:1" }];
const ID = "5e0e5e0e5e0e5e0e5e0e5e0e5e0e5e0e";
const REV = "a".repeat(64), BASE = "b".repeat(64);
const GENERATION = "0123456789abcdef0123456789abcdef";

// ── synthetic graphs (original; nothing from an asset) ─────────────────────

const hex = (n: number, tag: string) => `${tag.repeat(8)}-${n.toString(16).toUpperCase().padStart(8, "0")}-00000000-00000000`;
const typeOf = (category: string) => ({ category, subCategory: "None", subCategoryObject: "None", container: 0, isReference: false, isConst: false });
const pin = (node: number, k: number, name: string, direction: "in" | "out", category: string, extra: Partial<GraphPin> = {}): GraphPin =>
  ({ id: hex(node * 8 + k, "B"), name, direction, type: category, pinType: typeOf(category), defaultValue: "", links: [], linkedPins: [], ...extra });
function link(a: GraphNode, from: string, b: GraphNode, to: string) {
  const o = a.pins.find(p => p.name === from)!, i = b.pins.find(p => p.name === to)!;
  o.links.push(`${b.id}/${to}`); o.linkedPins!.push({ node: b.id, pinId: i.id! });
  i.links.push(`${a.id}/${from}`); i.linkedPins!.push({ node: a.id, pinId: o.id! });
}
/** A Print String-like call node, as in scripts/graph-poc/synth.mjs. */
const call = (n: number, x: number, y: number, title = "PrintString", extra: Partial<GraphNode> = {}): GraphNode => ({
  id: hex(n, "A"), path: `BP_Synth.EventGraph.K2Node_CallFunction_${n}`, class: "K2Node_CallFunction", classPath: "/Script/BlueprintGraph.K2Node_CallFunction",
  title, pos: [x, y], comment: "", enabled: true,
  props: { FunctionReference: { MemberParent: "/Script/Engine.KismetSystemLibrary", MemberName: "PrintString" } },
  pins: [
    pin(n, 1, "execute", "in", "exec"), pin(n, 2, "then", "out", "exec"),
    pin(n, 3, "InString", "in", "string", { defaultValue: `Hello ${n}` }), pin(n, 4, "bPrintToScreen", "in", "bool", { defaultValue: "true" }),
    pin(n, 5, "self", "in", "object", { friendlyName: "Target", flags: { hidden: true, notConnectable: false, advanced: false, orphaned: false } }),
  ],
  ...extra,
});
const snapshot = (graphs: Graph[]): Snapshot => ({
  asset: { path: "/Game/Synth/BP_Synth", class: "Blueprint", engine: "synthetic" },
  blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs, defaults: {} },
  errors: [], warnings: [],
} as unknown as Snapshot);

/** Timing graphs as in scripts/graph-poc/synth.mjs: `count` nodes, pairs of a Print String-like
 * call and a variable getter feeding it, exec-chained in a grid. After: the first pair's default
 * changed, one pair removed, one added. */
function chainPair(count: number): [Snapshot, Snapshot] {
  const make = (ids: number[]) => {
    const nodes: GraphNode[] = [];
    const calls = ids.map((i, k) => {
      const x = (k % 20) * 700, y = Math.floor(k / 20) * 400;
      const c = call(i, x, y);
      const get: GraphNode = {
        id: hex(i, "D"), path: `BP_Synth.EventGraph.K2Node_VariableGet_${i}`, class: "K2Node_VariableGet", classPath: "/Script/BlueprintGraph.K2Node_VariableGet",
        title: "Get Message", pos: [x - 260, y + 120], comment: "", enabled: true, props: { VariableReference: { MemberName: `Message${i}`, bSelfContext: true } },
        pins: [{ id: hex(i * 8 + 7, "E"), name: `Message${i}`, direction: "out", type: "string", pinType: typeOf("string"), defaultValue: "", links: [], linkedPins: [] }],
      };
      link(get, `Message${i}`, c, "InString");
      nodes.push(c, get);
      return c;
    });
    for (let k = 1; k < calls.length; k++) link(calls[k - 1]!, "then", calls[k]!, "execute");
    return { id: hex(count, "C"), name: "EventGraph", kind: "event_graph", nodes } as Graph;
  };
  const half = Math.floor(count / 2);
  const ids = Array.from({ length: half }, (_, i) => i + 1);
  const before = make(ids), after = make([...ids.filter(i => i !== 3), half + 1]);
  after.nodes.find(n => n.id === hex(2, "A"))!.pins[2]!.defaultValue = "Changed";
  return [snapshot([before]), snapshot([after])];
}

/**
 * F117: 1,000 nodes a side (more than R), 450 calls with a changed default, then two rewired exec
 * links (call k's "then" moved from k+1 to k+2, for k = 470 and 480). Events name the changed
 * calls first, so both rewires' ends rank after the first R on both sides.
 */
function rewirePair(): [Snapshot, Snapshot] {
  const make = (rewired: boolean) => {
    const g = chainPair(1000)[0].blueprint!.graphs[0]!;
    const calls = g.nodes.filter(n => n.class === "K2Node_CallFunction");
    if (rewired) {
      calls.slice(0, 450).forEach(c => { c.pins[2]!.defaultValue = "Changed"; });
      for (const k of [470, 480]) {
        const [a, old, next] = [calls[k - 1]!, calls[k]!, calls[k + 1]!];
        const then = a.pins.find(p => p.name === "then")!, exec = old.pins.find(p => p.name === "execute")!;
        then.links = []; then.linkedPins = [];
        exec.links = exec.links.filter(l => !l.startsWith(a.id)); exec.linkedPins = exec.linkedPins!.filter(l => l.node !== a.id);
        link(a, "then", next, "execute");
      }
    }
    return g;
  };
  return [snapshot([make(false)]), snapshot([make(true)])];
}

/** F118: positions off the 16-unit grid, two of them 2 units apart (per-node snapping would merge them). */
function offGridPair(): [Snapshot, Snapshot] {
  const at: [number, number][] = [[0, 0], [7, 3], [9, 5], [23, -5], [401, 255], [-33, 517]];
  const make = (changed: boolean) => {
    const nodes = at.map(([x, y], i) => call(i + 1, x, y));
    if (changed) nodes[0]!.pins[2]!.defaultValue = "Changed";
    return { id: hex(3, "C"), name: "OffGrid", kind: "function", nodes } as Graph;
  };
  return [snapshot([make(false)]), snapshot([make(true)])];
}

/**
 * Node kinds whose size and name the viewer must take from Unreal (check.mjs, "sizes"): a variable, a
 * call with a value and a checkbox, two compact nodes, and a split struct of a Blueprint (names saved as formats, pin
 * names with GUIDs). The variables are linked, so no pin but the call's has a value field.
 */
function sizesPair(): [Snapshot, Snapshot] {
  const make = (changed: boolean) => {
    const lib = (name: string, member: string) => ({ FunctionReference: { MemberParent: `/Script/Engine.${name}`, MemberName: member } });
    const kind = (n: number, name: string, x: number, y: number, title: string, props: GraphNode["props"], pins: GraphPin[]): GraphNode =>
      ({ ...call(n, x, y, title), path: `BP_Synth.Sizes.${name}_${n}`, class: name, classPath: `/Script/BlueprintGraph.${name}`, props, pins });
    const variable = (n: number, x: number, y: number, name: string, pins: GraphPin[]) =>
      kind(n, "K2Node_VariableGet", x, y, `Get ${name}`, { VariableReference: { MemberName: name, bSelfContext: true } }, pins);
    const list = { pinType: { ...typeOf("object"), container: 1 } };
    const field = (n: number, k: number, name: string) => pin(n, k, `Quest_${name}_${k}_0123456789ABCDEF0123456789ABCDEF`, "out", "string",
      { friendlyName: `{PinDisplayName} {ProtoPinDisplayName} [PinDisplayName="Quest", ProtoPinDisplayName="${name}"]` });
    const print = call(1, 0, 0);
    print.pins[2]!.defaultValue = changed ? "Changed" : "Hello";
    const mode = variable(2, 0, 200, "Mode", [pin(2, 0, "Mode", "out", "byte")]);
    const same = kind(3, "K2Node_EnumEquality", 300, 200, "EnumEquality", {}, [pin(3, 0, "A", "in", "byte"), pin(3, 1, "B", "in", "byte"), pin(3, 2, "ReturnValue", "out", "bool")]);
    const items = variable(4, 0, 400, "Items", [pin(4, 0, "Items", "out", "object", list)]);
    const count = kind(5, "K2Node_CallArrayFunction", 300, 400, "Length", lib("KismetArrayLibrary", "Array_Length"), [pin(5, 0, "TargetArray", "in", "object", list), pin(5, 1, "ReturnValue", "out", "int")]);
    const quest = variable(6, 0, 600, "Quest", [field(6, 0, "Reward"), field(6, 1, "Place")]);
    link(mode, "Mode", same, "A"); link(mode, "Mode", same, "B"); link(items, "Items", count, "TargetArray");
    return { id: hex(4, "C"), name: "Sizes", kind: "function", nodes: [print, mode, same, items, count, quest] } as Graph;
  };
  return [snapshot([make(false)]), snapshot([make(true)])];
}

/** Repository text that must stay text: HTML, quotes, T3D delimiters, newlines. */
const HOSTILE = [
  `<script>window.__lorehubPwned=1</script>`,
  `<img src=x onerror="window.__lorehubPwned=2">`,
  `"' ) , End Object\nBegin Object Class=/Script/BlueprintGraph.K2Node_CallFunction Name="Injected"`,
  `\\" LinkedTo=(Injected 00000000000000000000000000000000,) \\`,
];
function hostilePair(): [Snapshot, Snapshot] {
  const make = (changed: boolean) => {
    const a = call(1, 0, 0, HOSTILE[0]!, { comment: HOSTILE[1]!, props: { FunctionReference: { MemberParent: "/Script/Engine.KismetSystemLibrary", MemberName: HOSTILE[2]! } } });
    a.pins[2]!.defaultValue = changed ? HOSTILE[3]! : "plain";
    a.pins.push(pin(1, 6, HOSTILE[2]!, "in", "string", { friendlyName: HOSTILE[0]!, defaultValue: HOSTILE[1]! }));
    const b = call(2, 420, 0, "Evil class", { classPath: `/Script/X Name="Injected"\nEnd Object`, class: `K2Node_<b>X</b>` });
    const c: GraphNode = { ...call(3, 0, 300, "Comment"), class: "EdGraphNode_Comment", classPath: "/Script/UnrealEd.EdGraphNode_Comment", comment: HOSTILE[2]!, pins: [], size: [600, 200], props: {} };
    link(a, "then", b, "execute");
    return { id: hex(2, "C"), name: HOSTILE[0]!, kind: "function", nodes: [a, b, c] } as Graph;
  };
  return [snapshot([make(false)]), snapshot([make(true)])];
}

// ── report entries ─────────────────────────────────────────────────────────

const sides = (path: string) => ({ before: { path, contentId: "before" }, after: { path, contentId: "after" } });
const fileOf = (path: string, output: HandlerOutput): FileReport =>
  ({ path, kind: "modified", contentChanged: true, ...sides(path), processing: { status: "diffed", handler: "uasset-diff", output } } as FileReport);

/** As the uasset handler does after decoding (handler.ts, diffWithViews). */
function syntheticFile(path: string, [a, b]: [Snapshot, Snapshot]): FileReport {
  const result = compareSnapshots(a, b, false);
  const output: HandlerOutput = { status: result.status, summary: formatText(result), warnings: result.warnings, result };
  const views = buildGraphViews(a, b, result.changes);
  if (views) output.graphViews = views;
  return fileOf(path, output);
}

const files: FileReport[] = [];
if (existsSync(SAMPLES)) {
  const names = readdirSync(SAMPLES).filter(f => /^A?BP_.*-Before\.uasset$/.test(f)).map(f => f.replace(/-Before\.uasset$/, "")).sort();
  for (const name of names) {
    const after = join(SAMPLES, `${name}-After.uasset`);
    if (!existsSync(after)) continue;
    const output = uassetHandler.diff(readFileSync(join(SAMPLES, `${name}-Before.uasset`)), readFileSync(after));
    files.push(fileOf(`Content/Samples/${name}.uasset`, output as HandlerOutput));
  }
}
files.push(syntheticFile("Content/Synthetic/BP_0Hostile.uasset", hostilePair()));
files.push(syntheticFile("Content/Synthetic/BP_0Rewire.uasset", rewirePair()));
files.push(syntheticFile("Content/Synthetic/BP_0OffGrid.uasset", offGridPair()));
files.push(syntheticFile("Content/Synthetic/BP_0Sizes.uasset", sizesPair()));
for (const n of [100, 200, 300, 400, 600, 1000]) files.push(syntheticFile(`Content/Synthetic/BP_Chain${String(n).padStart(4, "0")}.uasset`, chainPair(n)));
files.sort((x, y) => (x.path < y.path ? -1 : 1));

const worker: CommitReport = {
  schema: "lorehub.commit-report/v1",
  source: { system: "lore", client: "smoke", access: "bare clone", server: SERVERS[0]!.url },
  repository: { id: ID, name: "smoke", defaultBranch: "main", url: `${SERVERS[0]!.url}/smoke` },
  revision: { id: REV, number: 2, parents: [BASE], base: BASE },
  status: files.some(f => f.processing.output?.status !== "ok") ? "partial" : "ok",
  files, warnings: [],
} as CommitReport;
const key = { server: serverKey(SERVERS[0]!.url), repositoryId: ID, revision: REV, processorVersion: PROCESSOR_VERSION };
const e0: StoredReport = {
  schema: STORED_REPORT_SCHEMA, key, generation: GENERATION,
  processor: { version: PROCESSOR_VERSION, handlers: ["uasset-diff"], client: "smoke" },
  limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
  generatedAt: Date.now(), durationMs: 0,
  report: storedCommitReport(worker),
} as StoredReport;
const outcome = attachGraphViews(e0, worker, 16 * 1024 * 1024, []);
if (outcome.kind !== "views") throw new Error(`no graph views stored: ${outcome.reason}`);

const dir = mkdtempSync(join(tmpdir(), "lorehub-graph-smoke-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
const reportsDir = join(dir, "store");
const store = ReportStore.open(reportsDir, { create: true });
publishReport(store, key, GENERATION, outcome.bytes, { replace: true });

// ── fake Lore browser ──────────────────────────────────────────────────────

const detail = {
  revision: REV, number: 2, parents: [BASE], message: "Graph viewer smoke revision", timestamp: Date.now(), author: null,
  repositoryId: ID, base: BASE, changes: files.map(f => ({ path: f.path, kind: "modified" as const, contentChanged: true })), warnings: [], incomplete: false,
};
const notFound = () => Object.assign(new Error("not in the smoke repository"), { code: "path_not_found" });
const browser = {
  stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
  repositories: async (server: string) => [{ server, name: "smoke", id: ID }],
  repository: async (server: string) => ({ server, name: "smoke", id: ID, description: "", defaultBranch: "main", createdAt: null }),
  branches: async () => ({ repositoryId: ID, branches: [{ name: "main", id: "1", latestRevision: REV, createdAt: null, isDefault: true }] }),
  resolveBranch: async () => ({ repositoryId: ID, branch: "main", revision: REV }),
  history: async () => ({ repositoryId: ID, anchor: REV, revisions: [detail], nextCursor: null }),
  revision: async (_s: string, _n: string, rev: string) => { if (rev !== REV) throw notFound(); return detail; },
  tree: async () => { throw notFound(); },
  blob: async () => { throw notFound(); },
} as unknown as RepositoryBrowser;

const access = new Access({ mode: "development" }, { serverKeys: new Map(), store: () => { throw new Error("development access reads no store"); } });
const reports = new ReportService({ repositories: s => browser.repositories(s), servers: SERVERS, reportsDir, log: () => {} });
const web = loadWebApp(resolve("apps/web/dist"));
const app = buildServer({ access, browser, servers: SERVERS, port: PORT, reports, web });
await app.listen({ host: "127.0.0.1", port: PORT });

const origin = `http://127.0.0.1:${PORT}`;
const stored = outcome.envelope.report.files;
console.log(JSON.stringify({
  origin,
  revision: `${origin}/local/smoke/revision/${REV}`,
  entries: stored.map((f, i) => ({
    entry: i, path: f.path, views: (f as FileReport & { graphViews?: { views: unknown[] } }).graphViews?.views.length ?? 0,
    page: `${origin}/local/smoke/revision/${REV}/graph?entry=${i}&path=${encodeURIComponent(f.path)}`,
  })),
}));
