/**
 * A test stand-in for the report worker: the real worker runtime (IPC, disconnect, failure
 * files) with a behaviour chosen by LOREHUB_FAKE_WORKER. No Lore server, no SDK.
 *
 *   plain        valid, without the failed files (little operational text to remove)
 *   valid        a report for the job, built by core, with operational text injected where
 *                the real pipeline puts it (Lore error messages in reasons, a server URL in
 *                source and repository, decoder text in a handler error)
 *   leak:<what>  valid, plus a repository warning containing url | host | workdir | home | temp
 *                (temp: what LoreHub puts in the temp directory; /tmp itself is no secret, issue #72)
 *   wrong-repo | wrong-revision | wrong-base   valid but disagreeing with the key
 *   malformed    valid but with malformed handler output
 *   hang         never finishes
 *   hang-tree    starts a child process, then never finishes
 *   hold         creates <workDir>/held/file and <workDir>/ready, then never finishes
 *   stuck        takes its job, then blocks its thread: it can't process the IPC disconnect
 *   stuck-early  blocks its thread at startup, before it reads its job
 *   message      sends a message to the parent (a protocol error), then never finishes
 *   crash        exits with code 3
 *   fail         fails with code identity_mismatch
 *   big          a report.json larger than the job's maxStoredBytes allows the parent to read
 *   large        valid, about LOREHUB_FAKE_MIB MiB (default 15.9, under maxStoredBytes): 450
 *                modified files with many change events each (the mixed-load measurement)
 *   progress     (stage 5) writes its progress with the real ProgressWriter: cloning, then
 *                comparing 0 of 5 and 2 of 5; waits until <workDir>/release exists (at most
 *                120 s), then comparing 5 of 5 and a plain valid report
 *   inherit      valid, after writing what it inherited to <LOREHUB_FAKE_PIDS>.inherit.json
 *                (its environment's names, whether NODE_OPTIONS ran its preload, and what its
 *                stdout and stderr are) and a marker line to its stdout and its stderr
 *   leak-token   (F073) writes its job's access token to stderr and stdout, split across
 *                separate writes, then fails with an error whose message holds the token
 *   views        (graph views) three uasset-diff entries with synthetic graph views, written
 *                through the real worker's view bounds (worker-views.ts). LOREHUB_FAKE_VIEW_VALUE
 *                is a pin default shown only in the views; "workdir" means the job's work directory
 *   views-leak   views, plus the job's work directory in a semantic event's text
 *
 * LOREHUB_FAKE_PATH and LOREHUB_FAKE_TEXT add an added file of that path and a repository
 * warning of that text to a "valid" report.
 *
 *   noisy        writes 4 MiB to stderr and 1 MiB to stdout (waiting for each pipe to drain),
 *                then valid
 *   noisy-hang   writes to stderr and stdout without end, never finishes
 *   late-output  valid; first starts a detached child that, from 0.7 s on, writes 20 lines
 *                to the worker's stderr, after the worker has exited
 *   noisy-stuck  takes its job, then writes a line to stderr every 20 ms with a blocked
 *                thread: it can't process the IPC disconnect and goes on after a kill that
 *                doesn't work (capped at 120 s)
 *
 * LOREHUB_FAKE_PIDS: a file to append this worker's pid (and its child's) to.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, fstatSync, mkdirSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommitReport, type CommitReport, type FileChange, type FileHandler } from "@lorehub/core";
import { runWorker, WorkerFailure } from "../../src/report/worker-runtime.ts";
import { REPORT_FILE, type WorkerJob } from "../../src/report/protocol.ts";
import { ProgressWriter } from "../../src/report/progress.ts";
import { boundedViewHandlers, workerReportText } from "../../src/report/worker-views.ts";
import { viewOutput } from "./graph-fixture.ts";

export const BASE = "c".repeat(64);
export const SECRET = "SECRET-LORE-DIAGNOSTIC-7f3a";

const mode = process.env.LOREHUB_FAKE_WORKER ?? "valid";
const pids = process.env.LOREHUB_FAKE_PIDS;
const forever = () => new Promise<never>(() => {});
if (pids) appendFileSync(pids, `worker ${process.pid}\n`);

/** Blocks this thread, so no JavaScript callback runs. Capped, so a failed test can't leave the process behind for long. */
function block(): never {
  if (pids) appendFileSync(pids, `blocked ${process.pid}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
  process.exit(9);
}
if (mode === "stuck-early" && process.send) block();

/** The late-output child: it holds the worker's stderr and writes to it after the worker's exit. */
const LATE = `const nl = String.fromCharCode(10);
setTimeout(() => {
  let n = 0;
  const i = setInterval(() => { process.stderr.write("fake worker: late output" + nl); if (++n === 20) clearInterval(i); }, 50);
}, 700);`;

/** Writes `bytes` to `stream` in 64 KiB chunks, waiting whenever the pipe is full. */
async function spew(stream: NodeJS.WriteStream, bytes: number): Promise<void> {
  const chunk = Buffer.alloc(64 * 1024, "noise ");
  for (let written = 0; written < bytes; written += chunk.length) {
    if (!stream.write(chunk)) await new Promise(r => stream.once("drain", r));
  }
}

/** A report like the real worker's, before the parent's diagnostic rules. */
export async function fakeReport(job: WorkerJob, plain = false): Promise<CommitReport> {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const loreFailure = new Error(`lore file write failed (code 5): ${SECRET} writing ${join(job.workDir, "content-3")} from ${job.url}`);
  const version = (path: string, content: string | Error) => ({
    path, contentId: `${"9".repeat(64)}-ctx`, size: async () => 10,
    read: async () => { if (content instanceof Error) throw content; return bytes(content); },
  });
  const handler: FileHandler = {
    id: "fake",
    accepts: p => p.endsWith(".fake"),
    diff: (_a, b) => new TextDecoder().decode(b) === "bad"
      ? { status: "error", summary: [`Error: after: not readable (${SECRET} at offset 12)`], warnings: [], result: { status: "error", changes: [], warnings: [], error: SECRET } }
      : { status: "ok", summary: ["Changed"], warnings: [], result: { status: "ok", changes: [], warnings: [] } },
  };
  return buildCommitReport({
    source: { system: "lore", client: "@lore-vcs/sdk 0.14.0", server: job.url.replace(/\/[^/]*$/, ""), access: "temporary bare clone" },
    repository: { id: job.repositoryId, name: "fake", url: job.url, defaultBranch: "main" },
    revision: { id: job.revision, number: 2, parents: [BASE], base: BASE, requested: job.revision },
    warnings: ["Content/Folder: directory added"],
    changes: [
      { path: "a.fake", kind: "added", contentChanged: true, after: version("a.fake", "x") },
      { path: "b.fake", kind: "modified", contentChanged: true, before: version("b.fake", "x"), after: version("b.fake", loreFailure) },
      { path: "c.fake", kind: "modified", contentChanged: true, before: version("c.fake", "x"), after: version("c.fake", "y") },
      { path: "d.fake", kind: "modified", contentChanged: true, before: version("d.fake", "x"), after: version("d.fake", "bad") },
      { path: "e.txt", kind: "modified", contentChanged: true, before: version("e.txt", "x"), after: version("e.txt", "y") },
      ...(process.env.LOREHUB_FAKE_PATH ? [{ path: process.env.LOREHUB_FAKE_PATH, kind: "added", contentChanged: true, after: version(process.env.LOREHUB_FAKE_PATH, "x") }] : []),
    ].filter(c => !plain || !["b.fake", "d.fake"].includes(c.path)) as FileChange[],
  }, [handler], { maxHandledFiles: job.maxHandledFiles, maxFileBytes: job.maxFileBytes });
}

/** "large": a valid report of about `mib` MiB, built by core: 450 modified files, each with `perFile` events. */
export async function largeReport(job: WorkerJob, mib: number): Promise<CommitReport> {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const build = (perFile: number) => {
    const events = (f: number) => Array.from({ length: perFile }, (_, n) => ({ op: "added", kind: "node", name: `Node ${n}`, text: `Node added: Node ${n}`, id: `raw-id-${n}`, graph: { id: `graph-${f % 7}`, name: "EventGraph" } }));
    const handler: FileHandler = {
      id: "fake",
      accepts: p => p.endsWith(".fake"),
      diff: (_a, b) => {
        const f = Number(new TextDecoder().decode(b));
        return { status: "ok", summary: ["Changed"], warnings: [], result: { status: "ok", changes: events(f), warnings: [] } } as never;
      },
    };
    const version = (path: string, content: string) => ({ path, contentId: `${"9".repeat(64)}-ctx`, size: async () => 10, read: async () => bytes(content) });
    return buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", server: job.url.replace(/\/[^/]*$/, ""), access: "temporary bare clone" },
      repository: { id: job.repositoryId, name: "fake", url: job.url, defaultBranch: "main" },
      revision: { id: job.revision, number: 2, parents: [BASE], base: BASE, requested: job.revision },
      warnings: [],
      changes: Array.from({ length: 450 }, (_, f) => {
        const path = `Content/Synthetic/Asset_${String(f).padStart(4, "0")}.fake`;
        return { path, kind: "modified", contentChanged: true, before: version(path, "x"), after: version(path, String(f)) };
      }) as FileChange[],
    }, [handler], { maxHandledFiles: job.maxHandledFiles, maxFileBytes: job.maxFileBytes });
  };
  const size = async (perFile: number) => JSON.stringify(await build(perFile)).length;
  const target = Math.min(mib * 1048576, job.maxStoredBytes - 65536);
  // Calibrated where the events have three-digit numbers, as they will; then down by 1% while too large.
  const base = await size(0), perEvent = ((await size(200)) - (await size(100))) / (100 * 450);
  let perFile = Math.floor((target - base) / (perEvent * 450));
  while (perFile > 0 && (await size(perFile)) > target) perFile = Math.floor(perFile * 0.99);
  return build(perFile);
}

/** "views": three uasset-diff entries, each with two graphs of four nodes and one event per graph. */
export async function viewsReport(job: WorkerJob, value: string): Promise<CommitReport> {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const handler: FileHandler = {
    id: "uasset-diff",
    accepts: p => p.endsWith(".uasset"),
    diff: (_a, b) => viewOutput({ graphs: 2, nodes: 4, value, file: Number(new TextDecoder().decode(b)) }),
  };
  const version = (path: string, content: string) => ({ path, contentId: `${"9".repeat(64)}-ctx`, size: async () => 10, read: async () => bytes(content) });
  return buildCommitReport({
    source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", server: job.url.replace(/\/[^/]*$/, ""), access: "temporary bare clone" },
    repository: { id: job.repositoryId, name: "fake", url: job.url, defaultBranch: "main" },
    revision: { id: job.revision, number: 2, parents: [BASE], base: BASE, requested: job.revision },
    warnings: [],
    changes: [1, 2, 3].map(f => {
      const path = `Content/BP_${f}.uasset`;
      return { path, kind: "modified", contentChanged: true, before: version(path, "0"), after: version(path, String(f)) };
    }) as FileChange[],
  }, boundedViewHandlers([handler], job.graphViews !== false), { maxHandledFiles: job.maxHandledFiles, maxFileBytes: job.maxFileBytes });
}

async function run(job: WorkerJob): Promise<void> {
  const write = (report: unknown) => writeFileSync(join(job.workDir, REPORT_FILE), JSON.stringify(report), { flag: "wx" });
  switch (mode) {
    case "views":
    case "views-leak": {
      const env = process.env.LOREHUB_FAKE_VIEW_VALUE ?? "";
      const report = await viewsReport(job, env === "workdir" ? join(job.workDir, "Saved", "x.txt") : env);
      if (mode === "views-leak") report.warnings.push(`Content/x: see ${job.workDir}`);
      const text = workerReportText(report, job.maxStoredBytes);
      if (text === null) throw new WorkerFailure("report_too_large", "too large");
      writeFileSync(join(job.workDir, REPORT_FILE), text, { flag: "wx" });
      return;
    }
    case "hang": return forever();
    case "progress": {
      const progress = new ProgressWriter(job.workDir, { intervalMs: 0 });
      progress.cloning();
      progress.comparing(0, 5);
      progress.comparing(2, 5);
      for (const end = Date.now() + 120_000; !existsSync(join(job.workDir, "release")) && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
      progress.comparing(5, 5);
      return write(await fakeReport(job, true));
    }
    case "stuck": return block();
    case "hang-tree": {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      if (pids) appendFileSync(pids, `child ${child.pid}\n`);
      return forever();
    }
    case "hold":
      mkdirSync(join(job.workDir, "held"));
      writeFileSync(join(job.workDir, "held", "file"), "x");
      writeFileSync(join(job.workDir, "ready"), "");
      return forever();
    case "message":
      process.send!({ hello: "parent" });
      return forever();
    case "crash": process.exit(3);
    case "fail": throw new WorkerFailure("identity_mismatch", "fake mismatch");
    case "big": return write({ padding: "x".repeat(job.maxStoredBytes + 1) });
    case "large": return write(await largeReport(job, Number(process.env.LOREHUB_FAKE_MIB ?? "15.9")));
    case "noisy":
      await Promise.all([spew(process.stderr, 4 << 20), spew(process.stdout, 1 << 20)]);
      break;
    case "noisy-hang":
      for (;;) await Promise.all([spew(process.stderr, 1 << 20), spew(process.stdout, 1 << 20)]);
    case "noisy-stuck": {
      if (pids) appendFileSync(pids, `blocked ${process.pid}
`);
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      for (const end = Date.now() + 120_000; Date.now() < end;) {
        try {
          writeSync(2, `fake worker: still writing ${Date.now()}
`);
        } catch {
          // A full non-blocking pipe (POSIX): try again later.
        }
        Atomics.wait(sleep, 0, 0, 20);
      }
      process.exit(9);
    }
    case "late-output": {
      const late = spawn(process.execPath, ["-e", LATE], { stdio: ["ignore", "ignore", "inherit"], detached: true });
      if (pids) appendFileSync(pids, `late ${late.pid}${String.fromCharCode(10)}`);
      late.unref();
      break;
    }
    case "leak-token": {
      const token = job.accessToken ?? "";
      const pause = () => new Promise(r => setTimeout(r, 30));
      const cut = Math.floor(token.length / 2);
      for (const [stream, prefix] of [[process.stderr, "lore said: "], [process.stdout, "sdk debug: "]] as const) {
        writeSync(stream.fd, prefix + token.slice(0, cut));
        await pause(); // a separate chunk at the parent: the token is split between two reads
        writeSync(stream.fd, token.slice(cut) + " and its signature " + token.slice(token.lastIndexOf(".") + 1) + String.fromCharCode(10));
        await pause();
      }
      throw new Error("authentication failed for " + token);
    }
    case "inherit": {
      // By the mode's type bits: on Windows isFIFO() is false even for a pipe (no S_IFIFO constant there).
      const kind = (fd: number) => ({ 0o010000: "pipe", 0o020000: "character device", 0o100000: "file", 0o140000: "socket" } as Record<number, string>)[fstatSync(fd).mode & 0o170000] ?? "other";
      writeFileSync(`${pids}.inherit.json`, JSON.stringify({
        names: Object.keys(process.env),
        preloaded: (globalThis as { LOREHUB_PRELOADED?: boolean }).LOREHUB_PRELOADED === true,
        stdout: kind(1), stderr: kind(2),
        // Operational readiness: where the Lore token and the download budget reach the worker.
        job: { accessToken: job.accessToken ?? null, maxDownloadBytes: job.maxDownloadBytes ?? null },
        argv: process.argv, execArgv: process.execArgv, envValues: Object.values(process.env),
      }));
      process.stdout.write("fake worker: stdout marker\n");
      process.stderr.write("fake worker: stderr marker\n");
      break;
    }
  }
  const report = await fakeReport(job, mode === "plain");
  if (process.env.LOREHUB_FAKE_TEXT) report.warnings.push(process.env.LOREHUB_FAKE_TEXT);
  if (mode === "wrong-repo") report.repository.id = "d".repeat(32);
  if (mode === "wrong-revision") report.revision.id = "e".repeat(64);
  if (mode === "wrong-base") report.revision.base = null;
  if (mode === "malformed") (report.files[2].processing.output as { summary: unknown }).summary = "not a list";
  if (mode.startsWith("leak:")) {
    const what = mode.slice(5);
    const leaked = { url: job.url, host: job.url.replace(/^lore:\/\//, "").replace(/\/.*$/, ""), workdir: job.workDir, home: homedir(), temp: join(tmpdir(), "lorehub-lore-a1") }[what];
    report.warnings.push(`Content/${what}: see ${leaked}`);
  }
  write(report);
}

if (process.send) runWorker(run, () => "internal_error");
