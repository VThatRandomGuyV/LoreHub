/**
 * Read-only experiments with the Lore SDK, for the repository browser design.
 * Findings: docs/lore-sdk-browsing.md.
 *
 *   node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts browse <lore://host:port> <repository> [path ...]
 *   node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts concurrency <lore://host:port> <repository>
 *
 * Writes nothing to the server. Each run makes a bare clone in a new OS temp
 * directory, prints what the SDK returns and how long it takes, and removes the
 * clone. Local paths in the output are replaced with <temp>.
 *
 * `browse` calls what a repository browser needs: repository list, branches,
 * history with revision metadata, revision trees (folder listings) and
 * per-path history (the paths given, default: every root entry).
 * `concurrency` checks how storage handles behave when shared within one
 * process and across processes, when a holder is killed, and on exceptions.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { LoreGlobalArgs } from "@lore-vcs/sdk/types/args";

type Data = Record<string, unknown>;
interface Result { ok: boolean; ms: number; events: LoreEvent[]; error?: string }

let temp = "";
const tagName = (tag: number) => (LoreEventTag as unknown as Record<number, string>)[tag] ?? String(tag);
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)).replaceAll(temp.replaceAll("\\", "/"), "<temp>").replaceAll(temp, "<temp>");
const quiet = new Set(["LOG", "END", "COMPLETE"]);
const of = (r: Result, tag: string): Data[] => r.events.filter(e => tagName(e.tag) === tag).map(e => e.data as unknown as Data);
const globals = (path: string): LoreGlobalArgs => ({ repositoryPath: path, workingDirectory: path });

/** Run one SDK call and report its status, duration and events. Never throws. */
async function call(start: () => { collectAsync(): Promise<LoreEvent[]> }): Promise<Result> {
  const t0 = performance.now();
  try {
    const events = await start().collectAsync();
    const done = events.find(e => e.tag === LoreEventTag.COMPLETE);
    const status = done?.tag === LoreEventTag.COMPLETE ? done.data.status : -1;
    const ms = Math.round(performance.now() - t0);
    if (status !== 0) return { ok: false, ms, events, error: `status ${status} ${json(done?.data)}` };
    return { ok: true, ms, events };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const detail = e instanceof LoreError ? `code ${e.errorDetail?.errorCode ?? e.returnCode}: ${e.errorDetail?.message ?? e.message}` : String(e);
    return { ok: false, ms, events: [], error: detail };
  }
}

function show(label: string, r: Result, limit = 6) {
  if (!r.ok) return console.log(`\n[${label}] FAILED in ${r.ms} ms: ${json(r.error)}`);
  const counts: Record<string, number> = {};
  for (const e of r.events) if (!quiet.has(tagName(e.tag))) counts[tagName(e.tag)] = (counts[tagName(e.tag)] ?? 0) + 1;
  console.log(`\n[${label}] ok in ${r.ms} ms; events ${json(counts)}`);
  for (const e of r.events.filter(e => !quiet.has(tagName(e.tag))).slice(0, limit)) console.log(`  ${tagName(e.tag)} ${json(e.data)}`);
}

async function bareClone(url: string, path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  const r = await call(() => lore.repositoryClone(globals(path), { repositoryUrl: url, bare: true }));
  if (!r.ok) throw new Error(`bare clone of ${url} failed: ${r.error}`);
}

/** Open storage, run `use`, and always release the tree handles and the storage handle, even if `use` throws. */
async function withStorage<T>(clone: string, use: (store: number, trees: number[]) => Promise<T>): Promise<T> {
  const opened = await call(() => lore.storageOpen(globals(clone), { repositoryPath: clone }));
  const store = of(opened, "STORAGE_OPENED")[0]?.handleId as number | undefined;
  if (!opened.ok || !store) throw new Error(`storage open failed: ${opened.error}`);
  const trees: number[] = [];
  try {
    return await use(store, trees);
  } finally {
    for (const handleId of trees) await call(() => lore.revisionTreeClose(globals(clone), { id: 0, handle: { handleId } }));
    const closed = await call(() => lore.storageClose(globals(clone), { handle: { handleId: store } }));
    if (!closed.ok) console.log(`  (storage close failed: ${closed.error})`);
  }
}

async function loadTree(clone: string, store: number, trees: number[], repository: string, revisionHash: string): Promise<number> {
  const r = await call(() => lore.revisionTreeLoad(globals(clone), { store: { handleId: store }, repository, revisionHash }));
  const handleId = of(r, "REVISION_TREE_LOADED")[0]?.handleId as number | undefined;
  if (!r.ok || !handleId) throw new Error(`revision tree load failed: ${r.error}`);
  trees.push(handleId);
  return handleId;
}

// ---------------------------------------------------------------- browse

async function browse(server: string, repository: string, paths: string[]) {
  const clone = join(temp, "clone");
  show("repositoryList", await call(() => lore.repositoryList({ workingDirectory: temp }, { url: server })), 50);
  const t0 = performance.now();
  await bareClone(`${server}/${repository}`, clone);
  console.log(`\n[repositoryClone bare] ok in ${Math.round(performance.now() - t0)} ms`);
  const g = globals(clone);
  const info = await call(() => lore.repositoryInfo(g, {}));
  show("repositoryInfo", info);
  const repoId = String(of(info, "REPOSITORY_DATA")[0]?.id ?? "");
  show("branchList", await call(() => lore.branchList(g, { archived: true })), 20);
  show("branchLatestList", await call(() => lore.branchLatestList(g, {})), 20);
  const history = await call(() => lore.revisionHistory(g, { length: 0 }));
  show("revisionHistory", history, 40);
  const revisions = of(history, "REVISION_HISTORY_ENTRY");
  const head = revisions[0];
  if (head) {
    show(`revisionInfo ${head.revisionNumber} with metadata and delta`, await call(() => lore.revisionInfo(g, { revision: String(head.revision), delta: true, metadata: true })), 20);
    show(`revisionMetadataList ${head.revisionNumber}`, await call(() => lore.revisionMetadataList(g, { revision: String(head.revision) })));
  }

  let rootNames: string[] = [];
  await withStorage(clone, async (store, trees) => {
    for (const r of revisions) {
      const handle = { handleId: await loadTree(clone, store, trees, repoId, String(r.revision)) };
      show(`revisionTreeInfo ${r.revisionNumber}`, await call(() => lore.revisionTreeInfo(g, { id: 1, handle })));
      const root = await call(() => lore.revisionTreeResolvePath(g, { id: 2, handle, path: "" }));
      const nodeId = of(root, "REVISION_TREE_RESOLVE_PATH_COMPLETE")[0]?.nodeId as number;
      const children = await call(() => lore.revisionTreeListChildren(g, { id: 3, handle, parentNodeId: nodeId }));
      show(`listChildren of root @${r.revisionNumber}`, children, 50);
      if (r === head) rootNames = of(children, "REVISION_TREE_CHILD").map(c => String(c.name));
    }
  });

  for (const path of paths.length ? paths : rootNames) {
    const r = await call(() => lore.fileHistory(g, { path, length: 10 }));
    show(`fileHistory "${path}"`, r, 2);
    for (const h of of(r, "FILE_HISTORY")) console.log(`    r${h.revisionNumber} action ${h.action} path ${json(h.path)} from ${json(h.fromPath)} size ${h.size}`);
  }
}

// ---------------------------------------------------------------- concurrency

/** Child mode: open storage on `clone`, optionally load a tree and close the storage handle first, then hold until killed or `ms` passes. */
async function hold(clone: string, ms: number, mode: string) {
  const g = globals(clone);
  const opened = await call(() => lore.storageOpen(g, { repositoryPath: clone }));
  const store = of(opened, "STORAGE_OPENED")[0]?.handleId as number;
  if (mode === "tree-after-close") {
    const info = await call(() => lore.repositoryInfo(g, {}));
    const latest = await call(() => lore.revisionHistory(g, { length: 1 }));
    const tree = await call(() => lore.revisionTreeLoad(g, { store: { handleId: store }, repository: String(of(info, "REPOSITORY_DATA")[0]?.id), revisionHash: String(of(latest, "REVISION_HISTORY_ENTRY")[0]?.revision) }));
    await call(() => lore.storageClose(g, { handle: { handleId: store } }));
    console.log(`HELD tree ${tree.ok} (storage handle closed, tree open)`);
  } else {
    console.log(`HELD storage ${opened.ok}`);
  }
  await new Promise(r => setTimeout(r, ms));
  process.exit(0);
}

function startHolder(clone: string, ms: number, mode = "storage"): Promise<{ child: ChildProcess; heldAt: number; endsAt: number }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), "hold", clone, String(ms), mode], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (b: Buffer) => {
      const line = b.toString();
      if (line.startsWith("HELD")) { const now = performance.now(); console.log(`  holder: ${line.trim()}`); resolve({ child, heldAt: now, endsAt: now + ms }); }
    });
    child.on("exit", code => reject(new Error(`holder exited early with ${code}`)));
  });
}

const exited = (child: ChildProcess) => new Promise<void>(r => (child.exitCode !== null || child.signalCode !== null ? r() : child.once("exit", () => r())));

/** Run `start` with a deadline. A native call can't be cancelled, so a call still running at the deadline is reported as blocked and left behind. */
async function timed(label: string, start: () => { collectAsync(): Promise<LoreEvent[]> }, deadlineMs: number): Promise<Result | null> {
  const r = await Promise.race([call(start), new Promise<null>(res => setTimeout(() => res(null), deadlineMs))]);
  if (r === null) console.log(`  ${label}: still blocked after ${deadlineMs} ms`);
  else console.log(`  ${label}: ${r.ok ? "ok" : `FAILED (${r.error})`} after ${r.ms} ms`);
  return r;
}

async function concurrency(server: string, repository: string) {
  const url = `${server}/${repository}`;
  const clone = join(temp, "clone");
  await bareClone(url, clone);
  const g = globals(clone);
  const info = await call(() => lore.repositoryInfo(g, {}));
  const repoId = String(of(info, "REPOSITORY_DATA")[0]?.id);
  const head = String(of(await call(() => lore.revisionHistory(g, { length: 1 })), "REVISION_HISTORY_ENTRY")[0]?.revision);
  const somePath = String(of(await call(() => lore.revisionInfo(g, { revision: head, delta: true, metadata: false })), "REVISION_INFO_DELTA")[0]?.path);

  console.log("\n1. One process: two storage handles on the same clone at once");
  const a = await call(() => lore.storageOpen(g, { repositoryPath: clone }));
  const b = await timed("second storageOpen", () => lore.storageOpen(g, { repositoryPath: clone }), 10_000);
  console.log("\n2. One process: ordinary calls while a storage handle is open");
  await timed("revisionHistory", () => lore.revisionHistory(g, { length: 0 }), 10_000);
  await timed(`fileHistory "${somePath}"`, () => lore.fileHistory(g, { path: somePath, length: 5 }), 10_000);
  for (const r of [a, b]) {
    const h = r && of(r, "STORAGE_OPENED")[0]?.handleId as number | undefined;
    if (h) await call(() => lore.storageClose(g, { handle: { handleId: h } }));
  }

  console.log("\n3. One process: one storage handle, 3 trees loaded at once, 20 listings in parallel");
  await withStorage(clone, async (store, trees) => {
    const handles = await Promise.all([0, 1, 2].map(() => loadTree(clone, store, trees, repoId, head)));
    const root = of(await call(() => lore.revisionTreeResolvePath(g, { id: 0, handle: { handleId: handles[0] }, path: "" })), "REVISION_TREE_RESOLVE_PATH_COMPLETE")[0]?.nodeId as number;
    const one = await call(() => lore.revisionTreeListChildren(g, { id: 0, handle: { handleId: handles[0] }, parentNodeId: root }));
    console.log(`  one listing alone: ${one.ok ? `ok, ${of(one, "REVISION_TREE_CHILD").length} children` : `FAILED (${one.error})`}`);
    const t0 = performance.now();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => call(() => lore.revisionTreeListChildren(g, { id: i + 1, handle: { handleId: handles[i % 3] }, parentNodeId: root }))));
    const failed = results.find(r => !r.ok);
    console.log(`  ${results.filter(r => r.ok).length}/20 ok in ${Math.round(performance.now() - t0)} ms${failed ? `; first failure: ${failed.error}` : ""}`);
  });

  console.log("\n4. One process: 20 history calls in parallel versus one after another");
  let t0 = performance.now();
  for (let i = 0; i < 20; i++) await call(() => lore.revisionHistory(g, { length: 0 }));
  const sequential = Math.round(performance.now() - t0);
  t0 = performance.now();
  const parallel = await Promise.all(Array.from({ length: 20 }, () => call(() => lore.revisionHistory(g, { length: 0 }))));
  console.log(`  sequential ${sequential} ms; parallel ${Math.round(performance.now() - t0)} ms, ${parallel.filter(r => r.ok).length}/20 ok`);

  console.log("\n5. Two processes: another process holds a storage handle on the clone for 6 s");
  let held = await startHolder(clone, 6000);
  await timed("revisionHistory", () => lore.revisionHistory(g, { length: 0 }), 15_000);
  await timed("storageOpen", () => lore.storageOpen(g, { repositoryPath: clone }), 15_000).then(async r => {
    const h = r && of(r, "STORAGE_OPENED")[0]?.handleId as number | undefined;
    if (h) await call(() => lore.storageClose(g, { handle: { handleId: h } }));
  });
  console.log(`  (holder's 6 s ended ${Math.round(performance.now() - held.endsAt)} ms ago)`);
  await exited(held.child);

  console.log("\n6. Two processes: the holder closed its storage handle but keeps a revision tree open for 6 s");
  held = await startHolder(clone, 6000, "tree-after-close");
  await timed("storageOpen", () => lore.storageOpen(g, { repositoryPath: clone }), 15_000).then(async r => {
    const h = r && of(r, "STORAGE_OPENED")[0]?.handleId as number | undefined;
    if (h) await call(() => lore.storageClose(g, { handle: { handleId: h } }));
  });
  console.log(`  (holder's 6 s ended ${Math.round(performance.now() - held.endsAt)} ms ago)`);
  await exited(held.child);

  console.log("\n7. Two processes: the holder is killed while holding storage");
  const killClone = join(temp, "clone-kill");
  await bareClone(url, killClone);
  held = await startHolder(killClone, 60_000);
  held.child.kill("SIGKILL");
  await exited(held.child);
  console.log("  holder killed");
  await timed("storageOpen after kill", () => lore.storageOpen(globals(killClone), { repositoryPath: killClone }), 15_000).then(async r => {
    const h = r && of(r, "STORAGE_OPENED")[0]?.handleId as number | undefined;
    if (h) await call(() => lore.storageClose(globals(killClone), { handle: { handleId: h } }));
  });

  console.log("\n8. Exception while a tree is open: handles released in finally, clone removable");
  const excClone = join(temp, "clone-exception");
  await bareClone(url, excClone);
  try {
    await withStorage(excClone, async (store, trees) => {
      await loadTree(excClone, store, trees, repoId, head);
      throw new Error("simulated failure");
    });
  } catch (e) {
    console.log(`  caught: ${(e as Error).message}`);
  }
  try {
    rmSync(excClone, { recursive: true });
    console.log("  clone removed: no files left locked");
  } catch (e) {
    console.log(`  clone NOT removable: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------- main

const [mode, ...args] = process.argv.slice(2);
if (mode === "hold") {
  await hold(args[0], Number(args[1]), args[2]);
} else if ((mode === "browse" || mode === "concurrency") && args.length >= 2) {
  temp = mkdtempSync(join(tmpdir(), "lorehub-probe-"));
  let code = 0;
  try {
    if (mode === "browse") await browse(args[0], args[1], args.slice(2));
    else await concurrency(args[0], args[1]);
  } catch (e) {
    console.error(e);
    code = 1;
  }
  try { rmSync(temp, { recursive: true, force: true }); } catch (e) { console.log(`\n(could not remove the temp directory: ${(e as Error).message})`); }
  // A call blocked in native code would keep the process alive.
  process.exit(code);
} else {
  console.error("usage: lore-sdk-probe.ts (browse <lore://host:port> <repository> [path ...] | concurrency <lore://host:port> <repository>)");
  process.exit(2);
}
