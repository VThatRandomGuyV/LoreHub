/**
 * The semantic report on the revision page, checked in a real browser against the built app
 * (criterion 27 of docs/design/semantic-diff-integration.md). Not part of `npm test`: it needs
 * Chrome or Edge, and for the first part a Lore server. No dependencies: it talks to the
 * browser over the DevTools protocol.
 *
 *   npm run web:build
 *   CHROME=<path to chrome or msedge> LOREHUB_LORE_URL=<lore://host:port/repository> \
 *     node --experimental-strip-types --no-warnings scripts/report-browser-check.ts [folder for screenshots]
 *
 * Part 1, live: a repository seeded by scripts/seed-lore-test-repo.ts, read only. Reports are
 * generated with the real CLI into a temporary store. Skipped without LOREHUB_LORE_URL.
 * Part 2, large: the same built app over the tests' fake API, with made-up reports and files
 * near the limits. For measurements; nothing in it is evidence about Lore.
 *
 * Prints every check and measurement, and exits 1 if a check failed.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RepositorySummary, ResolvedBranch } from "@lorehub/api-types";
import { parseConfig } from "../apps/api/src/config.ts";
import { startApi } from "../apps/api/src/main.ts";
import { diffText } from "../apps/web/src/lib/textdiff.ts";
import { createApi } from "../apps/web/src/lib/api.ts";
import { RepositoryIdentities } from "../apps/web/src/lib/identity.ts";
import { changeOf, diffed, event, gen, report } from "../apps/web/test/report-data.ts";
import { FakeLoreHub, OLD_ID, SERVER } from "../apps/web/test/ui/fake-api.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "apps", "web", "dist");
const CHROME = process.env.CHROME;
const LORE_URL = process.env.LOREHUB_LORE_URL;
const shots = process.argv[2];
if (!CHROME || !existsSync(join(dist, "index.html"))) {
  console.error("set CHROME to a Chrome or Edge program, and run npm run web:build first");
  process.exit(2);
}
if (shots) mkdirSync(shots, { recursive: true });

let failed = 0;
function check(ok: boolean, what: string, detail?: unknown): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
}
const measured = (what: string, value: string) => console.log(`     ${what}: ${value}`);
const ms = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;
const temp = mkdtempSync(join(tmpdir(), "lorehub-browser-check-"));
const freePort = () => new Promise<number>(resolve => {
  const s = createTcpServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});

// ---------------------------------------------------------------- the browser

class Page {
  readonly problems: string[] = [];
  #socket: WebSocket;
  #next = 1;
  #waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", m => {
      const msg = JSON.parse(String(m.data));
      if (msg.id) {
        const w = this.#waiting.get(msg.id);
        this.#waiting.delete(msg.id);
        if (msg.error) w?.reject(new Error(msg.error.message));
        else w?.resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") this.problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
      else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") this.problems.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ""}`);
    });
  }

  static async open(port: number): Promise<Page> {
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json() as { webSocketDebuggerUrl: string };
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
    const page = new Page(socket);
    for (const domain of ["Page", "Runtime", "Log", "Network"]) await page.send(`${domain}.enable`);
    await page.size(1280, 900);
    return page;
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = this.#next++;
    this.#socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.#waiting.set(id, { resolve, reject }));
  }

  size = (width: number, height: number) => this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

  async eval<T>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }

  goto = (url: string) => this.send("Page.navigate", { url });
  text = () => this.eval<string>("document.body.innerText");
  /** Waits until the expression is true. */
  async until(expression: string, what: string, timeout = 60_000): Promise<boolean> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await this.eval<boolean>(`Boolean(${expression})`).catch(() => false)) return true;
      await new Promise(r => setTimeout(r, 30));
    }
    check(false, `waiting for ${what}`, (await this.text()).slice(0, 600));
    return false;
  }
  untilText = (text: string, timeout?: number) => this.until(`document.body.innerText.includes(${JSON.stringify(text)})`, text, timeout);
  /** Clicks the button whose accessible text starts with `name`, in the row of `path` if given. Returns the time until the next painted frame. */
  click(name: string, path?: string): Promise<number> {
    return this.eval<number>(`(async () => {
      const scope = ${path ? `[...document.querySelectorAll("li")].find(li => [...li.querySelectorAll(":scope > div a")].some(a => a.textContent === ${JSON.stringify(path)}))` : "document"};
      const b = [...scope.querySelectorAll("button, summary")].find(b => b.textContent.startsWith(${JSON.stringify(name)}));
      const start = performance.now();
      b.click();
      await new Promise(r => requestAnimationFrame(() => setTimeout(r)));
      return performance.now() - start;
    })()`);
  }
  row = (path: string) => this.eval<string>(`[...document.querySelectorAll("li")].find(li => [...li.querySelectorAll(":scope > div a")].some(a => a.textContent === ${JSON.stringify(path)}))?.innerText ?? ""`);

  /** The whole page, at its full height. */
  async shot(name: string, width = 1280): Promise<void> {
    if (!shots) return;
    await this.size(width, 900);
    const height = Math.min(4000, await this.eval<number>("document.documentElement.scrollHeight"));
    await this.size(width, height);
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    await this.size(1280, 900);
    console.log(`     screenshot ${name}.png`);
  }
}

async function startBrowser(): Promise<{ port: number; stop(): Promise<void> }> {
  const profile = join(temp, "profile");
  const child = spawn(CHROME!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdio: "ignore" });
  const file = join(profile, "DevToolsActivePort");
  const end = Date.now() + 30_000;
  while (!(existsSync(file) && readFileSync(file, "utf8").includes("\n"))) {
    if (Date.now() > end) throw new Error("the browser did not start");
    await new Promise(r => setTimeout(r, 100));
  }
  const port = Number(readFileSync(file, "utf8").split("\n")[0]);
  const exited = new Promise<void>(r => child.once("exit", () => r()));
  return {
    port,
    stop: async () => {
      const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
      const socket = new WebSocket(webSocketDebuggerUrl);
      await new Promise(r => socket.addEventListener("open", r));
      socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      await exited;
    },
  };
}

// ---------------------------------------------------------------- part 1: live

async function live(page: Page): Promise<void> {
  console.log("\n# Part 1: the sandbox server");
  const serverUrl = LORE_URL!.replace(/\/[^/]+\/?$/, "");
  const repo = LORE_URL!.replace(/\/$/, "").split("/").pop()!;
  const port = await freePort();
  const config = parseConfig({ listen: { port }, dataDir: "data", servers: [{ id: "sandbox", label: "Sandbox", url: serverUrl }], reportsDir: "reports", webDir: dist, auth: { mode: "development" } }, temp);
  const api = await startApi(config, "silent");
  const origin = `http://127.0.0.1:${port}`;
  try {
    const get = async <T>(path: string) => await (await fetch(origin + path)).json() as T;
    const repositoryId = (await get<RepositorySummary[]>("/api/servers/sandbox/repositories")).find(r => r.name === repo)!.id;
    const { revision } = await get<ResolvedBranch>(`/api/repos/sandbox/${repo}/resolve?branch=main`);
    const url = `${origin}/sandbox/${repo}/revision/${revision}`;
    const generate = (...extra: string[]) => {
      const started = performance.now();
      const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "apps", "cli", "src", "lorehub-lore.ts"), "report",
        "--url", LORE_URL!, "--repository-id", repositoryId, "--revision", revision, "--store", config.reportsDir, ...extra], { encoding: "utf8", timeout: 300_000 });
      if (r.status !== 0) throw new Error(`generation failed: ${r.stderr}`);
      measured("generation, whole process", ms(performance.now() - started));
      return /generation ([0-9a-f]{32})/.exec(r.stdout)![1]!;
    };
    const lookups = () => page.eval<Array<{ ms: number; bytes: number }>>(
      `performance.getEntriesByType("resource").filter(e => e.name.endsWith("/report")).map(e => ({ ms: e.duration, bytes: e.decodedBodySize }))`);

    await page.goto(url);
    await page.untilText("No semantic report for this revision");
    check((await page.text()).includes("Docs/notes.txt"), "without a report the changed paths are listed");
    await page.click("How to generate one");
    check((await page.text()).includes(`--repository-id ${repositoryId} --revision ${revision}`), "the command names this repository and revision");
    await page.shot("revision-no-report");

    const first = generate();
    await page.click("Check again");
    await page.untilText("A report is now available.");
    const text = await page.text();
    check(text.includes(first.slice(0, 8)), "the generation id is on the page", first);
    check(/\d+ files: .*compared.*not supported.*failed or unreadable.*nothing to compare/.test(text), "the coverage line", text.match(/\d+ files:.*/)?.[0]);
    console.log(`     ${text.match(/\d+ files:.*/)?.[0]}`);
    check(text.includes("Partial") && text.includes("not proof that nothing changed"), "partial, and what that means");
    for (const [path, words] of [
      ["Content/Blueprints/BP_Exp.uasset", "Variable renamed"], ["Content/AI/BB_Exp.uasset", "Key "],
      ["Content/Materials/M_Exp.uasset", "Not supported: Material"], ["Content/Broken.uasset", "Failed: the file could not be read as a supported Unreal package"],
      ["Docs/notes.txt", "Not compared: no semantic diff for this file type"], ["Content/Blueprints/BP_New.uasset", "Added"], ["Content/AI/BP_AIBaseController.uasset", "Removed"],
    ] as const) check((await page.row(path)).includes(words), `${path}: ${words}`, await page.row(path));
    // Where the seeded move was not staged as one, Lore lists it as removed and added.
    check(/Moved from|Added/.test(await page.row("Content/AI/Blackboards/BB_AI_Base.uasset")), "the relocated Blackboard");

    await page.click("Show details", "Content/Blueprints/BP_Exp.uasset");
    await page.click("Show details", "Content/AI/BB_Exp.uasset");
    const groups = await page.eval<string[]>(`[...document.querySelectorAll("li section")].map(s => s.getAttribute("aria-label"))`);
    check(groups.includes("Keys") && groups.length >= 2, "events are grouped", groups);
    console.log(`     groups: ${groups.join(", ")}`);

    const started = performance.now();
    await page.click("Show text diff", "Docs/notes.txt");
    await page.untilText("1 line added, 1 line removed");
    measured("text diff of the edited text file, with both reads", ms(performance.now() - started));
    const diffRows = await page.eval<string[]>(`[...document.querySelectorAll("tr[data-row]")].map(r => r.dataset.row + "|" + r.lastElementChild.textContent)`);
    check(JSON.stringify(diffRows) === JSON.stringify(["context|LoreHub integration test repository.", "removed|Revision 1.", "added|Revision 2."]), "the text diff", diffRows);
    await page.click("Show text diff", "Content/Materials/M_Exp.uasset");
    await page.untilText("Binary file; no text diff");
    const blobs = await page.eval<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/blob/")).length`);
    check(blobs === 4, "only the two opened files' versions were read", blobs);
    await page.shot("revision-report");
    await page.shot("revision-report-narrow", 420);
    check(await page.eval<boolean>("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), "no sideways scrolling of the page");
    await page.size(420, 900);
    check(await page.eval<boolean>("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), "none at 420 pixels either");
    await page.size(1280, 900);

    const second = generate("--replace");
    check(!(await page.text()).includes(second.slice(0, 8)), "nothing changes by itself");
    await page.click("Reload report");
    await page.untilText("This report was replaced: generation");
    const after = await page.text();
    check(after.includes(`${first.slice(0, 8)} → ${second.slice(0, 8)}`), "'Reload report' shows the new generation");
    await page.shot("revision-report-replaced");
    const reload = (await lookups()).length;
    await page.eval("[...document.querySelectorAll('nav a')].find(a => a.textContent === 'History').click()");
    await page.until("location.pathname.includes('/history/')", "the history page");
    await page.eval("history.back()");
    await page.untilText(second.slice(0, 8));
    check((await lookups()).length === reload + 1, "going back looks the report up again");

    // Keyboard: the reload button can be reached and used.
    await page.eval("[...document.querySelectorAll('button')].find(b => b.textContent === 'Reload report').focus()");
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
    await page.untilText("Reloaded: this is still the current report.");
    check(await page.eval<boolean>("document.activeElement?.textContent === 'Reload report'"), "reloading by keyboard keeps the focus");
    check(page.problems.length === 0, "no script errors, failed requests or CSP violations", page.problems);

    // Measurements: five lookups in a row from the page, and parsing the body.
    for (const l of await lookups()) measured("lookup in the page", `${ms(l.ms)}, ${l.bytes} bytes`);
    const loop = await page.eval<{ all: number[]; list: number[]; parse: number }>(`(async () => {
      const all = [], list = [];
      let body = "";
      for (let i = 0; i < 10; i++) {
        let t = performance.now(); body = await (await fetch(${JSON.stringify(`/api/repos/sandbox/${repo}/revisions/${revision}/report`)})).text(); all.push(performance.now() - t);
        t = performance.now(); await (await fetch("/api/servers/sandbox/repositories")).text(); list.push(performance.now() - t);
      }
      const t = performance.now(); for (let i = 0; i < 200; i++) JSON.parse(body);
      return { all, list, parse: (performance.now() - t) / 200 };
    })()`);
    const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;
    measured("lookup, cached at the API, median of 10", ms(median(loop.all)));
    measured("of which a repository listing alone takes, median of 10", ms(median(loop.list)));
    measured("JSON.parse of the body, mean of 200", `${loop.parse.toFixed(3)} ms`);
    const dir = readdirSync(config.reportsDir).find(n => /^[0-9a-f]{16}$/.test(n))!;
    measured("stored report", `${statSync(join(config.reportsDir, dir, repositoryId, revision, "1.json")).size} bytes`);
  } finally {
    await api.stop();
  }
}

// ---------------------------------------------------------------- part 2: large, made up

const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml" };

/** The built app over the fake API, on loopback. */
async function serveFake(fake: FakeLoreHub): Promise<{ origin: string; server: Server }> {
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url!, "http://x").pathname;
      if (path.startsWith("/api/")) {
        const r = await fake.fetch(req.url!);
        res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
        return;
      }
      const asset = path.startsWith("/assets/") ? readdirSync(join(dist, "assets")).find(n => path === `/assets/${n}`) : undefined;
      const file = asset ? join(dist, "assets", asset) : join(dist, "index.html");
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
    })();
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function large(page: Page): Promise<void> {
  console.log("\n# Part 2: made-up data near the limits");
  const fake = new FakeLoreHub();
  fake.addRepository("game", OLD_ID);
  const numbered = (n: number, change: (i: number) => boolean, tag: string) => Array.from({ length: n }, (_, i) => `${change(i) ? tag : "line"} ${i} ${"x".repeat(40)}`).join("\n") + "\n";
  // 900 changed lines spread over 10,000: an edit distance of 1,800 of the 2,000 allowed.
  const spread = (tag: string) => numbered(10_000, i => i % 11 === 0 && i < 9_900, tag);
  const base = fake.commit("game", "main", { "big.txt": spread("old") });
  const rev = fake.commit("game", "main", { "big.txt": spread("new") });

  // 2,000 files; as many events as fit into 4 MiB.
  const graph = { id: "1".repeat(32), name: "EventGraph" };
  const events = Array.from({ length: 1000 }, (_, n) => event(n, { kind: "node", graph, text: `Node added: Set Variable ${n} (EventGraph, 2 links)` }));
  const files = Array.from({ length: 2000 }, (_, i) => diffed(`Content/Characters/Enemies/BP_Enemy_${String(i).padStart(4, "0")}.uasset`, i < 10 ? { events } : { events: events.slice(0, 5) }));
  const r = report(base, files, { generation: gen(1) });
  fake.setReport("game", rev, r);
  fake.setDetail("game", rev, { changes: [...files.map(changeOf), { path: "big.txt", kind: "modified", contentChanged: true }] });
  const { origin, server } = await serveFake(fake);
  try {
    const path = `/api/repos/${SERVER}/game/revisions/${rev}/report`;
    const body = await (await fetch(origin + path)).text();
    measured("report response", `${(body.length / 1024 / 1024).toFixed(2)} MiB, ${files.length} files`);
    check(Buffer.byteLength(body) <= 4 * 1024 * 1024, "the made-up report fits what the API sends", body.length);
    const client = createApi(async () => new Response(body, { headers: { "content-type": "application/json" } }), new RepositoryIdentities());
    const times: number[] = [];
    for (let i = 0; i < 5; i++) { const t = performance.now(); await client.report(SERVER, "game", rev); times.push(performance.now() - t); }
    measured("reading, parsing and checking it in the client (Node, best and worst of 5)", `${ms(Math.min(...times))}, ${ms(Math.max(...times))}`);

    await page.goto(`${origin}/${SERVER}/game/revision/${rev}`);
    await page.untilText("2,000 files");
    const page_ = await page.eval<{ parse: number; tasks: number[]; nodes: number }>(`(async () => {
      const body = await (await fetch(${JSON.stringify(path)})).text();
      const t = performance.now(); JSON.parse(body); const parse = performance.now() - t;
      const tasks = await new Promise(r => { const o = new PerformanceObserver(l => r(l.getEntries().map(e => e.duration))); o.observe({ type: "longtask", buffered: true }); setTimeout(() => r([]), 500); });
      return { parse, tasks, nodes: document.querySelectorAll("*").length };
    })()`);
    measured("JSON.parse in the page", ms(page_.parse));
    measured("longest pauses of the page while it loaded (long tasks)", page_.tasks.map(ms).join(", "));
    measured("elements on the page", String(page_.nodes));
    check(page_.nodes < 80_000, "the page stays practical", page_.nodes);
    measured("opening the details of a file with 1,000 events (200 shown)", ms(await page.click("Show details", "Content/Characters/Enemies/BP_Enemy_0000.uasset")));
    check((await page.text()).includes("Showing 200 of 1000."), "200 of 1,000 events are shown");
    measured("showing all 1,000", ms(await page.click("Show all", "Content/Characters/Enemies/BP_Enemy_0000.uasset")));

    const before = performance.now();
    await page.click("Show text diff", "big.txt");
    await page.untilText("diff lines.");
    measured("text diff of 10,000 lines with 1,800 edits, on the page with both reads", ms(performance.now() - before));
    measured("showing all its rows", ms(await page.click("Show all", "big.txt")));
    check(page.problems.length === 0, "no script errors or failed requests", page.problems);
  } finally {
    server.closeAllConnections();
    server.close();
  }

  console.log("\n# Text diff alone (Node, the same engine as Chrome), median and worst of 15");
  const enc = new TextEncoder();
  const random = (n: number, seed: number) => Array.from({ length: n }, () => { seed = (seed * 1103515245 + 12345) % 2147483648; return `l${seed % 50}`; }).join("\n");
  const cases: Array<[string, string, string]> = [
    ["a 200-line file, one line changed", numbered(200, i => i === 90, "old"), numbered(200, i => i === 90, "new")],
    ["10,000 lines, 1,800 edits spread out", spread("old"), spread("new")],
    ["1,000 lines, all replaced (2,000 edits)", numbered(1000, () => true, "old"), numbered(1000, () => true, "new")],
    ["9,000 lines, all replaced (over the edit limit)", numbered(9000, () => true, "old"), numbered(9000, () => true, "new")],
    ["8,000 lines of 50 different lines at random", random(8000, 1), random(8000, 2)],
    ["2 MiB in 30,000 lines, one changed", numbered(30_000, i => i === 15_000, "old"), numbered(30_000, i => i === 15_000, "new")],
    ["2 MiB in one line", "x".repeat(2 * 1024 * 1024), "y".repeat(2 * 1024 * 1024)],
  ];
  for (const [what, a, b] of cases) {
    const [x, y] = [enc.encode(a), enc.encode(b)];
    const times: number[] = [];
    let d = diffText(x, y);
    for (let i = 0; i < 15; i++) { const t = performance.now(); d = diffText(x, y); times.push(performance.now() - t); }
    times.sort((p, q) => p - q);
    measured(what, `${ms(times[7]!)}, ${ms(times[14]!)} → ${d.kind === "diff" ? `${d.removedLines + d.addedLines} edits` : d.kind === "too-complex" ? `${d.kind} (${d.reason})` : d.kind}`);
  }
}

// ----------------------------------------------------------------

const browser = await startBrowser();
try {
  if (LORE_URL) await live(await Page.open(browser.port));
  else console.log("part 1 skipped: LOREHUB_LORE_URL is not set");
  await large(await Page.open(browser.port));
} finally {
  await browser.stop();
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
