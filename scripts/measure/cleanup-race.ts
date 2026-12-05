/**
 * Does Lore keep writing to a clone after its calls return, and when can the clone be
 * deleted? (Evidence for docs/design/report-processing-pipeline.md, clone cleanup.)
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/cleanup-race.ts <lore://host:port/repo> <64-hex revision> [--runs 5]
 *
 * Each run makes a bare clone with its own store and makes the calls a report job makes
 * before any content read: repository info, revision info, revision diff. Then, per mode:
 *
 *   in-process    delete the clone at once in the same process, with fs.rm and 10 retries
 *                 100 ms apart (as lore-client's openRevision close does, with 5)
 *   watch         poll the clone's files every 10 ms for 3 s, recording the last change
 *   after-exit    a child process does the calls and exits; then the parent deletes once,
 *                 with no retries (as the generator parent does after the worker's exit)
 *
 * Read-only against Lore. Everything is made under the OS temp directory. Each directory is
 * removed once the process that used it has exited or after the waits below; one that still
 * can't be removed is reported under "kept" (exit 4) instead of failing the script.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoreSession } from "@lorehub/lore-client";
import { releaseOwned, type Kept } from "./ownership.ts";

const [url, revision, ...rest] = process.argv.slice(2);
if (!url || !/^[0-9a-f]{64}$/.test(revision ?? "")) {
  console.error("usage: cleanup-race.ts <lore://host:port/repo> <64-hex revision> [--runs 5]");
  process.exit(2);
}
const runs = rest[0] === "--runs" ? Number(rest[1]) : 5;
const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? String(e);

async function jobCalls(instance: string): Promise<number> {
  const t = performance.now();
  const s = await LoreSession.clone(url!, instance, true, { ownStore: true });
  await s.repository();
  const r = await s.revision(revision!);
  if (r.parents[0] && !/^0+$/.test(r.parents[0])) await s.diff(r.parents[0], r.revision);
  else await s.delta(r.revision);
  return performance.now() - t;
}

/** Path, size and mtime of every file; files that vanish while listing are skipped. */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      const s = lstatSync(p, { throwIfNoEntry: false });
      if (!s) continue;
      if (s.isDirectory()) walk(p);
      else out.push(`${p}:${s.size}:${s.mtimeMs}`);
    }
  };
  walk(dir);
  return out.sort().join("|");
}

// The after-exit child: the calls, then exit.
if (process.env.LOREHUB_CLEANUP_CHILD) {
  await jobCalls(process.env.LOREHUB_CLEANUP_CHILD);
  process.exit(0);
}

const results: Record<string, unknown>[] = [];
const kept: Kept[] = [];
for (let run = 1; run <= runs; run++) {
  // in-process
  {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-cleanup-race-"));
    const callsMs = await jobCalls(join(dir, "instance"));
    const t = performance.now();
    let outcome = "ok";
    try { rmSync(join(dir, "instance"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { outcome = errCode(e); }
    results.push({ run, mode: "in-process", callsMs: Math.round(callsMs), deleteMs: Math.round(performance.now() - t), outcome });
    // Not counted: give the native side time, then remove what is left.
    await new Promise(r => setTimeout(r, 3000));
    kept.push(...releaseOwned([{ path: dir }]));
  }
  // watch
  {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-cleanup-race-"));
    const instance = join(dir, "instance");
    await jobCalls(instance);
    let last = snapshot(instance);
    let changes = 0;
    let lastChangeMs = 0;
    const t = performance.now();
    while (performance.now() - t < 3000) {
      await new Promise(r => setTimeout(r, 10));
      const now = snapshot(instance);
      if (now !== last) { changes++; lastChangeMs = performance.now() - t; last = now; }
    }
    let outcome = "ok";
    try { rmSync(instance, { recursive: true, force: true }); } catch (e) { outcome = errCode(e); }
    results.push({ run, mode: "watch", changesSeen: changes, lastChangeAfterCallsMs: Math.round(lastChangeMs), deleteAfter3sOutcome: outcome });
    kept.push(...releaseOwned([{ path: dir }]));
  }
  // after-exit
  {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-cleanup-race-"));
    const instance = join(dir, "instance");
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), url, revision!],
      { env: { ...process.env, LOREHUB_CLEANUP_CHILD: instance }, stdio: ["ignore", "ignore", "inherit"] });
    const t = performance.now();
    let outcome = child.status === 0 ? "ok" : `child exit ${child.status}`;
    try { rmSync(instance, { recursive: true, force: true }); } catch (e) { outcome = errCode(e); }
    results.push({ run, mode: "after-exit", deleteMs: Math.round(performance.now() - t), outcome });
    // spawnSync returned: the child has exited.
    kept.push(...releaseOwned([{ path: dir }]));
  }
}

const summary: Record<string, Record<string, number>> = {};
for (const r of results) {
  const key = String(r.mode);
  const outcome = String(r.outcome ?? r.deleteAfter3sOutcome);
  summary[key] ??= {};
  summary[key]![outcome] = (summary[key]![outcome] ?? 0) + 1;
}
console.log(JSON.stringify({ platform: process.platform, node: process.version, uid: process.getuid?.() ?? null, runs, summary, results, kept }, null, 2));
