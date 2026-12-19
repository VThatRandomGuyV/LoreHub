/**
 * Development-only rig for the change view (G1.5 PR 3; docs/web-app.md, "Change view"). Not
 * imported by any package and not part of the test suite.
 *
 *   npm run web:build
 *   node --experimental-strip-types --no-warnings scripts/g15/change-view-serve.ts [--port 4318]
 *
 * Runs the real LoreHub API (buildServer, development access, loopback only) serving the built web
 * app under its real Content-Security-Policy, over a temporary report store holding one processor
 * version 10 report built by the real handlers and the report generator's own steps
 * (storedCommitReport, attachRecords). Its inputs are only committed test fixtures and synthetic
 * edits of them, plus a synthetic Unreal level package (as in packages/uasset-diff/test/generic.test.ts):
 * - Unity: a scene with property changes and the same scale change on several GameObjects (a fold),
 *   a Material colour, a prefab override removal (original text), a changed .meta sidecar, and one
 *   file whose records are left out (flat, with its reason);
 * - Unity animation (G1.5 PR 4c): an engine-saved clip pair (keys added, removed and changed) and a
 *   controller pair (states renamed, added and removed, a transition edited and inserted first);
 * - Godot: a scene with property, signal and instance changes, and a project.godot (G1.5 PR 4a):
 *   settings set and changed, an action key, an input event reorder, an autoload inserted between
 *   two others, an autoload path and flag change and a load-order change;
 * - Unreal config files (G1.5 PR 4b): an engine-saved DefaultEditor.ini pair (an array element
 *   changed) and a synthetic DefaultEngine.ini (a setting changed, one changed only in its spacing,
 *   one no longer set, one set, an array element added);
 * - Unreal: a level with actors and components, compared generically (unverified classes);
 * - a small C# text file (opened by default) and a larger one (closed).
 * Lore is faked: repository "smoke" on server "local", one revision with recorded names and Git times.
 * Prints the revision page's URL, then serves until killed.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommitReport, FileReport, HandlerOutput } from "../../packages/core/src/index.ts";
import { PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, type StoredReport } from "../../packages/report-store/src/index.ts";
import { serverKey } from "../../packages/lore-client/src/index.ts";
import { unityHandler } from "../../packages/unity-diff/src/index.ts";
import { godotHandler } from "../../packages/godot-diff/src/index.ts";
import { configHandler } from "../../packages/unreal-config-diff/src/index.ts";
import { compareSnapshots, formatText } from "../../packages/uasset-diff/src/files.ts";
import { buildSnapshot } from "../../packages/uasset-diff/src/snapshot.ts";
import { eventRecord } from "../../packages/uasset-diff/src/records.ts";
import type { Package, UObject } from "../../packages/uasset-diff/src/uasset/package.ts";
import type { Props } from "../../packages/uasset-diff/src/uasset/props.ts";
import { storedCommitReport } from "../../apps/cli/src/report/sanitize.ts";
import { attachRecords } from "../../apps/cli/src/report/records-section.ts";
import { Access } from "../../apps/api/src/access.ts";
import { ReportService } from "../../apps/api/src/reports.ts";
import { buildServer, type RepositoryBrowser } from "../../apps/api/src/server.ts";
import { loadWebApp } from "../../apps/api/src/web.ts";

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1]! : fallback; };
const PORT = Number(arg("--port", "4318"));
const SERVERS = [{ id: "local", label: "Smoke", url: "lore://smoke.invalid:1" }];
const ID = "c4a9e0c4a9e0c4a9e0c4a9e0c4a9e0c4";
const REV = "c".repeat(64), BASE = "d".repeat(64);
const GENERATION = "fedcba9876543210fedcba9876543210";

const fixture = (pkg: string, rel: string) => readFileSync(fileURLToPath(new URL(`../../packages/${pkg}/test/fixtures/${rel}`, import.meta.url)));
const unity = (step: string, file: string) => fixture("unity-diff", `unity-6000.3.19f1/${step}/${file}`);
const godot = (file: string) => fixture("godot-diff", `godot-4.6.3/${file}`);
const text = (s: string) => Buffer.from(s, "utf8");
const edit = (bytes: Uint8Array, from: RegExp | string, to: string) => {
  const s = Buffer.from(bytes).toString("utf8");
  const out = typeof from === "string" ? s.replace(from, to) : s.replace(from, to);
  if (out === s) throw new Error(`synthetic edit did not apply: ${from}`);
  return text(out);
};

// ── synthetic Unreal level (generic comparison), built as generic.test.ts builds packages ──

interface Spec { path: string; className: string; props?: Props }
function pkg(specs: Spec[]): Package {
  const parts: number[] = new Array(32).fill(7);
  const objects: UObject[] = [];
  specs.forEach((s, i) => {
    const start = parts.length;
    parts.push(...new Array(8).fill(i + 1));
    const scriptEnd = parts.length;
    parts.push(0, 0, 0, 0);
    const outerPath = s.path.includes(".") ? s.path.slice(0, s.path.lastIndexOf(".")) : null;
    objects.push({
      index: i + 1, name: s.path.split(".").pop()!, className: s.className, classPath: `/Script/Engine.${s.className}`, path: s.path,
      outer: outerPath === null ? null : objects.find(o => o.path === outerPath) ?? null,
      props: s.props ?? {}, range: { start, scriptStart: start, scriptEnd, end: parts.length }, propsEnd: scriptEnd,
    });
  });
  parts.push(0xc1, 0x83, 0x2a, 0x9e);
  const toc = parts.length;
  parts.push(1, 2, 3, 4, 5, 6);
  return {
    packageName: `/Game/${specs[0]!.path}`, engineVersion: "5.8.4", fileVersionUE5: 1018, objects,
    byPath: new Map(objects.map(o => [o.path, o])), bytes: Uint8Array.from(parts),
    offsets: { exportOffset: 16, bulkDataStartOffset: toc - 4, payloadTocOffset: toc, totalHeaderSize: 32 },
  };
}
function level(after: boolean): Package {
  const L = "Demo_Map.PersistentLevel";
  const lamp = (n: number, z: number, intensity: number): Spec[] => [
    { path: `${L}.Lamp_${n}`, className: "PointLight" },
    { path: `${L}.Lamp_${n}.LightComponent0`, className: "PointLightComponent", props: { Intensity: intensity, LightColor: { R: 255, G: after ? 200 : 255, B: 160, A: 255 }, RelativeLocation: { X: n * 100, Y: 0, Z: z } } },
  ];
  return pkg([
    { path: "Demo_Map", className: "World" },
    { path: L, className: "Level" },
    { path: `${L}.Floor`, className: "StaticMeshActor" },
    { path: `${L}.Floor.StaticMeshComponent0`, className: "StaticMeshComponent", props: { RelativeScale3D: { X: after ? 4 : 2, Y: after ? 4 : 2, Z: 1 } } },
    ...lamp(1, after ? 320 : 300, 5000), ...lamp(2, 300, after ? 8000 : 5000), ...lamp(3, 300, 5000),
    ...(after ? [{ path: `${L}.Crate_4`, className: "StaticMeshActor" }] : []),
  ]);
}
function uassetOutput(): HandlerOutput {
  const a = level(false), b = level(true);
  const { limitations, ...result } = compareSnapshots(buildSnapshot(a), buildSnapshot(b), false);
  const output: HandlerOutput = { status: result.status, summary: formatText({ ...result, limitations }), warnings: result.warnings, result };
  if (limitations?.length) output.limitations = limitations;
  output.records = result.changes.map(eventRecord);
  return output;
}

// ── files ──────────────────────────────────────────────────────────────────

const blobs = new Map<string, Buffer>();
const files: FileReport[] = [];
async function add(path: string, handler: "unity-diff" | "godot-diff" | "uasset-diff" | "unreal-config-diff" | null, before: Uint8Array, after: Uint8Array, output?: HandlerOutput) {
  blobs.set(`${BASE}:${path}`, Buffer.from(before));
  blobs.set(`${REV}:${path}`, Buffer.from(after));
  const sides = { before: { path, contentId: `b-${files.length}` }, after: { path, contentId: `a-${files.length}` } };
  if (handler === null) { files.push({ path, kind: "modified", contentChanged: true, ...sides, processing: { status: "unsupported", code: "no_handler" } } as FileReport); return; }
  const out = output
    ?? (handler === "unity-diff" ? await unityHandler.diff(before, after, path)
      : handler === "unreal-config-diff" ? await configHandler.diff(before, after, path)
      : await godotHandler.diff(before, after, path)) as HandlerOutput;
  files.push({ path, kind: "modified", contentChanged: true, ...sides, processing: { status: "diffed", handler, output: out } } as FileReport);
}

const SCALE = /m_LocalScale: \{x: 1, y: 1, z: 1\}/g;
await add("Assets/Scenes/Main.unity", "unity-diff", unity("03-reparent", "Main.unity"), edit(unity("04-props", "Main.unity"), SCALE, "m_LocalScale: {x: 2, y: 2, z: 2}"));
const meta = unity("04-props", "Main.unity.meta");
await add("Assets/Scenes/Main.unity.meta", null, meta, edit(meta, /\n$/, "\n  userData: synthetic\n"));
await add("Assets/Materials/Red.mat", "unity-diff", unity("03-reparent", "Red.mat"), unity("04-props", "Red.mat"));
await add("Assets/Prefabs/Crate.prefab", "unity-diff", unity("12-reorder", "Main.unity"), unity("13-revert-rename-instance", "Main.unity"));
await add("Assets/Scenes/Level2.unity", "unity-diff", unity("05-components", "Main.unity"), unity("06-instances", "Main.unity"));
// Animation clips and controllers (processor version 10).
const anim = (step: string, file: string) => fixture("unity-diff", `unity-6000.3.19f1-anim/${step}/${file}`);
await add("Assets/Animations/Walk.anim", "unity-diff", anim("02-key-value", "Walk.anim"), anim("03-keys", "Walk.anim"));
await add("Assets/Animations/Player.controller", "unity-diff", anim("10-state-edit", "Player.controller"), anim("13-transitions", "Player.controller"));
await add("Game/main.tscn", "godot-diff", godot("main-04-reorder.tscn"), godot("main-05-props-signal.tscn"));
await add("Game/main-instances.tscn", "godot-diff", godot("main-05-props-signal.tscn"), godot("main-07-boss-override.tscn"));
const project = (step: string) => fixture("godot-diff", `project/godot-4.6.3/project-${step}.godot`);
let projectAfter = edit(project("48-settings"), /(Hud="\*res:\/\/hud\.gd"\r?\n)/, "$1Audio=\"res://audio.gd\"\n");
projectAfter = edit(projectAfter, 'run/main_scene="res://level.tscn"', 'run/main_scene="res://menu.tscn"');
projectAfter = edit(projectAfter, '"deadzone": 0.5', '"deadzone": 0.3');
// The previous version keeps move_left's events in their earlier order (step 44), so the view shows a reorder.
const MOVE_LEFT = /move_left=\{[\s\S]*?\n\}\r?\n/;
const projectBefore = edit(project("46-autoload"), MOVE_LEFT, MOVE_LEFT.exec(Buffer.from(project("44-input-edit")).toString("utf8"))![0]);
await add("Game/project.godot", "godot-diff", projectBefore, projectAfter);
const config = (step: string) => fixture("unreal-config-diff", `ue-5.8/default-editor-${step}.ini`);
await add("Config/DefaultEditor.ini", "unreal-config-diff", config("02-add"), config("03-recolor"));
const engineIni = (map: string, startup: boolean, rhi: boolean, redirects: number, gap: string) => text([
  "[/Script/EngineSettings.GameMapsSettings]",
  `GameDefaultMap=/Game/Maps/${map}.${map}`,
  `LocalMapOptions="?Name=Lobby${gap}Hall"`,
  ...(startup ? ["EditorStartupMap=/Game/Maps/Menu.Menu"] : []),
  "",
  "[/Script/Engine.Engine]",
  ...["Old", "Older"].slice(0, redirects).map(n => `+ActiveGameNameRedirects=(OldGameName=\"/Script/${n}Game\",NewGameName=\"/Script/Game\")`),
  "",
  "[/Script/WindowsTargetPlatform.WindowsTargetSettings]",
  ...(rhi ? ["DefaultGraphicsRHI=DefaultGraphicsRHI_DX12"] : []),
  "",
].join("\r\n"));
await add("Config/DefaultEngine.ini", "unreal-config-diff", engineIni("Menu", true, false, 1, " "), engineIni("Arena", false, true, 2, "  "));
const uasset = uassetOutput();
await add("Content/Maps/Demo_Map.umap", "uasset-diff", Buffer.from(level(false).bytes), Buffer.from(level(true).bytes), uasset);
const cs = (n: number, changed: boolean) => Array.from({ length: n }, (_, i) => `    // line ${i + 1}${changed && i % 3 === 0 ? " (edited)" : ""}`).join("\n");
await add("Assets/Scripts/Player.cs", null, text(`class Player {\n${cs(6, false)}\n    float speed = 4f;\n}\n`), text(`class Player {\n${cs(6, false)}\n    float speed = 6f;\n    float jump = 2f;\n}\n`));
await add("Assets/Scripts/Spawner.cs", null, text(`class Spawner {\n${cs(80, false)}\n}\n`), text(`class Spawner {\n${cs(80, true)}\n}\n`));
files.sort((x, y) => (x.path < y.path ? -1 : 1));
// One file whose records are left out: the change view keeps the original rows and says why.
const withoutRecords = files.find(f => f.path === "Assets/Scenes/Level2.unity")!;
delete (withoutRecords.processing as { output?: HandlerOutput }).output!.records;

const worker: CommitReport = {
  schema: "lorehub.commit-report/v1",
  source: { system: "lore", client: "smoke", access: "bare clone", server: SERVERS[0]!.url },
  repository: { id: ID, name: "smoke", defaultBranch: "main", url: `${SERVERS[0]!.url}/smoke` },
  revision: { id: REV, number: 7, parents: [BASE], base: BASE },
  status: files.some(f => f.processing.status === "diffed" && f.processing.output?.status !== "ok") ? "partial" : "ok",
  files, warnings: [],
} as CommitReport;
const key = { server: serverKey(SERVERS[0]!.url), repositoryId: ID, revision: REV, processorVersion: PROCESSOR_VERSION };
const e1: StoredReport = {
  schema: STORED_REPORT_SCHEMA, key, generation: GENERATION,
  processor: { version: PROCESSOR_VERSION, handlers: ["unity-diff", "godot-diff", "uasset-diff", "unreal-config-diff"], client: "smoke" },
  limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
  generatedAt: Date.now(), durationMs: 0,
  report: storedCommitReport(worker),
} as StoredReport;
const outcome = attachRecords(e1, worker, 16 * 1024 * 1024, []);
if (outcome.kind !== "records") throw new Error(`no records stored: ${outcome.reason}`);

const dir = mkdtempSync(join(tmpdir(), "lorehub-change-view-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
const reportsDir = join(dir, "store");
const store = ReportStore.open(reportsDir, { create: true });
publishReport(store, key, GENERATION, outcome.bytes, { replace: true });

// ── fake Lore browser ──────────────────────────────────────────────────────

const authored = Math.floor(Date.UTC(2026, 10, 3, 13, 5) / 1000);
const detail = {
  revision: REV, number: 7, parents: [BASE], message: "Synthetic change view revision", timestamp: Date.now(),
  author: "Sam Example", committer: "Release Bot",
  gitDates: { authored: { seconds: authored, offset: "+0100" }, committed: { seconds: authored + 3600, offset: "+0000" } },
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
  blob: async (_s: string, _n: string, rev: string, path: string) => {
    const bytes = blobs.get(`${rev}:${path}`);
    if (!bytes) throw notFound();
    return { repositoryId: ID, size: bytes.length, bytes: new Uint8Array(bytes) };
  },
} as unknown as RepositoryBrowser;

const access = new Access({ mode: "development" }, { serverKeys: new Map(), store: () => { throw new Error("development access reads no store"); } });
const reports = new ReportService({ repositories: s => browser.repositories(s), servers: SERVERS, reportsDir, log: () => {} });
const web = loadWebApp(resolve("apps/web/dist"));
const app = buildServer({ access, browser, servers: SERVERS, port: PORT, reports, web });
await app.listen({ host: "127.0.0.1", port: PORT });
const origin = `http://127.0.0.1:${PORT}`;
console.log(JSON.stringify({ origin, revision: `${origin}/local/smoke/revision/${REV}`, history: `${origin}/local/smoke/history/main`, files: outcome.files }));
