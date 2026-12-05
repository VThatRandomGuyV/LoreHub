/**
 * Synthetic test of lease-based job claiming on SQLite, for the persistence comparison in
 * docs/design/report-processing-pipeline.md. Not LoreHub's schema: a throwaway table in a
 * temporary file, removed at the end. Uses Node's built-in node:sqlite (no npm dependency);
 * Node 22.12 needs --experimental-sqlite (22.13 and later do not).
 *
 *   node --experimental-sqlite --experimental-strip-types --no-warnings scripts/measure/claim-sqlite.ts [--jobs 2000] [--processes 4] [--lease-ms 200]
 *
 * Checks, with `--processes` separate OS processes claiming from one database file (WAL):
 *   - every job is claimed by exactly one process (no duplicates, none lost);
 *   - a completion fenced by the lease token is refused after the lease expired and another
 *     process reclaimed the job (stale-worker protection);
 *   - claim latency and SQLITE_BUSY counts under contention.
 *
 * Every child process is awaited, also when one fails, before the database is removed
 * (review finding F037).
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { releaseOwned } from "./ownership.ts";
import { DatabaseSync } from "node:sqlite";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};

function open(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;");
  return db;
}

const CLAIM = `UPDATE jobs SET state = 'running', owner = ?, token = ?, lease_expires_at = ?, attempts = attempts + 1
  WHERE id = (SELECT id FROM jobs WHERE state = 'queued' OR (state = 'running' AND lease_expires_at < ?) ORDER BY id LIMIT 1)
  RETURNING id`;
const COMPLETE = "UPDATE jobs SET state = 'succeeded', completed_by = ? WHERE id = ? AND token = ? AND state = 'running'";

// Child: claim and complete until nothing is left; print claimed ids and latencies.
if (process.env.LOREHUB_CLAIM_DB) {
  const db = open(process.env.LOREHUB_CLAIM_DB);
  const owner = process.pid;
  const claimStmt = db.prepare(CLAIM);
  const completeStmt = db.prepare(COMPLETE);
  const claimed: number[] = [];
  const latency: number[] = [];
  let busy = 0;
  for (;;) {
    const token = randomBytes(16).toString("hex");
    const now = Date.now();
    const t = performance.now();
    let row: { id: number } | undefined;
    try {
      row = claimStmt.get(owner, token, now + 60_000, now) as { id: number } | undefined;
    } catch (e) {
      if (/busy|locked/i.test(String(e))) { busy++; continue; }
      throw e;
    }
    latency.push(performance.now() - t);
    if (!row) break;
    claimed.push(row.id);
    completeStmt.run(owner, row.id, token);
  }
  process.stdout.write(JSON.stringify({ claimed, latency, busy }));
  process.exit(0);
}

const jobs = arg("jobs", 2000);
const processes = arg("processes", 4);
const leaseMs = arg("lease-ms", 200);
const dir = mkdtempSync(join(tmpdir(), "lorehub-claim-sqlite-"));
const path = join(dir, "jobs.db");
try {
  const db = open(path);
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY, state TEXT NOT NULL, owner INTEGER, token TEXT, lease_expires_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0, completed_by INTEGER);
    CREATE INDEX jobs_claim ON jobs (state, lease_expires_at, id);`);
  const insert = db.prepare("INSERT INTO jobs (state) VALUES ('queued')");
  db.exec("BEGIN");
  for (let i = 0; i < jobs; i++) insert.run();
  db.exec("COMMIT");

  // 1. Contention: N processes drain the queue.
  const t = performance.now();
  const settled = await Promise.allSettled(Array.from({ length: processes }, () => new Promise<{ claimed: number[]; latency: number[]; busy: number }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-sqlite", "--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url)],
      { env: { ...process.env, LOREHUB_CLAIM_DB: path }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("error", e => { if (child.pid === undefined) reject(e); });
    child.on("exit", code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exit ${code}: ${err}`))));
  })));
  const failed = settled.filter(r => r.status === "rejected");
  if (failed.length) throw new Error(`${failed.length} claiming process(es) failed: ${(failed[0] as PromiseRejectedResult).reason}`);
  const outputs = settled.map(r => (r as PromiseFulfilledResult<{ claimed: number[]; latency: number[]; busy: number }>).value);
  const elapsedMs = performance.now() - t;
  const all = outputs.flatMap(o => o.claimed);
  const unique = new Set(all);
  const lat = outputs.flatMap(o => o.latency).sort((a, b) => a - b);
  const q = (p: number) => Math.round(lat[Math.floor(p * (lat.length - 1))]! * 1000) / 1000;
  const notDone = (db.prepare("SELECT count(*) AS n FROM jobs WHERE state != 'succeeded'").get() as { n: number }).n;

  // 2. Stale worker: A claims with a short lease, the lease expires, B reclaims; A's completion must change nothing.
  db.exec("INSERT INTO jobs (state) VALUES ('queued')");
  const claim = db.prepare(CLAIM);
  const complete = db.prepare(COMPLETE);
  const tokenA = "a".repeat(32);
  const now = Date.now();
  const a = claim.get(1, tokenA, now + leaseMs, now) as { id: number };
  await new Promise(r => setTimeout(r, leaseMs + 50));
  const later = Date.now();
  const b = claim.get(2, "b".repeat(32), later + 60_000, later) as { id: number } | undefined;
  const staleChanges = Number(complete.run(1, a.id, tokenA).changes);
  const freshChanges = Number(complete.run(2, a.id, "b".repeat(32)).changes);
  const final = db.prepare("SELECT state, completed_by, attempts FROM jobs WHERE id = ?").get(a.id) as Record<string, unknown>;
  db.close();

  console.log(JSON.stringify({
    platform: process.platform, node: process.version, sqlite: "built-in node:sqlite",
    contention: {
      jobs, processes, elapsedMs: Math.round(elapsedMs), claimsPerSecond: Math.round(jobs / (elapsedMs / 1000)),
      claimed: all.length, unique: unique.size, duplicates: all.length - unique.size, notCompleted: notDone,
      perProcess: outputs.map(o => o.claimed.length), busyErrors: outputs.reduce((s, o) => s + o.busy, 0),
      claimLatencyMs: { p50: q(0.5), p99: q(0.99), max: q(1) },
    },
    staleWorker: { reclaimedSameJob: b?.id === a.id, staleCompletionRowsChanged: staleChanges, currentCompletionRowsChanged: freshChanges, final },
  }, null, 2));
} finally {
  releaseOwned([{ path: dir }]);
}
