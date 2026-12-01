/**
 * Experiments with the Lore SDK, for the repository browser design.
 * Findings: docs/lore-sdk-browsing.md.
 *
 *   node --experimental-strip-types --no-warnings scripts/lore-sdk-probe.ts <mode> <lore://host:port> <repository> [...]
 *
 * Read-only modes (nothing is written to the server):
 *   browse      <server> <repo> [path ...]  repository list, branches, history with metadata,
 *                                           revision trees and per-path history
 *   concurrency <server> <repo>             storage handles within one process and across processes
 *   history     <server> <repo>             revisionHistory paging and branch semantics
 *
 * Modes that push, only to a repository whose name ends in "-scratch", and only with --allow-push:
 *   scratch-push <server> <repo> --allow-push <count> [branch]
 *        creates the repository if missing, then commits and pushes <count> small text
 *        revisions to [branch] (default: the current branch; created from its head if missing)
 *   freshness    <server> <repo> --allow-push
 *        makes a bare clone, pushes one revision from a separate working copy, and checks
 *        what the bare clone sees before and after candidate refresh calls
 *
 * Every mode works in a new OS temp directory and removes it afterwards. Local paths in
 * the output are shown as <temp>.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { LoreGlobalArgs } from "@lore-vcs/sdk/types/args";

type Data = Record<string, unknown>;
type Start = () => { collectAsync(): Promise<LoreEvent[]> };
interface Result { ok: boolean; ms: number; events: LoreEvent[]; error?: string }

let temp = "";
const tagName = (tag: number) => (LoreEventTag as unknown as Record<number, string>)[tag] ?? String(tag);
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)).replaceAll(temp.replaceAll("\\", "/"), "<temp>").replaceAll(temp, "<temp>");
const quiet = new Set(["LOG", "END", "COMPLETE"]);
const of = (r: Result | null, tag: string): Data[] => (r?.events ?? []).filter(e => tagName(e.tag) === tag).map(e => e.data as unknown as Data);
const globals = (path: string, extra: Partial<LoreGlobalArgs> = {}): LoreGlobalArgs => ({ repositoryPath: path, workingDirectory: path, ...extra });
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const short = (hash: unknown) => String(hash).slice(0, 10);

/** Run one SDK call and report its status, duration and events. Never throws. */
async function call(start: Start): Promise<Result> {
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

async function closeStorage(path: string, handleId: number): Promise<Result> {
  return call(() => lore.storageClose(globals(path), { handle: { handleId } }));
}

/** Releases the storage handle a storageOpen result carries, if any, and reports a failed close. */
const releaseOpened = (path: string) => async (r: Result) => {
  const handleId = of(r, "STORAGE_OPENED")[0]?.handleId as number | undefined;
  if (!handleId) return;
  const closed = await closeStorage(path, handleId);
  if (!closed.ok) console.log(`  !! storage close failed: ${closed.error}`);
};

/**
 * Open storage, run `use`, and always release: every loaded tree, then the storage handle,
 * even if `use` throws. Every close result is checked and reported.
 */
async function withStorage<T>(clone: string, use: (store: number, trees: number[]) => Promise<T>): Promise<T> {
  const opened = await call(() => lore.storageOpen(globals(clone), { repositoryPath: clone }));
  const store = of(opened, "STORAGE_OPENED")[0]?.handleId as number | undefined;
  if (!opened.ok || !store) throw new Error(`storage open failed: ${opened.error}`);
  const trees: number[] = [];
  try {
    return await use(store, trees);
  } finally {
    const failures: string[] = [];
    for (const handleId of trees) {
      const r = await call(() => lore.revisionTreeClose(globals(clone), { id: 0, handle: { handleId } }));
      const code = of(r, "REVISION_TREE_CLOSE_COMPLETE")[0]?.errorCode;
      if (!r.ok || (code !== undefined && code !== 0)) failures.push(`tree ${handleId}: ${r.error ?? `errorCode ${code}`}`);
    }
    const closed = await closeStorage(clone, store);
    if (!closed.ok) failures.push(`storage: ${closed.error}`);
    console.log(`  released: ${trees.length - failures.filter(f => f.startsWith("tree")).length}/${trees.length} trees closed, storage ${closed.ok ? "closed" : "NOT closed"}${failures.length ? `; failures: ${failures.join("; ")}` : ""}`);
  }
}

async function loadTree(clone: string, store: number, trees: number[], repository: string, revisionHash: string): Promise<number> {
  const r = await call(() => lore.revisionTreeLoad(globals(clone), { store: { handleId: store }, repository, revisionHash }));
  const handleId = of(r, "REVISION_TREE_LOADED")[0]?.handleId as number | undefined;
  if (!r.ok || !handleId) throw new Error(`revision tree load failed: ${r.error}`);
  trees.push(handleId);
  return handleId;
}

async function resolve(clone: string, handleId: number, path: string, id = 1): Promise<number | undefined> {
  const r = await call(() => lore.revisionTreeResolvePath(globals(clone), { id, handle: { handleId }, path }));
  const done = of(r, "REVISION_TREE_RESOLVE_PATH_COMPLETE")[0];
  return r.ok && done && done.errorCode === 0 ? (done.nodeId as number) : undefined;
}

/** History entries, each with its metadata (the METADATA events that follow it). */
function historyEntries(r: Result | null): { revision: string; number: number; parents: string[]; message?: string; timestamp?: number }[] {
  const out: { revision: string; number: number; parents: string[]; message?: string; timestamp?: number }[] = [];
  for (const e of r?.events ?? []) {
    const d = e.data as unknown as Data;
    if (tagName(e.tag) === "REVISION_HISTORY_ENTRY") out.push({ revision: String(d.revision), number: Number(d.revisionNumber), parents: (d.parent as string[]).filter(p => !/^0+$/.test(p)) });
    else if (tagName(e.tag) === "METADATA" && out.length) {
      const v = (d.value as Data)?.data;
      if (d.key === "message") out[out.length - 1].message = String(v);
      if (d.key === "timestamp") out[out.length - 1].timestamp = Number(v);
    }
  }
  return out;
}
const numbers = (r: Result | null) => (r?.ok ? historyEntries(r).map(e => e.number).join(",") || "(none)" : `FAILED (${r?.error})`);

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
      const handleId = await loadTree(clone, store, trees, repoId, String(r.revision));
      show(`revisionTreeInfo ${r.revisionNumber}`, await call(() => lore.revisionTreeInfo(g, { id: 1, handle: { handleId } })));
      const root = await resolve(clone, handleId, "");
      const children = await call(() => lore.revisionTreeListChildren(g, { id: 3, handle: { handleId }, parentNodeId: root ?? -1 }));
      show(`listChildren of root (node ${root}) @${r.revisionNumber}`, children, 50);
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
    const closed = await closeStorage(clone, store);
    console.log(`HELD tree ${tree.ok}, storage handle closed ${closed.ok}`);
  } else {
    console.log(`HELD storage ${opened.ok}`);
  }
  await sleep(ms);
  process.exit(0);
}

function startHolder(clone: string, ms: number, mode = "storage"): Promise<{ child: ChildProcess; endsAt: number }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), "hold", clone, String(ms), mode], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (b: Buffer) => {
      const line = b.toString();
      if (line.startsWith("HELD")) { console.log(`  holder: ${line.trim()}`); resolve({ child, endsAt: performance.now() + ms }); }
    });
    child.on("exit", code => reject(new Error(`holder exited early with ${code}`)));
  });
}

const exited = (child: ChildProcess) => new Promise<void>(r => (child.exitCode !== null || child.signalCode !== null ? r() : child.once("exit", () => r())));

/** Calls that outlived their deadline. Each still releases what it acquired when it completes. */
const late: Promise<void>[] = [];

/**
 * Run `start` with a deadline. A native call can't be cancelled: one still running at the
 * deadline is reported as blocked, and `release` runs on its result whenever it completes,
 * so a late storage handle is still closed. `release` also runs on an in-time result.
 */
async function timed(label: string, start: Start, deadlineMs: number, release?: (r: Result) => Promise<void>): Promise<Result | null> {
  const pending = call(start);
  const r = await Promise.race([pending, sleep(deadlineMs).then(() => null)]);
  if (r === null) {
    console.log(`  ${label}: still blocked after ${deadlineMs} ms`);
    late.push(pending.then(async lr => {
      console.log(`  (late) ${label}: ${lr.ok ? "ok" : `FAILED (${lr.error})`} after ${lr.ms} ms`);
      if (release) await release(lr);
    }));
  } else {
    console.log(`  ${label}: ${r.ok ? "ok" : `FAILED (${r.error})`} after ${r.ms} ms`);
    if (release) await release(r);
  }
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

  console.log("\n1. One process: a second storage handle on the same clone while the first is open");
  const first = await call(() => lore.storageOpen(g, { repositoryPath: clone }));
  console.log(`  first storageOpen: ${first.ok ? "ok" : `FAILED (${first.error})`}`);
  await timed("second storageOpen (closed again at once)", () => lore.storageOpen(g, { repositoryPath: clone }), 10_000, releaseOpened(clone));

  console.log("\n2. One process: ordinary calls while the first storage handle is open");
  await timed("revisionHistory", () => lore.revisionHistory(g, { length: 0 }), 10_000);
  await timed(`fileHistory "${somePath}"`, () => lore.fileHistory(g, { path: somePath, length: 5 }), 10_000);
  await releaseOpened(clone)(first);

  console.log("\n3. One process: 3 trees of the same revision from one storage handle, root resolved per tree, 21 listings in parallel");
  await withStorage(clone, async (store, trees) => {
    const handles = await Promise.all([0, 1, 2].map(() => loadTree(clone, store, trees, repoId, head)));
    const roots = await Promise.all(handles.map((h, i) => resolve(clone, h, "", 100 + i)));
    console.log(`  tree handles ${json(handles)}; root node per tree ${json(roots)}`);
    const t0 = performance.now();
    const results = await Promise.all(Array.from({ length: 21 }, (_, i) => call(() => lore.revisionTreeListChildren(g, { id: i + 1, handle: { handleId: handles[i % 3] }, parentNodeId: roots[i % 3] ?? -1 }))));
    const failed = results.find(r => !r.ok);
    console.log(`  ${results.filter(r => r.ok).length}/21 ok in ${Math.round(performance.now() - t0)} ms${failed ? `; first failure: ${failed.error}` : ""}`);

    console.log("\n3b. Which argument made the earlier listings fail: call id 0, or an unresolved node id?");
    const h = handles[0];
    for (const [label, id, node] of [["call id 0, resolved root", 0, roots[0]], ["call id 7, resolved root", 7, roots[0]], ["call id 7, node 0 (not resolved)", 7, 0], ["call id 0, node 0 (not resolved)", 0, 0]] as const) {
      const r = await call(() => lore.revisionTreeListChildren(g, { id, handle: { handleId: h }, parentNodeId: node ?? -1 }));
      console.log(`  ${label}: ${r.ok ? `ok, ${of(r, "REVISION_TREE_CHILD").length} children` : `FAILED (${r.error})`}`);
    }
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
  await timed("storageOpen", () => lore.storageOpen(g, { repositoryPath: clone }), 15_000, releaseOpened(clone));
  console.log(`  (holder's 6 s ended ${Math.round(performance.now() - held.endsAt)} ms ago)`);
  await exited(held.child);

  console.log("\n6. Two processes: the holder closed its storage handle but keeps a revision tree open for 6 s");
  held = await startHolder(clone, 6000, "tree-after-close");
  await timed("storageOpen", () => lore.storageOpen(g, { repositoryPath: clone }), 15_000, releaseOpened(clone));
  console.log(`  (holder's 6 s ended ${Math.round(performance.now() - held.endsAt)} ms ago)`);
  await exited(held.child);

  console.log("\n7. Two processes: the holder is killed while holding storage");
  const killClone = join(temp, "clone-kill");
  await bareClone(url, killClone);
  held = await startHolder(killClone, 60_000);
  held.child.kill("SIGKILL");
  await exited(held.child);
  console.log("  holder killed");
  await timed("storageOpen after kill", () => lore.storageOpen(globals(killClone), { repositoryPath: killClone }), 15_000, releaseOpened(killClone));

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

  if (late.length) {
    console.log(`\nWaiting for ${late.length} late call(s) to complete and release`);
    const all = Promise.all(late).then(() => true);
    console.log((await Promise.race([all, sleep(60_000).then(() => false)])) ? "  all late calls completed and released" : "  !! late calls still running after 60 s");
  } else {
    console.log("\nNo call outlived its deadline, so no late handles to release.");
  }
}

// ---------------------------------------------------------------- history

async function history(server: string, repository: string) {
  const clone = join(temp, "clone");
  await bareClone(`${server}/${repository}`, clone);
  const g = globals(clone);
  const branches = of(await call(() => lore.branchList(g, { archived: false })), "BRANCH_LIST_ENTRY").filter(b => b.location === 1);
  console.log(`\nbranches (server side): ${branches.map(b => `${b.name}@${short(b.latest)}`).join(", ")}`);

  for (const b of branches) {
    const all = await call(() => lore.revisionHistory(g, { branch: String(b.name), length: 0 }));
    console.log(`\n[${b.name}] full history (branch: "${b.name}"): numbers ${numbers(all)}`);
    for (const e of historyEntries(all)) console.log(`    r${e.number} ${short(e.revision)} parents ${e.parents.map(short).join(",") || "-"} "${e.message}"`);
    const only = await call(() => lore.revisionHistory(g, { branch: String(b.name), onlyBranch: true, length: 0 }));
    console.log(`  with onlyBranch: numbers ${numbers(only)}`);
    const byHash = await call(() => lore.revisionHistory(g, { revision: String(b.latest), length: 0 }));
    console.log(`  from its latest hash, no branch argument: numbers ${numbers(byHash)}`);
  }

  const main = branches.find(b => b.name === "main") ?? branches[0];
  if (!main) return;
  const headHash = String(main.latest);
  console.log(`\nPaging ${main.name} from its latest revision ${short(headHash)}, 3 per page`);
  const page1 = await call(() => lore.revisionHistory(g, { revision: headHash, length: 3 }));
  const p1 = historyEntries(page1);
  console.log(`  page 1 (revision = latest, length 3): numbers ${numbers(page1)}`);
  const lastOfPage1 = p1[p1.length - 1];
  if (lastOfPage1) {
    const again = await call(() => lore.revisionHistory(g, { revision: lastOfPage1.revision, length: 3 }));
    console.log(`  revision = last entry of page 1 (r${lastOfPage1.number}), length 3: numbers ${numbers(again)}  <- is the start revision included?`);
    const four = await call(() => lore.revisionHistory(g, { revision: headHash, length: 4 }));
    const p4 = historyEntries(four);
    const cursor = p4[3];
    console.log(`  length 4 from latest: numbers ${numbers(four)}; 4th entry r${cursor?.number} used as cursor`);
    if (cursor) console.log(`  page 2 (revision = cursor, length 3): numbers ${numbers(await call(() => lore.revisionHistory(g, { revision: cursor.revision, length: 3 })))}`);
    const withBranch = await call(() => lore.revisionHistory(g, { revision: lastOfPage1.revision, branch: String(main.name), length: 3 }));
    console.log(`  revision = r${lastOfPage1.number} with branch "${main.name}": numbers ${numbers(withBranch)}`);
  }
  for (const other of branches.filter(b => b !== main)) {
    const mixed = await call(() => lore.revisionHistory(g, { revision: String(other.latest), branch: String(main.name), length: 0 }));
    console.log(`  revision = ${other.name}'s latest with branch "${main.name}": numbers ${numbers(mixed)}`);
  }
  const bogus = await call(() => lore.revisionHistory(g, { revision: "ab".repeat(32), length: 3 }));
  console.log(`  unknown revision hash: ${bogus.ok ? `ok, numbers ${numbers(bogus)}` : `FAILED (${bogus.error})`}`);
  const nobranch = await call(() => lore.revisionHistory(g, { branch: "no-such-branch", length: 3 }));
  console.log(`  unknown branch name: ${nobranch.ok ? `ok, numbers ${numbers(nobranch)}` : `FAILED (${nobranch.error})`}`);
}

// ---------------------------------------------------------------- pushing modes (scratch only)

function requireScratch(repository: string, flags: string[]) {
  if (!repository.endsWith("-scratch")) throw new Error(`refusing to push: "${repository}" does not end in "-scratch"`);
  if (!flags.includes("--allow-push")) throw new Error("refusing to push without --allow-push");
}

/** A working copy of `url` (created on the server if `create`), on `branch` if given. */
async function workingCopy(server: string, repository: string, path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  const names = of(await call(() => lore.repositoryList({ workingDirectory: temp }, { url: server })), "REPOSITORY_LIST_ENTRY").map(r => r.name);
  const g = globals(path);
  if (!names.includes(repository)) {
    const r = await call(() => lore.repositoryCreate(g, { repositoryUrl: `${server}/${repository}`, description: "LoreHub probe scratch repository" }));
    if (!r.ok) throw new Error(`repository create failed: ${r.error}`);
    console.log(`created ${repository}`);
  } else {
    const r = await call(() => lore.repositoryClone(g, { repositoryUrl: `${server}/${repository}`, bare: false }));
    if (!r.ok) throw new Error(`clone failed: ${r.error}`);
  }
}

async function switchTo(path: string, branch: string): Promise<void> {
  const g = globals(path);
  const existing = of(await call(() => lore.branchList(g, { archived: false })), "BRANCH_LIST_ENTRY");
  if (existing.some(b => b.name === branch && b.isCurrent)) return;
  if (existing.some(b => b.name === branch)) {
    const r = await call(() => lore.branchSwitch(g, { branch }));
    if (!r.ok) throw new Error(`branch switch failed: ${r.error}`);
    return;
  }
  const created = await call(() => lore.branchCreate(g, { branch }));
  if (!created.ok) throw new Error(`branch create failed: ${created.error}`);
  const current = of(await call(() => lore.branchList(g, { archived: false })), "BRANCH_LIST_ENTRY").find(b => b.isCurrent);
  if (current?.name !== branch) {
    const r = await call(() => lore.branchSwitch(g, { branch }));
    if (!r.ok) throw new Error(`branch switch failed: ${r.error}`);
  }
  console.log(`created branch ${branch}`);
}

/** Commit and push `count` revisions, each adding one small text file and updating notes.txt. Returns the new hashes. */
async function pushRevisions(path: string, label: string, count: number): Promise<string[]> {
  const g = globals(path);
  const hashes: string[] = [];
  for (let i = 1; i <= count; i++) {
    const stamp = `${label} ${i} ${new Date().toISOString()}`;
    mkdirSync(join(path, "revs"), { recursive: true });
    writeFileSync(join(path, "revs", `${label.replace(/\W+/g, "-")}-${Date.now()}-${i}.txt`), `${stamp}\n`);
    writeFileSync(join(path, "notes.txt"), `Last probe revision: ${stamp}\n`);
    const staged = await call(() => lore.fileStage(g, { paths: ["revs", "notes.txt"], scan: true }));
    if (!staged.ok) throw new Error(`stage failed: ${staged.error}`);
    const committed = await call(() => lore.revisionCommit(g, { message: `Probe: ${label} ${i}` }));
    if (!committed.ok) throw new Error(`commit failed: ${committed.error}`);
    const pushed = await call(() => lore.branchPush(g, {}));
    if (!pushed.ok) throw new Error(`push failed: ${pushed.error}`);
    const head = historyEntries(await call(() => lore.revisionHistory(g, { length: 1 })))[0];
    hashes.push(head.revision);
    console.log(`pushed r${head.number} ${short(head.revision)} "Probe: ${label} ${i}"`);
  }
  return hashes;
}

async function scratchPush(server: string, repository: string, rest: string[]) {
  requireScratch(repository, rest);
  const [count, branch] = rest.filter(a => a !== "--allow-push");
  const wc = join(temp, "work");
  await workingCopy(server, repository, wc);
  if (branch) await switchTo(wc, branch);
  await pushRevisions(wc, branch ?? "main", Number(count ?? 1));
}

async function freshness(server: string, repository: string, rest: string[]) {
  requireScratch(repository, rest);
  const bare = join(temp, "bare");
  await bareClone(`${server}/${repository}`, bare);
  const g = globals(bare);
  const info = await call(() => lore.repositoryInfo(g, {}));
  const repoId = String(of(info, "REPOSITORY_DATA")[0]?.id);
  const before = historyEntries(await call(() => lore.revisionHistory(g, { length: 1 })))[0];
  console.log(`bare clone made; its latest revision: r${before.number} ${short(before.revision)}`);

  const wc = join(temp, "work");
  await workingCopy(server, repository, wc);
  const [pushedHash] = await pushRevisions(wc, "freshness", 1);

  const look = async (label: string, extra: Partial<LoreGlobalArgs> = {}) => {
    const gg = globals(bare, extra);
    console.log(`\n${label}`);
    const h = historyEntries(await call(() => lore.revisionHistory(gg, { length: 1 })))[0];
    console.log(`  revisionHistory (current branch) latest: r${h?.number} ${short(h?.revision)} ${h?.revision === pushedHash ? "= pushed" : "(not the pushed revision)"}`);
    const hb = historyEntries(await call(() => lore.revisionHistory(gg, { branch: "main", length: 1 })))[0];
    console.log(`  revisionHistory branch "main" latest: r${hb?.number} ${short(hb?.revision)} ${hb?.revision === pushedHash ? "= pushed" : "(not the pushed revision)"}`);
    for (const b of of(await call(() => lore.branchList(gg, { archived: false })), "BRANCH_LIST_ENTRY")) console.log(`  branchList location ${b.location} ${b.name} latest ${short(b.latest)} ${b.latest === pushedHash ? "= pushed" : ""}`);
    for (const b of of(await call(() => lore.branchLatestList(gg, {})), "BRANCH_LATEST_LIST_ENTRY")) console.log(`  branchLatestList latest ${short(b.revision)} ${b.revision === pushedHash ? "= pushed" : ""}`);
    const ri = await call(() => lore.revisionInfo(gg, { revision: pushedHash, delta: false, metadata: true }));
    console.log(`  revisionInfo(pushed hash): ${ri.ok ? "ok" : `FAILED (${ri.error})`}`);
    const fromPushed = await call(() => lore.revisionHistory(gg, { revision: pushedHash, length: 2 }));
    console.log(`  revisionHistory from pushed hash: numbers ${numbers(fromPushed)}`);
    const anchored = await call(() => lore.revisionHistory(gg, { revision: before.revision, length: 2 }));
    console.log(`  revisionHistory from the earlier latest r${before.number}: numbers ${numbers(anchored)} (anchored: the push must not appear)`);
    try {
      await withStorage(bare, async (store, trees) => {
        await loadTree(bare, store, trees, repoId, pushedHash);
        console.log("  revisionTreeLoad(pushed hash): ok");
      });
    } catch (e) {
      console.log(`  revisionTreeLoad(pushed hash): FAILED (${(e as Error).message})`);
    }
  };

  await look("A. Bare clone, no refresh, default globals");
  await look("B. Bare clone, globals remote: true", { remote: true });
  const sync = await call(() => lore.revisionSync(g, {}));
  console.log(`\nrevisionSync({}) on the bare clone: ${sync.ok ? `ok in ${sync.ms} ms` : `FAILED (${sync.error})`}`);
  await look("C. After revisionSync");
  const sw = await call(() => lore.branchSwitch(g, { branch: "main", bare: true }));
  console.log(`\nbranchSwitch({ branch: "main", bare: true }) on the bare clone: ${sw.ok ? `ok in ${sw.ms} ms` : `FAILED (${sw.error})`}`);
  await look("D. After branchSwitch bare");
}

// ---------------------------------------------------------------- main

const [mode, ...args] = process.argv.slice(2);
const modes: Record<string, (server: string, repo: string, rest: string[]) => Promise<void>> = {
  browse: (s, r, rest) => browse(s, r, rest),
  concurrency: (s, r) => concurrency(s, r),
  history: (s, r) => history(s, r),
  "scratch-push": scratchPush,
  freshness,
};
if (mode === "hold") {
  await hold(args[0], Number(args[1]), args[2]);
} else if (mode && modes[mode] && args.length >= 2) {
  temp = mkdtempSync(join(tmpdir(), "lorehub-probe-"));
  let code = 0;
  try {
    await modes[mode](args[0], args[1], args.slice(2));
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e).replaceAll(temp, "<temp>"));
    code = 1;
  }
  try { rmSync(temp, { recursive: true, force: true }); } catch (e) { console.log(`\n(could not remove the temp directory: ${(e as Error).message.replaceAll(temp, "<temp>")})`); }
  // A call blocked in native code would keep the process alive.
  process.exit(code);
} else {
  console.error("usage: lore-sdk-probe.ts (browse|concurrency|history) <lore://host:port> <repository> [...]\n       lore-sdk-probe.ts (scratch-push <server> <repo-scratch> --allow-push <count> [branch] | freshness <server> <repo-scratch> --allow-push)");
  process.exit(2);
}
