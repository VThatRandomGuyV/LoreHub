/**
 * Workload measurements for the report processing design
 * (docs/design/report-processing-pipeline.md, evidence in docs/design/report-processing-measurements.md).
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/pipeline.ts <command> [options]
 *
 *   browse      --url lore://host:port/<repo> [--runs 4]
 *               Cold and warm browsing. Each run is a fresh process. Run 1 starts with an empty
 *               data directory (no clone); later runs reuse it (clone on disk, new process).
 *               Each operation runs twice per process: "first" and "again".
 *   generate    --url … --repository-id <32 hex> --revision <64 hex> [--runs 3]
 *               The real generator (generateReport) with the real worker wrapped by
 *               worker-probe.ts: wall time, worker peak memory incl. native, Lore calls,
 *               clone and download bytes, stored report bytes, time after the worker exits.
 *   concurrent  --url … --repository-id … --revision … [--seconds 20] [--parallel 1]
 *               Browsing latency in this process (LoreBrowser, warm clone) with no generation,
 *               then while `--parallel` generator CLI processes run back to back.
 *   storage     <stored report file>…
 *               Bytes per stored report, per file entry and per event.
 *
 * Read-only against Lore: it clones, lists and reads; it never pushes. All stores and data
 * directories are made under the OS temp directory and removed at the end. Prints one JSON
 * document on stdout; progress goes to stderr.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, lstatSync, readdirSync, existsSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem, arch } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { LoreBrowser, observeLoreCalls, parseRepositoryUrl } from "@lorehub/lore-client";
import { generateReport } from "../../apps/cli/src/report/generate.ts";
import { DEFAULT_REPORT_LIMITS } from "../../apps/cli/src/lorehub-lore.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const probe = fileURLToPath(new URL("./worker-probe.ts", import.meta.url));
const self = fileURLToPath(import.meta.url);
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings"];

const [command, ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!;
  if (a.startsWith("--")) flags.set(a, rest[++i] ?? "");
  else positional.push(a);
}
const need = (f: string) => {
  const v = flags.get(f);
  if (!v) usage(`${f} is required`);
  return v!;
};
const num = (f: string, d: number) => (flags.has(f) ? Number(flags.get(f)) : d);
function usage(message: string): never {
  console.error(`${message}\nsee the header of scripts/measure/pipeline.ts`);
  process.exit(2);
}
const progress = (line: string) => console.error(`[measure] ${line}`);
const r1 = (n: number) => Math.round(n * 10) / 10;

function stats(values: number[]) {
  if (!values.length) return { n: 0 };
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!;
  return { n: s.length, min: r1(s[0]!), p50: r1(q(0.5)), p95: r1(q(0.95)), max: r1(s[s.length - 1]!), mean: r1(s.reduce((a, b) => a + b, 0) / s.length) };
}

function dirBytes(dir: string): number {
  let bytes = 0;
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const s = lstatSync(join(dir, name));
    bytes += s.isDirectory() ? dirBytes(join(dir, name)) : s.size;
  }
  return bytes;
}

const environment = () => ({
  platform: platform(), release: release(), arch: arch(), node: process.version,
  cpus: cpus().length, memoryGiB: r1(totalmem() / 2 ** 30), uid: process.getuid?.() ?? null,
});

/** Operation durations of one process, against the server that hosts `url`. */
async function browseOnce(url: string, dataDir: string) {
  const { serverUrl, name } = parseRepositoryUrl(url);
  const native: { operation: string; durationMs: number }[] = [];
  observeLoreCalls(e => { if (e.phase === "finished") native.push({ operation: e.operation, durationMs: r1(e.durationMs) }); });
  const hadClone = existsSync(join(dataDir, "clones"));
  let t = performance.now();
  const browser = LoreBrowser.open({ dataDir, servers: [{ id: "m", url: serverUrl }] });
  const openMs = performance.now() - t;
  const ops: Record<string, { firstMs: number; againMs: number }> = {};
  const time = async <T>(op: string, fn: () => Promise<T>): Promise<T> => {
    t = performance.now();
    const first = await fn();
    const firstMs = performance.now() - t;
    t = performance.now();
    await fn();
    ops[op] = { firstMs: r1(firstMs), againMs: r1(performance.now() - t) };
    return first;
  };
  try {
    await time("repositories", () => browser.repositories("m"));
    const branches = await time("branches", () => browser.branches("m", name));
    const head = (branches.branches.find(b => b.isDefault) ?? branches.branches[0])!.latestRevision;
    await time("history", () => browser.history("m", name, head, { limit: 30 }));
    await time("revision", () => browser.revision("m", name, head));
    await time("tree", () => browser.tree("m", name, head, ""));
  } finally {
    await browser.close();
  }
  const slowest = [...native].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  return { hadClone, openMs: r1(openMs), ops, slowestNativeCalls: slowest, nativeCalls: native.length, dataDirBytes: dirBytes(dataDir) };
}

async function browse() {
  const url = need("--url");
  const runs = num("--runs", 4);
  const dataDir = mkdtempSync(join(tmpdir(), "lorehub-measure-browse-"));
  const results = [];
  try {
    for (let i = 0; i < runs; i++) {
      progress(`browse run ${i + 1}/${runs} (${i === 0 ? "empty data directory" : "existing clone"}), fresh process`);
      const t = performance.now();
      const child = spawnSync(process.execPath, [...NODE_FLAGS, self, "browse-once", "--url", url, "--data-dir", dataDir], { cwd: root, encoding: "utf8", maxBuffer: 16 * 2 ** 20 });
      if (child.status !== 0) throw new Error(`browse-once failed (${child.status}): ${child.stderr.slice(-2000)}`);
      results.push({ run: i + 1, processWallMs: r1(performance.now() - t), ...JSON.parse(child.stdout) });
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return { command: "browse", environment: environment(), runs: results };
}

async function generate() {
  const url = need("--url");
  const repositoryId = need("--repository-id");
  const revision = need("--revision");
  const runs = num("--runs", 3);
  const store = mkdtempSync(join(tmpdir(), "lorehub-measure-store-"));
  const out = join(mkdtempSync(join(tmpdir(), "lorehub-measure-probe-")), "probe.jsonl");
  process.env.LOREHUB_MEASURE_OUT = out;
  const results = [];
  try {
    for (let i = 0; i < runs; i++) {
      progress(`generate run ${i + 1}/${runs}`);
      const lines: string[] = [];
      let published = "";
      let workerStartedAt = 0;
      const t = performance.now();
      const startedAt = Date.now();
      const code = await generateReport(
        { url, repositoryId, revision, store, replace: true, limits: { ...DEFAULT_REPORT_LIMITS } },
        {
          workerScript: probe,
          log: line => lines.push(line),
          out: line => { published = line; },
          onWorkerStart: () => { workerStartedAt = Date.now(); },
        },
      );
      const endedAt = Date.now();
      const records = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
      const w = records[records.length - 1];
      const path = /^published (.+?) \(generation/.exec(published)?.[1];
      results.push({
        run: i + 1, exitCode: code, totalMs: r1(performance.now() - t),
        beforeWorkerMs: workerStartedAt ? workerStartedAt - startedAt : null,
        workerMs: w ? w.exitedAt - w.startedAt : null,
        afterWorkerExitMs: w ? endedAt - w.exitedAt : null,
        stored: path ? (i === 0 ? analyzeStored(path) : { bytes: statSync(path).size }) : null,
        published: published.replace(/^published .+? \(/, "("),
        worker: w ?? null,
        log: code === 0 ? undefined : lines.slice(-5),
      });
      rmSync(out, { force: true });
    }
  } finally {
    for (const d of [store, dirname(out)]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return { command: "generate", environment: environment(), limits: DEFAULT_REPORT_LIMITS, runs: results };
}

/** One generation through the CLI, as a separate process (as a runner would run it). */
function cliGeneration(url: string, repositoryId: string, revision: string, store: string): Promise<{ ms: number; code: number | null; line: string }> {
  return new Promise(resolve => {
    const t = performance.now();
    const child = spawn(process.execPath, [...NODE_FLAGS, join(root, "apps/cli/src/lorehub-lore.ts"), "report",
      "--url", url, "--repository-id", repositoryId, "--revision", revision, "--store", store, "--replace"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    // stderr must not be the null device: on Windows a process that loaded the Lore SDK then
    // exits 127 (see the measurements document), so it is piped and discarded here.
    let stdout = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.resume();
    child.on("exit", code => resolve({ ms: r1(performance.now() - t), code, line: stdout.trim().replace(/^published .+? \(/, "(") }));
  });
}

async function concurrent() {
  const url = need("--url");
  const repositoryId = need("--repository-id");
  const revision = need("--revision");
  const seconds = num("--seconds", 20);
  const parallel = num("--parallel", 1);
  const { serverUrl, name } = parseRepositoryUrl(url);
  const dataDir = mkdtempSync(join(tmpdir(), "lorehub-measure-concurrent-"));
  const stores = Array.from({ length: parallel }, () => mkdtempSync(join(tmpdir(), "lorehub-measure-cstore-")));
  const browser = LoreBrowser.open({ dataDir, servers: [{ id: "m", url: serverUrl }] });
  try {
    const head = (await browser.branches("m", name)).branches.find(b => b.isDefault)!.latestRevision;
    // Warm up: clone and first calls.
    await browser.revision("m", name, head);
    await browser.tree("m", name, head, "");
    await browser.history("m", name, head, { limit: 30 });

    /** Page views (repository list, as each report lookup makes; revision detail; root tree; history) until `stop()` is true. */
    async function pageViews(stop: () => boolean) {
      const per: Record<string, number[]> = { repositories: [], revision: [], tree: [], history: [], page: [] };
      const loop = monitorEventLoopDelay({ resolution: 10 });
      loop.enable();
      while (!stop()) {
        const p = performance.now();
        for (const [op, fn] of [
          ["repositories", () => browser.repositories("m")],
          ["revision", () => browser.revision("m", name, head)],
          ["tree", () => browser.tree("m", name, head, "")],
          ["history", () => browser.history("m", name, head, { limit: 30 })],
        ] as const) {
          const t = performance.now();
          await fn();
          per[op]!.push(performance.now() - t);
        }
        per.page!.push(performance.now() - p);
      }
      loop.disable();
      return {
        latencyMs: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, stats(v)])),
        eventLoopDelayMs: { p50: r1(loop.percentile(50) / 1e6), p99: r1(loop.percentile(99) / 1e6), max: r1(loop.max / 1e6) },
      };
    }

    progress(`baseline: ${seconds} s of page views, no generation`);
    let end = Date.now() + seconds * 1000;
    const baseline = await pageViews(() => Date.now() > end);

    progress(`loaded: ${seconds} s of page views while ${parallel} generator process(es) run back to back`);
    end = Date.now() + seconds * 1000;
    const generations: { ms: number; code: number | null; line: string }[] = [];
    let generating = true;
    const runners = stores.map(async store => {
      while (generating) generations.push(await cliGeneration(url, repositoryId, revision, store));
    });
    const loaded = await pageViews(() => Date.now() > end);
    generating = false;
    await Promise.all(runners);
    return {
      command: "concurrent", environment: environment(), seconds, parallel, baseline, loaded,
      generations: { ...stats(generations.map(g => g.ms)), failures: generations.filter(g => g.code !== 0).length, sample: generations[0]?.line },
    };
  } finally {
    await browser.close();
    for (const d of [dataDir, ...stores]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** Bytes of a stored report: in all, per status (files, bytes, events) and outside the file entries. */
function analyzeStored(path: string) {
  const bytes = statSync(path).size;
  const envelope = JSON.parse(readFileSync(path, "utf8"));
  const files: { processing: { status: string; output?: { result?: { changes?: unknown[] } } } }[] = envelope.report.files;
  const byStatus: Record<string, { files: number; bytes: number; events: number }> = {};
  for (const f of files) {
    const s = (byStatus[f.processing.status] ??= { files: 0, bytes: 0, events: 0 });
    s.files += 1;
    s.bytes += Buffer.byteLength(JSON.stringify(f));
    s.events += f.processing.output?.result?.changes?.length ?? 0;
  }
  return { bytes, files: files.length, outsideFileEntriesBytes: bytes - Object.values(byStatus).reduce((a, s) => a + s.bytes, 0), byStatus };
}

function storage() {
  if (!positional.length) usage("give one or more stored report files");
  return { command: "storage", reports: positional.map(analyzeStored) };
}

let result: unknown;
switch (command) {
  case "browse-once": {
    const url = need("--url");
    result = await browseOnce(url, need("--data-dir"));
    break;
  }
  case "browse": result = await browse(); break;
  case "generate": result = await generate(); break;
  case "concurrent": result = await concurrent(); break;
  case "storage": result = storage(); break;
  default: usage(`unknown command ${command ?? "(none)"}`);
}
console.log(JSON.stringify(result, null, 2));
