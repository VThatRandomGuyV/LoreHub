/**
 * Stage 5: what polling the report status costs the API (design 16.1). Synthetic: no Lore
 * server (the API's Lore calls are answered by the tests' fake browser).
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/status-polling.ts [--seconds 30] [--idle 15] [--pollers 200] [--interval 3000]
 *
 * The API runs in its own process (apps/api/test/processing/fixtures/api-child.ts: the real
 * start-up, three listeners, the publisher thread, the SQLite job store) on a new temporary
 * directory, removed at the end. That process samples its own event-loop delay and memory.
 *
 *   0. setup: a published report (revision 0, the browsing loop's), a job that stays queued
 *      (revision 1), and a job kept running by a runner in this script that heartbeats every
 *      second with a progress count (revision 2), so status reads include stored progress.
 *   1. idle: a browsing loop (repository list, revision detail, report lookup; one after
 *      another) for --idle seconds, nothing else.
 *   2. polling: the same loop for --seconds while --pollers pages each ask
 *      `GET .../processing?repositoryId=` every --interval ms (spread evenly), as the web app
 *      does while a job is active, a third each about revisions 0, 1 and 2.
 *
 * Prints one JSON object. Browsing and status times include this client's own HTTP handling.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiChild, writeConfig } from "../../apps/api/test/processing/child.ts";
import { call, makeConfig, sha256, ID, type Claim } from "../../apps/api/test/processing/harness.ts";
import { envelope, rev } from "../../apps/api/test/report-fixtures.ts";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};
const seconds = arg("seconds", 30), idleSeconds = arg("idle", 15), pollers = arg("pollers", 200), intervalMs = arg("interval", 3000);

function get(base: string, path: string): Promise<{ status: number; ms: number }> {
  const url = new URL(path, base);
  const t = performance.now();
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: "GET", agent: false }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode!, ms: performance.now() - t }));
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
const summary = (v: number[]) => ({ n: v.length, p50: r1(pct(v, 50)), p95: r1(pct(v, 95)), p99: r1(pct(v, 99)), max: r1(v.length ? Math.max(...v) : null) });
const count = (statuses: number[]) => statuses.reduce<Record<string, number>>((o, s) => ({ ...o, [s]: (o[s] ?? 0) + 1 }), {});

async function browse(base: string, ms: number, pages: string[]) {
  const pageMs: number[] = [], statuses: number[] = [];
  for (const until = performance.now() + ms; performance.now() < until;) {
    const t = performance.now();
    for (const path of pages) statuses.push((await get(base, path)).status);
    pageMs.push(performance.now() - t);
  }
  return { pageMs: summary(pageMs), statuses: count(statuses) };
}

/** `pollers` sequential pollers, each one request per `intervalMs`, started spread over the first interval. */
async function poll(base: string, ms: number, paths: string[]) {
  const times: number[] = [], statuses: number[] = [];
  const until = performance.now() + ms;
  await Promise.all(Array.from({ length: pollers }, async (_, i) => {
    await new Promise(r => setTimeout(r, (intervalMs * i) / pollers));
    while (performance.now() < until) {
      const answer = await get(base, paths[i % paths.length]!);
      times.push(answer.ms);
      statuses.push(answer.status);
      await new Promise(r => setTimeout(r, intervalMs));
    }
  }));
  return { requests: times.length, perSecond: r1(times.length / (ms / 1000)), ms: summary(times), statuses: count(statuses) };
}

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
      maxRssMiB: r1(Math.max(...samples.map(s => s.rss)) / 1048576), maxHeapUsedMiB: r1(Math.max(...samples.map(s => s.heapUsed)) / 1048576),
      progressEntries: samples.at(-1).processing?.progressEntries ?? null,
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), "lorehub-status-polling-"));
const child = new ApiChild(writeConfig(dir, await makeConfig(dir)), { LOREHUB_LOG_LEVEL: "warn" });
let keepRunning = true;
try {
  const ready = await child.ready();
  const adminToken = readFileSync(ready.adminTokenPath, "utf8").trim();
  const admin = (method: string, path: string, body?: object) => call(ready.adminUrl, method, path, { headers: { authorization: `Bearer ${adminToken}` }, ...(body && { body }) });
  const added = await admin("POST", "/admin/v1/runners", { name: "polling-load", servers: ["local"] });
  if (added.status !== 201) throw new Error(`runner add: ${added.status} ${added.text}`);
  const serverKey = (await admin("GET", "/admin/v1/runners")).body.runners[0].servers[0] as string;
  const h = { authorization: `Bearer ${added.body.token}`, "x-lorehub-protocol": "1" };
  const claim = async () => (await call(ready.runnerUrl, "POST", "/runner/v1/claim", { headers: h, body: { protocol: 1, processorVersion: "1", handlers: ["uasset-diff"], servers: [serverKey] } })).body as Claim;

  // 0. Revision 0 published; revision 2 running (claimed first); revision 1 queued behind it.
  await admin("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: rev(0) });
  const first = await claim();
  const bytes = Buffer.from(JSON.stringify(envelope(undefined, { key: first.job.key, generation: first.generation })));
  const published = await call(ready.runnerUrl, "POST", `/runner/v1/jobs/${first.job.id}/result`, { headers: { ...h, "content-type": "application/octet-stream", "x-lorehub-lease-token": first.leaseToken, "x-lorehub-digest": sha256(bytes) }, body: bytes });
  if (published.status !== 202) throw new Error(`publish: ${published.status} ${published.text}`);
  await admin("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: rev(2) });
  const running = await claim();
  await admin("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: rev(1) });
  let done = 0;
  const heartbeats = (async () => {
    while (keepRunning) {
      const answer = await call(ready.runnerUrl, "POST", `/runner/v1/jobs/${running.job.id}/heartbeat`, { headers: h, body: { leaseToken: running.leaseToken, progress: { phase: "comparing", filesDone: done = (done + 1) % 500, filesTotal: 500 } } });
      if (answer.status !== 200) throw new Error(`heartbeat: ${answer.status} ${answer.text}`);
      await new Promise(r => setTimeout(r, 1000));
    }
  })();

  const at = (n: number) => `/api/repos/local/game/revisions/${rev(n)}`;
  const pages = ["/api/servers/local/repositories", at(0), `${at(0)}/report`];
  const status = [0, 1, 2].map(n => `${at(n)}/processing?repositoryId=${ID}`);
  for (const path of [...pages, ...status]) {
    const answer = await get(ready.url, path); // warm-up
    if (answer.status !== 200) throw new Error(`${path}: ${answer.status}`);
  }
  const shown = await call(ready.url, "GET", status[2]!);
  if (shown.body.processing?.progress?.phase !== "comparing") throw new Error(`no progress in the status: ${shown.text}`);

  const idle = await sampled(child, () => browse(ready.url, idleSeconds * 1000, pages));
  const loaded = await sampled(child, async () => {
    const [browsing, polling] = await Promise.all([browse(ready.url, seconds * 1000, pages), poll(ready.url, seconds * 1000, status)]);
    return { browsing, polling };
  });
  keepRunning = false;
  await heartbeats;

  const stats = (await admin("GET", "/admin/v1/status")).body;
  console.log(JSON.stringify({
    platform: `${process.platform} ${process.arch}, Node ${process.version}`,
    parameters: { seconds, idleSeconds, pollers, intervalMs },
    idle: { browsing: idle.result, api: idle.api },
    polling: { browsing: loaded.result.browsing, status: loaded.result.polling, api: loaded.api },
    browsingP50RatioPolledToIdle: r1(loaded.result.browsing.pageMs.p50! / idle.result.pageMs.p50!),
    browsingP99RatioPolledToIdle: r1(loaded.result.browsing.pageMs.p99! / idle.result.pageMs.p99!),
    jobsAfter: stats.jobs,
  }, null, 2));
} finally {
  keepRunning = false;
  await child.stop().catch(() => child.kill());
  rmSync(dir, { recursive: true, force: true });
}
