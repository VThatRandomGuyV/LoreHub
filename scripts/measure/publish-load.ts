/**
 * Synthetic: how long does publishing one large runner result block the API's event loop,
 * done on the main thread versus in a worker thread? (Evidence for review finding F035 in
 * docs/design/report-processing-pipeline.md, section 10.2.) No Lore, no network.
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/publish-load.ts [--mib 15] [--runs 5]
 *
 * Builds one synthetic stored report of about `--mib` MiB (500 files of made-up change events;
 * no real asset). Per run and per mode it writes that envelope, with a new generation id, to a
 * spool file (not timed: the upload), then does what the proposed API would do with an uploaded
 * result: read the spool file, JSON.parse, validateStoredReport, check the generation,
 * KeyLock.acquire, publishReport of the uploaded bytes (temp file, fsync, rename, replace),
 * release. Modes:
 *
 *   inline   all of it on the main thread (what a naive result route would do)
 *   thread   all of it in a worker_threads Worker; the main thread awaits its result and its exit
 *
 * Meanwhile the main thread runs a 1 ms timer and records how late each tick fires: the
 * longest pause a browser request on the same event loop would see. Timer resolution is
 * about 15.6 ms on Windows and 1 ms on Linux, so pauses below that are not resolved. Everything is made under the OS temp directory and removed at the end
 * (no other process uses it).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { KeyLock, PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, validateStoredReport, type ReportKey } from "@lorehub/report-store";
import { releaseOwned } from "./ownership.ts";

interface Job { spool: string; storeDir: string; key: ReportKey; generation: string }
interface Done { ok: boolean; reason?: string; parseMs: number; validateMs: number; publishMs: number }

/** The work the API would do for one result, timed by phase. */
async function publishOne(job: Job): Promise<Done> {
  const t0 = performance.now();
  const bytes = readFileSync(job.spool);
  const value = JSON.parse(bytes.toString("utf8")) as unknown;
  const t1 = performance.now();
  const valid = validateStoredReport(value, job.key);
  const t2 = performance.now();
  if (valid.ok && (value as { generation?: unknown }).generation !== job.generation) return { ok: false, reason: "generation", parseMs: t1 - t0, validateMs: t2 - t1, publishMs: 0 };
  if (!valid.ok) return { ok: false, reason: valid.reason, parseMs: t1 - t0, validateMs: t2 - t1, publishMs: 0 };
  const store = ReportStore.open(job.storeDir, { create: true });
  const lock = KeyLock.acquire(store, job.key, job.generation);
  try {
    await publishReport(store, job.key, job.generation, bytes, { replace: true });
  } finally {
    lock.release();
  }
  return { ok: true, parseMs: t1 - t0, validateMs: t2 - t1, publishMs: performance.now() - t2 };
}

if (!isMainThread) {
  parentPort!.postMessage(await publishOne(workerData as Job));
  process.exit(0);
}

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};
const targetMiB = arg("mib", 15);
const runs = arg("runs", 5);

const key: ReportKey = { server: "0123456789abcdef", repositoryId: "5".repeat(32), revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION };
const BASE = "c".repeat(64);

/** A made-up envelope of about `mib` MiB: 500 diffed files, the same number of events each. */
function envelope(mib: number): string {
  const make = (eventsPerFile: number) => {
    const files = Array.from({ length: 500 }, (_, f) => {
      const changes = Array.from({ length: eventsPerFile }, (_, n) => ({
        op: "changed", kind: "node", name: `Node ${n}`, text: `Node changed: Node ${n} in graph ${f % 7}`,
        graph: { id: `graph-${f % 7}`, name: "EventGraph" }, before: { value: "a".repeat(24) }, after: { value: "b".repeat(24) },
      }));
      return {
        path: `Content/Synthetic/Asset_${String(f).padStart(4, "0")}.uasset`, kind: "modified", contentChanged: true,
        before: { path: `Content/Synthetic/Asset_${String(f).padStart(4, "0")}.uasset`, contentId: "content-id-before" },
        after: { path: `Content/Synthetic/Asset_${String(f).padStart(4, "0")}.uasset`, contentId: "content-id-after" },
        processing: {
          status: "diffed", handler: "uasset-diff",
          output: {
            status: "ok", summary: [`${eventsPerFile} changes`], warnings: [],
            result: { status: "ok", before: { class: "Blueprint", path: "/Game/Synthetic" }, after: { class: "Blueprint" }, changes, warnings: [], identical: false },
          },
        },
      };
    });
    return JSON.stringify({
      schema: STORED_REPORT_SCHEMA, key, generation: "0".repeat(32),
      processor: { version: PROCESSOR_VERSION, handlers: ["uasset-diff"], client: "@lore-vcs/sdk 0.14.0" },
      limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
      generatedAt: Date.now(), durationMs: 1000,
      report: {
        schema: "lorehub.commit-report/v1",
        source: { system: "lore", client: "@lore-vcs/sdk 0.14.0", access: "bare clone", server: "lore://synthetic.example.test:1" },
        repository: { id: key.repositoryId, name: "synthetic", defaultBranch: "main", url: "lore://synthetic.example.test:1/synthetic" },
        revision: { id: key.revision, number: 2, parents: [BASE], base: BASE },
        status: "ok", files, warnings: [],
      },
    });
  };
  const perEvent = (make(20).length - make(10).length) / (10 * 500);
  return make(Math.max(1, Math.round((mib * 1024 * 1024 - make(0).length) / (perEvent * 500))));
}

/** Runs `work` while a 1 ms timer measures how late the main thread's ticks fire. */
async function measured(work: () => Promise<Done>) {
  let maxLate = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLate = Math.max(maxLate, now - last - 1);
    last = now;
  }, 1);
  const rss0 = process.memoryUsage().rss;
  const t = performance.now();
  const done = await work();
  const totalMs = performance.now() - t;
  const rssDeltaMiB = (process.memoryUsage().rss - rss0) / 1048576;
  // A blocked timer fires late only once the loop is free again: let it fire before reading.
  await new Promise(r => setTimeout(r, 50));
  clearInterval(timer);
  const r = (n: number) => Math.round(n);
  return {
    ok: done.ok, reason: done.reason, totalMs: r(totalMs),
    phasesMs: { parse: r(done.parseMs), validate: r(done.validateMs), publish: r(done.publishMs) },
    mainThreadMaxPauseMs: r(maxLate),
    mainRssDeltaMiB: r(rssDeltaMiB),
  };
}

const dir = mkdtempSync(join(tmpdir(), "lorehub-publish-load-"));
try {
  const spool = join(dir, "spool.json");
  const text = envelope(targetMiB);
  const storeDir = join(dir, "store");
  const results: Record<string, unknown>[] = [];
  for (let run = 1; run <= runs; run++) {
    for (const mode of ["inline", "thread"] as const) {
      const job: Job = { spool, storeDir, key, generation: randomBytes(16).toString("hex") };
      writeFileSync(spool, text.replace(`"generation":"${"0".repeat(32)}"`, `"generation":"${job.generation}"`));
      const work = mode === "inline"
        ? () => publishOne(job)
        : () => new Promise<Done>((resolve, reject) => {
          // Settles only on the thread's exit: a message alone does not mean the thread is done,
          // and a thread that exits without one (or with an error) is a failure, not a hang.
          const w = new Worker(new URL(import.meta.url), { workerData: job });
          let done: Done | null = null;
          let error: unknown = null;
          w.once("message", (m: Done) => { done = m; });
          w.once("error", e => { error = e; });
          w.once("exit", code => {
            if (done && !error && code === 0) resolve(done);
            else reject(error ?? new Error(`publisher thread exited ${code} without a result`));
          });
        });
      results.push({ run, mode, ...(await measured(work)) });
    }
  }
  const pick = (mode: string, f: string) => results.filter(r => r.mode === mode).map(r => r[f] as number).sort((a, b) => a - b);
  const med = (a: number[]) => a[Math.floor(a.length / 2)];
  console.log(JSON.stringify({
    platform: process.platform, node: process.version, envelopeMiB: Math.round(text.length / 1048576 * 10) / 10, runs,
    summary: Object.fromEntries(["inline", "thread"].map(m => [m, {
      totalMsMedian: med(pick(m, "totalMs")), mainThreadMaxPauseMsMedian: med(pick(m, "mainThreadMaxPauseMs")),
      mainThreadMaxPauseMsMax: pick(m, "mainThreadMaxPauseMs").at(-1),
    }])),
    results,
  }, null, 2));
} finally {
  releaseOwned([{ path: dir }]);
}
