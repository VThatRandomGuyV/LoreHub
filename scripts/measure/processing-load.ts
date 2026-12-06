/**
 * Mixed load on the stage 4a processing API (A35.4, with A35.3 and A35.7 beside it). Synthetic:
 * no Lore server (the API's Lore calls are answered by the tests' fake browser), no real asset.
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/processing-load.ts [--seconds 60] [--idle 20] [--runners 1] [--mib 15.9]
 *
 * The API runs in its own process (apps/api/test/processing/fixtures/api-child.ts: the real
 * start-up, three listeners and the publisher thread) on a new temporary directory, removed at the
 * end. That process samples its own event-loop delay (monitorEventLoopDelay, 1 ms resolution)
 * and memory; this script asks for them every 500 ms.
 *
 *   1. idle: a browsing loop (one page view = repository list, revision detail, a small report
 *      lookup, each a separate GET on the browser listener) for --idle seconds, nothing else.
 *   2. loaded: the same browsing loop for --seconds while --runners fake runners (each in a
 *      worker thread of this script, so building payloads does not slow the browsing client)
 *      loop: enqueue a new revision through the admin listener, claim, upload a result of about
 *      --mib MiB, and on 503 / 409 result_in_progress resend the same bytes after Retry-After
 *      (the I10 receipt rules from @lorehub/jobs), heartbeating before each resend.
 *   3. drain: wait until nothing is publishing, then count jobs and spool files.
 *   4. A35.7: five lookups of a published report of about --mib MiB, one after another (last,
 *      so that their garbage is not counted against the uploads' main-thread heap, A35.3).
 *
 * Prints one JSON object: the measured values and the A35.4 proposed thresholds beside them.
 * Browsing times include this client's own HTTP handling; bodies are counted, never parsed.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { classifyResultAnswer, resendDelayMs, LOCAL_LEASE_MS } from "@lorehub/jobs";
import { ApiChild, writeConfig } from "../../apps/api/test/processing/child.ts";
import { call, makeConfig, sha256, type Claim } from "../../apps/api/test/processing/harness.ts";
import { diffed, envelope, event, rev } from "../../apps/api/test/report-fixtures.ts";
import { MAX_STORED_BYTES } from "@lorehub/report-store";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};

/** 500 diffed files with enough events each for an envelope of about `mib` MiB (under 16 MiB). */
function bigFiles(mib: number) {
  const files = (perFile: number) => Array.from({ length: 500 }, (_, f) =>
    diffed(`Content/Synthetic/Asset_${String(f).padStart(4, "0")}.uasset`, Array.from({ length: perFile }, (_, n) => event(n, { graph: { id: `graph-${f % 7}`, name: "EventGraph" } }))));
  const size = (perFile: number) => JSON.stringify(envelope(files(perFile))).length;
  const base = size(0), perEvent = (size(20) - size(10)) / (10 * 500);
  let perFile = Math.floor((Math.min(mib * 1048576, MAX_STORED_BYTES - 65536) - base) / (perEvent * 500));
  while (size(perFile) > MAX_STORED_BYTES - 4096) perFile--;
  return files(perFile);
}

// ---------------------------------------------------------------- the fake runner (worker thread)

interface RunnerJob { runnerUrl: string; adminUrl: string; adminToken: string; runnerToken: string; serverKey: string; mib: number; until: number; firstRevision: number; stride: number }
interface RunnerTally { uploads: number; accepted: number; statuses: Record<string, number>; resends: number; discarded: number; bytes: number; uploadMs: number[]; errors: string[] }

async function runnerLoop(job: RunnerJob): Promise<RunnerTally> {
  const tally: RunnerTally = { uploads: 0, accepted: 0, statuses: {}, resends: 0, discarded: 0, bytes: 0, uploadMs: [], errors: [] };
  const files = bigFiles(job.mib);
  const runnerHeaders = { authorization: `Bearer ${job.runnerToken}`, "x-lorehub-protocol": "1" };
  for (let n = job.firstRevision; Date.now() < job.until; n += job.stride) {
    const enq = await call(job.adminUrl, "POST", "/admin/v1/jobs", { headers: { authorization: `Bearer ${job.adminToken}` }, body: { server: "local", repository: "game", revision: rev(n) } });
    if (enq.status !== 201) { tally.errors.push(`enqueue ${enq.status} ${enq.text}`); break; }
    const sent = Date.now();
    const claimed = await call(job.runnerUrl, "POST", "/runner/v1/claim", { headers: runnerHeaders, body: { protocol: 1, processorVersion: "1", handlers: ["uasset-diff"], servers: [job.serverKey] } });
    if (claimed.status !== 200) { tally.errors.push(`claim ${claimed.status} ${claimed.text}`); break; }
    const c = claimed.body as Claim;
    let leaseValidUntil = sent + LOCAL_LEASE_MS;
    const bytes = Buffer.from(JSON.stringify(envelope(files, { key: { ...c.job.key }, generation: c.generation })));
    const headers = { ...runnerHeaders, "content-type": "application/octet-stream", "x-lorehub-lease-token": c.leaseToken, "x-lorehub-digest": sha256(bytes) };
    for (let resend = 0; ; resend++) {
      const t = performance.now();
      const answer = await call(job.runnerUrl, "POST", `/runner/v1/jobs/${c.job.id}/result`, { headers, body: bytes }).catch(() => null);
      tally.uploads++;
      tally.uploadMs.push(performance.now() - t);
      const status = answer ? String(answer.status) + (answer.body?.code ? ` ${answer.body.code}` : "") : "no answer";
      tally.statuses[status] = (tally.statuses[status] ?? 0) + 1;
      const receipt = classifyResultAnswer(answer ? { kind: "answer", status: answer.status, code: answer.body?.code ?? null } : { kind: "no_answer" }, Date.now() < leaseValidUntil);
      if (receipt === "done") { tally.accepted++; tally.bytes += bytes.length; break; }
      if (receipt !== "resend") { tally.discarded++; break; }
      const retryAfter = answer?.headers["retry-after"] === undefined ? null : Number(answer.headers["retry-after"]);
      const delay = resendDelayMs({ attempt: resend + 1, retryAfterSeconds: retryAfter, now: Date.now(), leaseValidUntil });
      if (delay === null) { tally.discarded++; break; }
      tally.resends++;
      await new Promise(r => setTimeout(r, delay));
      const beat = Date.now();
      const hb = await call(job.runnerUrl, "POST", `/runner/v1/jobs/${c.job.id}/heartbeat`, { headers: runnerHeaders, body: { leaseToken: c.leaseToken, progress: { files: 500 } } });
      if (hb.status === 200 && hb.body?.state !== "publishing") leaseValidUntil = beat + LOCAL_LEASE_MS;
    }
  }
  return tally;
}

if (!isMainThread) {
  parentPort!.postMessage(await runnerLoop(workerData as RunnerJob));
  process.exit(0);
}

// ---------------------------------------------------------------- the browsing client (main thread)

/** One GET on a new connection; the time to the last body byte. Bodies are counted, not parsed. */
function get(base: string, path: string): Promise<{ status: number; ms: number; bytes: number }> {
  const url = new URL(path, base);
  const t = performance.now();
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "GET", agent: false }, res => {
      let bytes = 0;
      res.on("data", (c: Buffer) => { bytes += c.length; });
      res.on("end", () => resolve({ status: res.statusCode!, ms: performance.now() - t, bytes }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

const pct = (values: number[], p: number) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
};
const r1 = (n: number | null) => n === null ? null : Math.round(n * 10) / 10;
const mib = (n: number) => Math.round((n / 1048576) * 10) / 10;

async function browse(base: string, ms: number) {
  const pages: number[] = [], requests: Record<string, number[]> = { repositories: [], revision: [], report: [] };
  const statuses: Record<string, number> = {};
  const until = performance.now() + ms;
  while (performance.now() < until) {
    const t = performance.now();
    for (const [name, path] of [["repositories", "/api/servers/local/repositories"], ["revision", `/api/repos/local/game/revisions/${rev(0)}`], ["report", `/api/repos/local/game/revisions/${rev(0)}/report`]] as const) {
      const answer = await get(base, path);
      requests[name]!.push(answer.ms);
      statuses[answer.status] = (statuses[answer.status] ?? 0) + 1;
    }
    pages.push(performance.now() - t);
  }
  return {
    pageViews: pages.length, pageMs: { p50: r1(pct(pages, 50)), p95: r1(pct(pages, 95)), p99: r1(pct(pages, 99)), max: r1(Math.max(...pages)) },
    requestP50Ms: Object.fromEntries(Object.entries(requests).map(([k, v]) => [k, r1(pct(v, 50))])), statuses,
  };
}

/** Samples the API process's stats every 500 ms while `work` runs. */
async function sampled<T>(child: ApiChild, work: () => Promise<T>) {
  const samples: any[] = [];
  await child.stats(); // resets the delay histogram
  let running = true;
  const sampling = (async () => {
    while (running) {
      await new Promise(r => setTimeout(r, 500));
      samples.push(await child.stats());
    }
  })();
  const result = await work();
  running = false;
  await sampling;
  samples.push(await child.stats());
  return {
    result,
    api: {
      maxPauseMs: r1(Math.max(...samples.map(s => s.maxDelayMs))), worstP99DelayMs: r1(Math.max(...samples.map(s => s.p99DelayMs))),
      maxRssMiB: mib(Math.max(...samples.map(s => s.rss))), maxHeapUsedMiB: mib(Math.max(...samples.map(s => s.heapUsed))),
      maxExternalMiB: mib(Math.max(...samples.map(s => s.external))), maxArrayBuffersMiB: mib(Math.max(...samples.map(s => s.arrayBuffers))),
      lastRssMiB: mib(samples.at(-1).rss),
      maxPublisherPending: Math.max(...samples.map(s => s.processing?.publisher?.pending ?? 0)),
      maxReservedBytesMiB: mib(Math.max(...samples.map(s => s.processing?.capacity?.bytes ?? 0))),
      peak: samples.at(-1).processing?.capacity?.peak ?? null, leaked: samples.at(-1).processing?.capacity?.leaked ?? null, publisherStarts: samples.at(-1).processing?.publisher?.starts ?? null, publisherFailures: samples.at(-1).processing?.publisher?.failures ?? null,
    },
  };
}

const seconds = arg("seconds", 60), idleSeconds = arg("idle", 20), runners = arg("runners", 1), targetMiB = arg("mib", 15.9);
const dir = mkdtempSync(join(tmpdir(), "lorehub-processing-load-"));
const child = new ApiChild(writeConfig(dir, await makeConfig(dir)), { LOREHUB_LOG_LEVEL: "warn" });
try {
  const ready = await child.ready();
  const { readFileSync } = await import("node:fs");
  const adminToken = readFileSync(ready.adminTokenPath, "utf8").trim();
  const admin = (method: string, path: string, body?: object) => call(ready.adminUrl, method, path, { headers: { authorization: `Bearer ${adminToken}` }, ...(body && { body }) });
  const tokens: string[] = [];
  for (let i = 0; i < runners + 1; i++) {
    const added = await admin("POST", "/admin/v1/runners", { name: `load-${i}`, servers: ["local"] });
    if (added.status !== 201) throw new Error(`runner add: ${added.status} ${added.text}`);
    tokens.push(added.body.token);
  }
  const serverKey = (await admin("GET", "/admin/v1/runners")).body.runners[0].servers[0] as string;

  // Two published reports first: a small one (the browsing loop) and a large one (A35.7), through
  // the same protocol, by a one-off runner in this thread.
  const publish = async (revision: number, files: ReturnType<typeof bigFiles> | undefined) => {
    await admin("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: rev(revision) });
    const h = { authorization: `Bearer ${tokens[runners]}`, "x-lorehub-protocol": "1" };
    const c = (await call(ready.runnerUrl, "POST", "/runner/v1/claim", { headers: h, body: { protocol: 1, processorVersion: "1", handlers: ["uasset-diff"], servers: [serverKey] } })).body as Claim;
    const bytes = Buffer.from(JSON.stringify(envelope(files, { key: c.job.key, generation: c.generation })));
    const r = await call(ready.runnerUrl, "POST", `/runner/v1/jobs/${c.job.id}/result`, { headers: { ...h, "content-type": "application/octet-stream", "x-lorehub-lease-token": c.leaseToken, "x-lorehub-digest": sha256(bytes) }, body: bytes });
    if (r.status !== 202) throw new Error(`publish: ${r.status} ${r.text}`);
    for (let i = 0; ; i++) {
      const job = await admin("GET", `/admin/v1/jobs/${c.job.id}`);
      if (job.body.job.state === "succeeded") return bytes.length;
      if (i > 600) throw new Error(`not published: ${job.text}`);
      await new Promise(r => setTimeout(r, 50));
    }
  };
  await publish(0, undefined);
  const bigBytes = await publish(1, bigFiles(targetMiB));
  await get(ready.url, `/api/repos/local/game/revisions/${rev(0)}/report`); // warm-up

  const idle = await sampled(child, () => browse(ready.url, idleSeconds * 1000));

  const until = Date.now() + seconds * 1000;
  const loaded = await sampled(child, async () => {
    const workers = Array.from({ length: runners }, (_, i) => new Promise<RunnerTally>((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { runnerUrl: ready.runnerUrl, adminUrl: ready.adminUrl, adminToken, runnerToken: tokens[i]!, serverKey, mib: targetMiB, until, firstRevision: 100 + i, stride: runners } satisfies RunnerJob,
      });
      w.once("message", resolve);
      w.once("error", reject);
    }));
    const [browsing, ...tallies] = await Promise.all([browse(ready.url, seconds * 1000), ...workers]);
    return { browsing, tallies };
  });

  // Drain: nothing publishing, nothing in the spool.
  const drainStart = Date.now();
  let status: any;
  for (;;) {
    status = (await admin("GET", "/admin/v1/status")).body;
    if ((status.jobs.publishing ?? 0) === 0 && (status.jobs.running ?? 0) === 0) break;
    if (Date.now() - drainStart > 120_000) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const spoolLeft = readdirSync(join(dir, "data", "spool"));
  // A35.7 last, so that its garbage is not counted against the uploads (A35.3).
  const lookups = await sampled(child, async () => {
    const out: { status: number; ms: number; bytes: number }[] = [];
    for (let i = 0; i < 5; i++) out.push(await get(ready.url, `/api/repos/local/game/revisions/${rev(1)}/report`));
    return out;
  });
  const tallies = loaded.result.tallies;
  const uploadMs = tallies.flatMap(t => t.uploadMs);
  const sum = (f: (t: RunnerTally) => number) => tallies.reduce((n, t) => n + f(t), 0);
  const statuses: Record<string, number> = {};
  for (const t of tallies) for (const [k, v] of Object.entries(t.statuses)) statuses[k] = (statuses[k] ?? 0) + v;
  const browsing5xx = (b: { statuses: Record<string, number> }) => Object.entries(b.statuses).filter(([s]) => s.startsWith("5")).reduce((n, [, v]) => n + v, 0);
  const runner5xxOther = Object.entries(statuses).filter(([s]) => s.startsWith("5") && !s.startsWith("503")).reduce((n, [, v]) => n + v, 0);

  const idleP50 = idle.result.pageMs.p50!, loadedP50 = loaded.result.browsing.pageMs.p50!;
  const idleP99 = idle.result.pageMs.p99!, loadedP99 = loaded.result.browsing.pageMs.p99!;
  const windows = process.platform === "win32";
  console.log(JSON.stringify({
    platform: `${process.platform} ${process.arch}`, node: process.version, uid: process.getuid?.() ?? null,
    settings: { seconds, idleSeconds, runners, resultBytes: bigBytes },
    idle: { browsing: idle.result, api: idle.api },
    a35_7_bigLookup: { reportBytes: bigBytes, ms: lookups.result.map(l => r1(l.ms)), statuses: lookups.result.map(l => l.status), apiMaxPauseMs: lookups.api.maxPauseMs, apiMaxHeapUsedMiB: lookups.api.maxHeapUsedMiB },
    loaded: {
      browsing: loaded.result.browsing, api: loaded.api,
      runner: {
        uploads: sum(t => t.uploads), accepted: sum(t => t.accepted), resends: sum(t => t.resends), discarded: sum(t => t.discarded),
        acceptedMiB: mib(sum(t => t.bytes)), uploadMs: { p50: r1(pct(uploadMs, 50)), max: r1(Math.max(...uploadMs)) }, statuses,
        errors: tallies.flatMap(t => t.errors),
      },
    },
    drain: { ms: Date.now() - drainStart, jobs: status.jobs, spoolLeft: spoolLeft.length, leaked: status.spool ?? null },
    a35_4: {
      maxPauseMs: { measured: loaded.api.maxPauseMs, idleMeasured: idle.api.maxPauseMs, proposed: windows ? "≤ 2 × timer resolution (about 31 ms)" : "≤ 50 ms", pass: loaded.api.maxPauseMs! <= (windows ? 31.2 : 50) },
      browsingP50: { idleMs: idleP50, loadedMs: loadedP50, changePercent: r1(((loadedP50 - idleP50) / idleP50) * 100), proposed: "within 20%", pass: loadedP50 <= idleP50 * 1.2 },
      browsingP99: { idleMs: idleP99, loadedMs: loadedP99, deltaMs: r1(loadedP99 - idleP99), proposed: "within 100 ms", pass: loadedP99 - idleP99 <= 100 },
      rss: { idleMiB: idle.api.maxRssMiB, loadedMaxMiB: loaded.api.maxRssMiB, deltaMiB: r1(loaded.api.maxRssMiB - idle.api.maxRssMiB), proposed: "≤ baseline + 256 MiB", pass: loaded.api.maxRssMiB - idle.api.maxRssMiB <= 256 },
      fiveXx: { browsing: browsing5xx(loaded.result.browsing), runnerOtherThan503: runner5xxOther, runner503: Object.entries(statuses).filter(([s]) => s.startsWith("503")).reduce((n, [, v]) => n + v, 0), pass: browsing5xx(loaded.result.browsing) === 0 && runner5xxOther === 0 },
      spoolLeftovers: { files: spoolLeft.length, pass: spoolLeft.length === 0 },
    },
    a35_3: {
      mainHeapUsedMiB: { idle: idle.api.maxHeapUsedMiB, uploads: loaded.api.maxHeapUsedMiB, bigLookupsAfter: lookups.api.maxHeapUsedMiB },
      mainArrayBuffersMiB: { idle: idle.api.maxArrayBuffersMiB, uploads: loaded.api.maxArrayBuffersMiB },
    },
  }, null, 2));
  await child.stop();
} catch (e) {
  console.error((e as Error).stack);
  console.error(child.output.slice(-20).join("\n"));
  await child.kill();
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
