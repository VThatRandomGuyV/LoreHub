/**
 * Measurement wrapper around the real report worker (apps/cli/src/report/worker.ts).
 * `scripts/measure/pipeline.ts generate` passes it to `generateReport` as `workerScript`.
 * It changes nothing the worker does; it only observes, and appends one JSON line to the
 * file named by LOREHUB_MEASURE_OUT when the worker exits:
 *
 *   maxRssKiB        peak resident set (Linux getrusage) / peak working set (Windows), so it
 *                    includes native memory (lorelib) as well as the V8 heap
 *   peak*            the largest values seen by sampling process.memoryUsage() every 20 ms
 *   lore             per Lore operation: calls, total and longest duration (observeLoreCalls)
 *   cloneBytes       bytes of the bare clone right after `repository clone` finished
 *   downloadedBytes  bytes of every content file `file write` produced (read, then deleted)
 *   instanceMaxBytes with LOREHUB_MEASURE_INSTANCE=1: the largest size of the clone after any
 *                    `file write` (does Lore keep fetched content in the clone?); slower
 *
 * Disk walks happen inside the worker and add to its duration; `walkMs` says by how much.
 * Nothing here is used outside measurements.
 */
import { appendFileSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { observeLoreCalls } from "@lorehub/lore-client";
// A static import: the worker must attach its own "message" listener in the same tick as
// ours, or the single job message is delivered before the worker can receive it.
import "../../apps/cli/src/report/worker.ts";

const OUT = process.env.LOREHUB_MEASURE_OUT;
const started = Date.now();
let workDir: string | null = null;
let cloneBytes = 0;
let cloneFiles = 0;
let downloadedBytes = 0;
let walkMs = 0;
let instanceMaxBytes = 0;
const WATCH_INSTANCE = process.env.LOREHUB_MEASURE_INSTANCE === "1";
const peak = { rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 };
const lore = new Map<string, { calls: number; totalMs: number; maxMs: number; failed: number }>();
const firstCall = new Map<string, number>();

function sample(): void {
  const m = process.memoryUsage();
  peak.rss = Math.max(peak.rss, m.rss);
  peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
  peak.external = Math.max(peak.external, m.external);
  peak.arrayBuffers = Math.max(peak.arrayBuffers, m.arrayBuffers);
}
setInterval(sample, 20).unref();

/** Bytes and files under `dir` (no links followed). */
function walk(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { bytes, files };
  }
  for (const name of entries) {
    const p = join(dir, name);
    const s = lstatSync(p, { throwIfNoEntry: false });
    if (!s) continue;
    if (s.isDirectory()) {
      const sub = walk(p);
      bytes += sub.bytes;
      files += sub.files;
    } else {
      bytes += s.size;
      files += 1;
    }
  }
  return { bytes, files };
}

process.once("message", (job: unknown) => {
  if (job && typeof job === "object" && typeof (job as { workDir?: unknown }).workDir === "string") workDir = (job as { workDir: string }).workDir;
});

observeLoreCalls(event => {
  if (event.phase !== "finished") return;
  const s = lore.get(event.operation) ?? { calls: 0, totalMs: 0, maxMs: 0, failed: 0 };
  s.calls += 1;
  s.totalMs += event.durationMs;
  s.maxMs = Math.max(s.maxMs, event.durationMs);
  if (event.code !== 0) s.failed += 1;
  lore.set(event.operation, s);
  if (!firstCall.has(event.operation)) firstCall.set(event.operation, Date.now() - started);
  if (!workDir) return;
  const t = performance.now();
  if (event.operation === "repository clone" && event.code === 0) {
    const w = walk(join(workDir, "instance"));
    cloneBytes = w.bytes;
    cloneFiles = w.files;
  } else if (event.operation === "file write" && event.code === 0) {
    // readWritten stats and deletes the file after this callback returns.
    for (const name of readdirSync(workDir)) {
      if (name.startsWith("content-")) downloadedBytes += lstatSync(join(workDir, name), { throwIfNoEntry: false })?.size ?? 0;
    }
    if (WATCH_INSTANCE) instanceMaxBytes = Math.max(instanceMaxBytes, walk(join(workDir, "instance")).bytes);
  }
  walkMs += performance.now() - t;
});

process.on("exit", code => {
  sample();
  if (!OUT) return;
  const r = process.resourceUsage();
  const round = (n: number) => Math.round(n * 10) / 10;
  appendFileSync(OUT, JSON.stringify({
    pid: process.pid,
    exitCode: code,
    startedAt: started,
    exitedAt: Date.now(),
    maxRssKiB: r.maxRSS,
    userCpuMs: Math.round(r.userCPUTime / 1000),
    systemCpuMs: Math.round(r.systemCPUTime / 1000),
    peakRssBytes: peak.rss,
    peakHeapUsedBytes: peak.heapUsed,
    peakExternalBytes: peak.external,
    peakArrayBuffersBytes: peak.arrayBuffers,
    cloneBytes, cloneFiles, downloadedBytes, ...(WATCH_INSTANCE && { instanceMaxBytes }),
    walkMs: round(walkMs),
    lore: Object.fromEntries([...lore].map(([op, s]) => [op, { ...s, totalMs: round(s.totalMs), maxMs: round(s.maxMs), firstFinishedAtMs: firstCall.get(op) }])),
  }) + "\n");
});

