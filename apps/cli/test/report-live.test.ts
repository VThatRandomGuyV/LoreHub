/**
 * Live report generation against the seeded sandbox repository (criteria 2 and 3), plus
 * live checks that the budgets stop downloads and that a killed worker is cleaned up.
 * Set LOREHUB_LORE_URL (e.g. lore://127.0.0.1:41337/lorehub-test, seeded by
 * scripts/seed-lore-test-repo.ts) to run these. Read-only: nothing is pushed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { observeLoreCalls, openRevision, RevisionOpenError, type LoreCallEvent } from "@lorehub/lore-client";
import { parseRepositoryUrl, serverKey } from "@lorehub/lore-client/server-url";
import {
  LOCKS_DIR, PROCESSOR_VERSION, WORK_DIR, keyDirSegments, validateStoredReport, type ReportKey, type StoredReport,
} from "@lorehub/report-store";
import { loreReport } from "../src/lorehub-lore.ts";
import { generateReport } from "../src/report/generate.ts";
import { PROGRESS_FILE } from "../src/report/progress.ts";
import { buildJobReport } from "../src/report/worker.ts";
import type { WorkerJob } from "../src/report/protocol.ts";

const URL_ = process.env.LOREHUB_LORE_URL;
const live = { skip: !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts" };
const CLI = fileURLToPath(new URL("../src/lorehub-lore.ts", import.meta.url));

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-live-gen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

let identity: Promise<{ repositoryId: string; revision: string }> | undefined;
/** The seeded repository's id and revision 2's full hash, from a print-mode report. */
function revision2() {
  identity ??= loreReport({ url: URL_!, revision: "main@2" }).then(r => {
    assert.notEqual(r.status, "error", r.error);
    return { repositoryId: r.repository.id!, revision: r.revision.id };
  });
  return identity;
}

function cli(args: string[]) {
  const started = performance.now();
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, "report", ...args], { encoding: "utf8", timeout: 300_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Math.round(performance.now() - started) };
}

function keyFor(id: { repositoryId: string; revision: string }): ReportKey {
  return { server: serverKey(parseRepositoryUrl(URL_!).serverUrl), repositoryId: id.repositoryId, revision: id.revision, processorVersion: PROCESSOR_VERSION };
}
function assertClean(store: string): void {
  assert.deepEqual(existsSync(join(store, LOCKS_DIR)) ? readdirSync(join(store, LOCKS_DIR)) : [], [], "no lock left");
  assert.deepEqual(existsSync(join(store, WORK_DIR)) ? readdirSync(join(store, WORK_DIR)) : [], [], "no work directory left");
}

test("live, criterion 2: revision 2 is stored as a partial report at its key path, file by file", live, async t => {
  const id = await revision2();
  const store = join(tempDir(t), "reports");
  const run = cli(["--url", URL_!, "--repository-id", id.repositoryId, "--revision", id.revision, "--store", store]);
  assert.equal(run.status, 0, run.stderr);
  const key = keyFor(id);
  const path = join(store, ...keyDirSegments(key), `${PROCESSOR_VERSION}.json`);
  assert.match(run.stdout, /^published .*\(generation [0-9a-f]{32}, status partial, 9 files/);
  assert.ok(run.stdout.includes(path), `${run.stdout} names ${path}`);
  const text = readFileSync(path, "utf8");
  const envelope = JSON.parse(text) as StoredReport;
  assert.deepEqual(validateStoredReport(envelope, key), { ok: true, malformed: [] });
  assert.equal(envelope.report.status, "partial");
  assert.deepEqual(envelope.report.files.map(f => [f.path, f.kind, f.processing.status, f.processing.code ?? null]), [
    ["Content/AI/BB_AI_Base.uasset", "removed", "skipped", "removed"],
    ["Content/AI/BB_Exp.uasset", "modified", "diffed", null],
    ["Content/AI/BP_AIBaseController.uasset", "removed", "skipped", "removed"],
    ["Content/AI/Blackboards/BB_AI_Base.uasset", "added", "skipped", "added"],
    ["Content/Blueprints/BP_Exp.uasset", "modified", "diffed", null],
    ["Content/Blueprints/BP_New.uasset", "added", "skipped", "added"],
    ["Content/Broken.uasset", "modified", "error", "handler_error"],
    ["Content/Materials/M_Exp.uasset", "modified", "diffed", null], // compared generically, as a partial comparison
    ["Docs/notes.txt", "modified", "unsupported", "no_handler"],
  ]);
  for (const f of envelope.report.files.filter(x => x.processing.status === "diffed")) {
    const changes = (f.processing.output!.result as { changes: { op: string; kind: string; name: string; text: string }[] }).changes;
    assert.ok(changes.length > 0, `${f.path} has typed events`);
    assert.ok(changes.every(c => [c.op, c.kind, c.name, c.text].every(v => typeof v === "string" && v)), f.path);
  }
  assert.deepEqual(envelope.report.files[1].processing.output!.summary, ["Key removed: TargetActor (Object)", "Key added: FollowTarget (Object)"]);
  assert.deepEqual(envelope.report.files[4].processing.output!.summary, ["Variable renamed: Health → HitPoints (float)"]);
  const lower = text.toLowerCase().replace(/\\\\/g, "/");
  for (const s of [URL_!, parseRepositoryUrl(URL_!).serverUrl, store, homedir(), tmpdir()]) {
    assert.equal(lower.includes(s.toLowerCase().replace(/\\/g, "/")), false, `stored file contains ${s}`);
  }
  assertClean(store);
  t.diagnostic(`generation ${run.ms} ms (worker ${envelope.durationMs} ms), stored ${text.length} bytes`);
});

test("live, stage 1: with the CLI's stderr on the null device, the report is still published", live, async t => {
  // On Windows a process that loaded the Lore SDK exits 127 when its stderr is the null
  // device (docs/design/report-processing-measurements.md, 8.2); the worker gets a pipe instead.
  const id = await revision2();
  const store = join(tempDir(t), "reports");
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, "report", "--url", URL_!, "--repository-id", id.repositoryId,
    "--revision", id.revision, "--store", store], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 300_000 });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^published .*\(generation [0-9a-f]{32}, status partial, 9 files/);
  assert.ok(existsSync(join(store, ...keyDirSegments(keyFor(id)), `${PROCESSOR_VERSION}.json`)));
  assertClean(store);
});

test("live, criterion 3: a wrong --repository-id stops the worker before any listing or content read", live, async t => {
  const id = await revision2();
  const wrong = id.repositoryId.replace(/^./, c => (c === "0" ? "1" : "0"));
  // In-process, observing every native call the worker makes.
  const dir = tempDir(t);
  const workDir = join(dir, "work");
  mkdirSync(workDir);
  const calls: string[] = [];
  const previous = observeLoreCalls((e: LoreCallEvent) => { if (e.phase === "started") calls.push(e.operation); });
  try {
    const job: WorkerJob = { url: URL_!, repositoryId: wrong, revision: id.revision, workDir, maxHandledFiles: 500, maxFileBytes: 1 << 26, maxStoredBytes: 1 << 24 };
    await assert.rejects(buildJobReport(job, () => {}), (e: unknown) => e instanceof RevisionOpenError && e.code === "identity_mismatch");
  } finally {
    observeLoreCalls(previous);
  }
  assert.deepEqual(calls, ["repository clone", "repository info"], "no revision, listing or content call");
  assert.deepEqual(readdirSync(workDir), [PROGRESS_FILE], "the clone is removed from the work directory; only the progress file is left");

  // Through the CLI: nothing is published, the store is clean.
  const store = join(dir, "reports");
  const run = cli(["--url", URL_!, "--repository-id", wrong, "--revision", id.revision, "--store", store]);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /generation failed: identity_mismatch: /);
  assert.equal(existsSync(join(store, keyFor({ ...id, repositoryId: wrong }).server)), false, "nothing is published");
  assertClean(store);
});

test("live: an unknown full hash is revision_not_found; nothing is published", live, async t => {
  const id = await revision2();
  const store = join(tempDir(t), "reports");
  const run = cli(["--url", URL_!, "--repository-id", id.repositoryId, "--revision", "0123".repeat(16), "--store", store]);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /generation failed: revision_not_found: /);
  assert.deepEqual(readdirSync(store).sort(), [LOCKS_DIR, WORK_DIR]);
  assertClean(store);
});

test("live: the size and file budgets stop downloads before they happen", live, async t => {
  const id = await revision2();
  const dir = tempDir(t);
  const run = async (name: string, budgets: { maxHandledFiles: number; maxFileBytes: number }) => {
    const workDir = join(dir, name);
    mkdirSync(workDir);
    const writes: string[] = [];
    const previous = observeLoreCalls(e => { if (e.phase === "started" && e.operation === "file write") writes.push(e.operation); });
    try {
      const r = await buildJobReport({ url: URL_!, repositoryId: id.repositoryId, revision: id.revision, workDir, maxStoredBytes: 1 << 24, ...budgets }, () => {});
      return { codes: Object.fromEntries(r.files.map(f => [f.path.split("/").pop(), f.processing.code ?? f.processing.status])), writes: writes.length };
    } finally {
      observeLoreCalls(previous);
    }
  };
  // Sizes in revision 2: BB_Exp 3,090/3,091 bytes; BP_Exp 49 KB; Broken 44 KB before; M_Exp 6 KB.
  const small = await run("size", { maxHandledFiles: 500, maxFileBytes: 4000 });
  assert.deepEqual([small.codes["BB_Exp.uasset"], small.codes["BP_Exp.uasset"], small.codes["Broken.uasset"], small.codes["M_Exp.uasset"]],
    ["diffed", "size_limit", "size_limit", "size_limit"]);
  assert.equal(small.writes, 2, "only BB_Exp's two versions were downloaded");
  const one = await run("files", { maxHandledFiles: 1, maxFileBytes: 1 << 26 });
  assert.deepEqual([one.codes["BB_Exp.uasset"], one.codes["BP_Exp.uasset"], one.codes["Broken.uasset"], one.codes["M_Exp.uasset"]],
    ["diffed", "file_limit", "file_limit", "file_limit"]);
  assert.equal(one.writes, 2, "only the first compared file was downloaded");
});

test("live, stage P: size() opens one storage handle and tree per side; close releases each once", live, async t => {
  const id = await revision2();
  const workDir = join(tempDir(t), "work");
  mkdirSync(workDir);
  const counts = new Map<string, { started: number; ok: number; failed: number }>();
  const previous = observeLoreCalls(e => {
    const c = counts.get(e.operation) ?? { started: 0, ok: 0, failed: 0 };
    counts.set(e.operation, c);
    if (e.phase === "started") c.started++;
    else if (e.code === 0) c.ok++;
    else c.failed++;
  });
  let report;
  try {
    report = await buildJobReport({ url: URL_!, repositoryId: id.repositoryId, revision: id.revision, workDir, maxStoredBytes: 1 << 24, maxHandledFiles: 500, maxFileBytes: 1 << 26 }, () => {});
  } finally {
    observeLoreCalls(previous);
  }
  const n = (operation: string) => counts.get(operation) ?? { started: 0, ok: 0, failed: 0 };
  // Four modified .uasset files reach the size check, both sides: eight lookups on two trees.
  assert.equal(n("revision tree resolve path").ok, 8);
  assert.equal(n("revision tree node info").ok, 8);
  assert.deepEqual([n("storage open").ok, n("revision tree load").ok], [2, 2], "one storage handle and tree per side");
  assert.deepEqual([n("revision tree close").ok, n("storage close").ok], [2, 2], "each released once, by close");
  for (const op of ["storage open", "revision tree load", "revision tree resolve path", "revision tree node info", "revision tree close", "storage close"]) {
    assert.equal(n(op).failed, 0, op);
  }
  assert.deepEqual(report.files.map(f => f.processing.code ?? f.processing.status),
    ["removed", "diffed", "removed", "added", "diffed", "added", "handler_error", "diffed", "no_handler"]);
});

test("live, stage P: openRevision's close is shared by repeated calls, and size() after it fails without opening anything", live, async t => {
  const id = await revision2();
  const workDir = join(tempDir(t), "work");
  mkdirSync(workDir);
  const ops: string[] = [];
  const previous = observeLoreCalls(e => { if (e.phase === "finished" && e.code === 0) ops.push(e.operation); });
  try {
    const open = await openRevision({ url: URL_!, revision: id.revision }, { workDir, expectedRepositoryId: id.repositoryId });
    const change = open.changes.find(c => c.path === "Content/Blueprints/BP_Exp.uasset")!;
    const sizes = [await change.before!.size!(), await change.after!.size!(), await change.before!.size!()];
    assert.ok(sizes.every(s => Number.isSafeInteger(s) && s > 40_000), String(sizes)); // BP_Exp is about 49 KB
    const first = open.close();
    assert.equal(open.close(), first, "a second call returns the same close");
    await Promise.all([first, open.close()]);
    await assert.rejects(change.after!.size!(), /closed/);
  } finally {
    observeLoreCalls(previous);
  }
  const count = (op: string) => ops.filter(o => o === op).length;
  assert.deepEqual(["storage open", "revision tree load", "revision tree close", "storage close"].map(count), [2, 2, 2, 2]);
  assert.equal(count("revision tree resolve path"), 3);
});

test("live: a worker killed at the wall-clock limit, mid-run, leaves a clean store", live, async t => {
  const id = await revision2();
  const outcomes: string[] = [];
  for (const timeoutMs of [300, 600, 900, 1200]) {
    const store = join(tempDir(t), "reports");
    const logs: string[] = [];
    const code = await generateReport({
      url: URL_!, repositoryId: id.repositoryId, revision: id.revision, store, replace: false,
      limits: { maxHandledFiles: 500, maxFileBytes: 1 << 26, timeoutMs, heapMiB: 1024 },
    }, { log: l => logs.push(l), out: () => {} });
    assert.ok(code === 0 || code === 1, `${timeoutMs} ms: exit ${code}: ${logs.join(" | ")}`);
    if (code === 1) assert.ok(logs.some(l => /wall-clock limit/.test(l)), logs.join(" | "));
    assertClean(store);
    outcomes.push(`${timeoutMs} ms → ${code === 1 ? "killed" : "published"}`);
  }
  assert.ok(outcomes.some(o => o.endsWith("killed")), outcomes.join(", "));
  t.diagnostic(outcomes.join(", "));
});
