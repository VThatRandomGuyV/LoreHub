// Read-only MCP fixtures (docs/mcp.md): a synthetic, linear Lore history whose reports are built by
// the registered handlers from committed, editor-saved Godot fixtures and stored with the report
// generator's own steps (storedCommitReport, attachRecords, publishReport). Used by mcp.test.ts and
// by scripts/mcp/demo-serve.ts. No Lore server and no private asset.
//
// Repository "game", branch main, revisions 1 (root) to 8, newest first in history:
//   1  root: adds scenes/main.tscn, scripts/player.gd, data/stats.tres, art/player.png (all skipped: added)
//   2  Score label renamed to ScoreLabel                                           (main-01 → main-02)
//   3  Sprite reparented; stats.tres edited                                       (main-02 → main-03)
//   4  Timer moved in the scene file; player.gd speed 80 → 120 (text, no handler) (main-03 → main-04)
//   5  the known answer: Player leaves group "savable", the collision shape grows
//      from (16, 24) to (20, 24), positions and a connection change; art/player.png (binary, no handler)
//   6  Boss instance and Hud added                       — NO REPORT is stored for this revision
//   7  Boss body colour overridden                                                (main-06 → main-07)
//   8  the collision shape grows again (20, 24) → (24, 24); scenes/dupes.tscn compared partly (duplicate ids)
// Git provenance (docs/git-import.md, "Merges"), as the importer records it in metadata:
//   4  a Git merge made by Sam Example of two commits by Bea Example: player.gd is Bea's version,
//      main.tscn was written in the merge
//   7  a Git merge from an import that did not record its merged commits
// Repository "secret": one revision whose report mentions "savable" too, in vault/TOPSECRET.tscn.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RepositorySummary, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { buildCommitReport, type FileChange } from "@lorehub/core";
import { BrowseError, gitOrigin, serverKey, type RepositoryGuard } from "@lorehub/lore-client";
import { PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, type StoredReport } from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { storedCommitReport } from "../../cli/src/report/sanitize.ts";
import { attachRecords } from "../../cli/src/report/records-section.ts";
import type { RepositoryBrowser } from "../src/server.ts";

export const MCP_SERVERS = [{ id: "local", label: "Local Lore", url: "lore://lore.example.test:41337" }];
export const GAME_ID = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
export const SECRET_ID = "f".repeat(32);
/** Revision n's hash: n as two hex digits, repeated. */
export const hashOf = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
export const SECRET_REV = "ee".repeat(32);
export const MISSING_REPORT = 6;

const fixture = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../packages/godot-diff/test/fixtures/${rel}`, import.meta.url)));
const scene = (name: string) => fixture(`godot-4.6.3/${name}.tscn`);
const text = (s: string) => new TextEncoder().encode(s);
const edit = (bytes: Uint8Array, from: string, to: string) => {
  const s = new TextDecoder().decode(bytes);
  if (!s.includes(from)) throw new Error(`fixture edit: ${from} not found`);
  return text(s.replace(from, to));
};

interface Change { path: string; kind: "added" | "modified"; before?: Uint8Array; after: Uint8Array }
interface Rev { n: number; message: string; changes: Change[] }

const PLAYER_80 = text("extends CharacterBody2D\nvar speed = 80\nvar jump = 300\n");
const PLAYER_120 = text("extends CharacterBody2D\nvar speed = 120\nvar jump = 300\n");
const PNG = (v: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, v]);
const MAIN_08 = edit(scene("main-07-boss-override"), "size = Vector2(20, 24)", "size = Vector2(24, 24)");

const GAME: Rev[] = [
  { n: 1, message: "Start the arena", changes: [
    { path: "scenes/main.tscn", kind: "added", after: scene("main-01") },
    { path: "scripts/player.gd", kind: "added", after: PLAYER_80 },
    { path: "data/stats.tres", kind: "added", after: fixture("godot-4.6.3/stats-01.tres") },
    { path: "art/player.png", kind: "added", after: PNG(1) },
  ] },
  { n: 2, message: "Rename the score label", changes: [{ path: "scenes/main.tscn", kind: "modified", before: scene("main-01"), after: scene("main-02-rename") }] },
  { n: 3, message: "Move the sprite out of the player\n\nAlso rebalance stats.", changes: [
    { path: "scenes/main.tscn", kind: "modified", before: scene("main-02-rename"), after: scene("main-03-reparent") },
    { path: "data/stats.tres", kind: "modified", before: fixture("godot-4.6.3/stats-01.tres"), after: fixture("godot-4.6.3/stats-02-edit.tres") },
  ] },
  { n: 4, message: "Faster player", changes: [
    { path: "scenes/main.tscn", kind: "modified", before: scene("main-03-reparent"), after: scene("main-04-reorder") },
    { path: "scripts/player.gd", kind: "modified", before: PLAYER_80, after: PLAYER_120 },
  ] },
  { n: 5, message: "Tune the player collision", changes: [
    { path: "scenes/main.tscn", kind: "modified", before: scene("main-04-reorder"), after: scene("main-05-props-signal") },
    { path: "art/player.png", kind: "modified", before: PNG(1), after: PNG(2) },
  ] },
  { n: 6, message: "Add the boss and the HUD", changes: [{ path: "scenes/main.tscn", kind: "modified", before: scene("main-05-props-signal"), after: scene("main-06-add-instance") }] },
  { n: 7, message: "Red boss", changes: [{ path: "scenes/main.tscn", kind: "modified", before: scene("main-06-add-instance"), after: scene("main-07-boss-override") }] },
  { n: 8, message: "Bigger player hitbox", changes: [
    { path: "scenes/main.tscn", kind: "modified", before: scene("main-07-boss-override"), after: MAIN_08 },
    { path: "scenes/dupes.tscn", kind: "modified", before: scene("main-01"), after: fixture("derived/main-duplicate-ids.tscn") },
  ] },
];
const SECRET: Rev = { n: 1, message: "Vault", changes: [{ path: "vault/TOPSECRET.tscn", kind: "modified", before: scene("main-04-reorder"), after: scene("main-05-props-signal") }] };

const side = (path: string, bytes: Uint8Array) => ({ path, read: async () => bytes, size: async () => bytes.length });
const fileChange = (c: Change): FileChange => c.kind === "added"
  ? { path: c.path, kind: "added", contentChanged: true, after: side(c.path, c.after) }
  : { path: c.path, kind: "modified", contentChanged: true, before: side(c.path, c.before!), after: side(c.path, c.after) };

/** Builds the report of one revision exactly as the generator stores it, and publishes it. */
async function publish(store: ReportStore, repositoryId: string, name: string, revision: string, number: number, base: string | null, changes: Change[], generation: string) {
  const worker = await buildCommitReport({
    source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
    repository: { id: repositoryId, name, defaultBranch: "main" },
    revision: { id: revision, number, parents: base === null ? [] : [base], base },
    warnings: [], changes: changes.map(fileChange),
  }, HANDLERS);
  const key = { server: serverKey(MCP_SERVERS[0]!.url), repositoryId, revision, processorVersion: PROCESSOR_VERSION };
  const e1 = {
    schema: STORED_REPORT_SCHEMA, key, generation,
    processor: { version: PROCESSOR_VERSION, handlers: HANDLERS.map(h => h.id), client: "@lore-vcs/sdk 0.15.0" },
    limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
    generatedAt: Date.UTC(2026, 11, 20), durationMs: 0, report: storedCommitReport(worker),
  } as StoredReport;
  const outcome = attachRecords(e1, worker, 16 * 1024 * 1024, []);
  if (outcome.kind !== "records" && outcome.reason !== "no_records") throw new Error(`fixture report without records: ${outcome.reason}`);
  // As the generator: a report with nothing to record (only added files here) is published without records.
  publishReport(store, key, generation, outcome.kind === "records" ? outcome.bytes : Buffer.from(JSON.stringify(e1), "utf8"), { replace: true });
}

const G = (n: number) => n.toString(16).repeat(40).slice(0, 40);
/** Bea's two commits on the merged branch, as the importer records them in `git.merged`. */
export const BEA_COMMITS = [G(0xb1), G(0xb2)];
const GIT_METADATA: Record<number, Record<string, string>> = {
  4: {
    "git.commit": G(4), "git.parents": `${G(3)} ${BEA_COMMITS[1]}`,
    "git.merged": JSON.stringify({
      v: 1, total: 2,
      commits: [[BEA_COMMITS[0], "Bea Example", 1765000000, "+0100", "Faster player", 1], [BEA_COMMITS[1], "Bea Example", 1765003600, "+0100", "Rebalance jump", 1]],
      pathsTotal: 2, paths: [["scenes/main.tscn", "m", [], -1], ["scripts/player.gd", "b", [0], 0]],
    }),
  },
  7: { "git.commit": G(7), "git.parents": `${G(6)} ${G(0xc7)}` },
};

export interface McpWorld {
  browser: RepositoryBrowser;
  reportsDir: string;
  /** Lore operations the fake served, as "op name". */
  reads: string[];
  /** Removes `name` from the server (a later listing no longer has it). */
  names: Map<string, string>;
}

/** Builds the store under `dir` and a fake Lore over the same history. */
export async function mcpWorld(dir: string): Promise<McpWorld> {
  const reportsDir = join(dir, "reports");
  mkdirSync(reportsDir, { recursive: true });
  const store = ReportStore.open(reportsDir, { create: true });
  for (const r of GAME) {
    if (r.n === MISSING_REPORT) continue;
    await publish(store, GAME_ID, "game", hashOf(r.n), r.n, r.n === 1 ? null : hashOf(r.n - 1), r.changes, r.n.toString(16).padStart(32, "0"));
  }
  await publish(store, SECRET_ID, "secret", SECRET_REV, 1, null, SECRET.changes, "e".repeat(32));

  const chains = new Map<string, Rev[]>([[GAME_ID, [...GAME].reverse()], [SECRET_ID, [SECRET]]]);
  const hashIn = (id: string, r: Rev) => (id === SECRET_ID ? SECRET_REV : hashOf(r.n));
  const names = new Map([["game", GAME_ID], ["secret", SECRET_ID]]);
  const reads: string[] = [];
  const open = (op: string, name: string, guard?: RepositoryGuard) => {
    const id = names.get(name);
    if (!id) throw new BrowseError("repository_not_found", "repository not found");
    guard?.(id);
    reads.push(`${op} ${name}`);
    return { id, chain: chains.get(id)! };
  };
  const summary = (id: string, chain: Rev[], i: number): RevisionSummary => {
    const r = chain[i]!;
    const parent = chain[i + 1];
    return {
      revision: hashIn(id, r), number: r.n, parents: parent ? [hashIn(id, parent)] : [], message: r.message,
      timestamp: Date.UTC(2026, 11, r.n, 12), author: "Sam Example",
      ...(id === GAME_ID && GIT_METADATA[r.n] && { git: gitOrigin(GIT_METADATA[r.n]!).origin }),
    };
  };
  const find = (id: string, chain: Rev[], revision: string) => {
    const i = chain.findIndex(r => hashIn(id, r) === revision);
    if (i < 0) throw new BrowseError("revision_not_found", "revision not found");
    return i;
  };

  const browser: RepositoryBrowser = {
    stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
    repositories: async server => [...names].map(([name, id]): RepositorySummary => ({ server, name, id })),
    repository: async (server, name, guard) => ({ server, name, id: open("repository", name, guard).id, description: "", defaultBranch: "main", createdAt: null }),
    branches: async (_s, name, guard) => ({ repositoryId: open("branches", name, guard).id, branches: [] }),
    resolveBranch: async (_s, name, branch, guard) => {
      const { id, chain } = open("resolve", name, guard);
      if (branch.toLowerCase() !== "main") throw new BrowseError("branch_not_found", "branch not found");
      return { repositoryId: id, branch: "main", revision: hashIn(id, chain[0]!) };
    },
    history: async (_s, name, anchor, page, guard) => {
      const { id, chain } = open("history", name, guard);
      const start = find(id, chain, page.cursor ?? anchor);
      const limit = page.limit ?? 30;
      const revisions = chain.slice(start, start + limit).map((_, k) => summary(id, chain, start + k));
      const next = chain[start + limit];
      return { repositoryId: id, anchor, revisions, nextCursor: next ? hashIn(id, next) : null };
    },
    merges: async () => { throw new Error("unused"); },
    resolveRevision: async () => { throw new Error("unused"); },
    fileHistory: async () => { throw new Error("unused"); },
    download: async () => { throw new Error("unused"); },
    revision: async (_s, name, revision, guard) => {
      const { id, chain } = open("revision", name, guard);
      const i = find(id, chain, revision);
      const s = summary(id, chain, i);
      const changes = chain[i]!.changes.map(c => ({ path: c.path, kind: c.kind, contentChanged: true })).sort((a, b) => (a.path < b.path ? -1 : 1));
      const mergeDetail = id === GAME_ID && GIT_METADATA[chain[i]!.n] ? gitOrigin(GIT_METADATA[chain[i]!.n]!).detail : null;
      return { ...s, repositoryId: id, base: s.parents[0] ?? null, changes, warnings: [], incomplete: false, mergeDetail } satisfies RevisionDetail;
    },
    tree: async (_s, name, revision, path, guard) => ({ repositoryId: open("tree", name, guard).id, revision, path, entries: [] }),
    blob: async (_s, name, revision, path, guard) => {
      const { id, chain } = open("blob", name, guard);
      // The file as of `revision`: its content in the newest revision at or before it that changed it.
      for (let i = find(id, chain, revision); i < chain.length; i++) {
        const c = chain[i]!.changes.find(x => x.path === path);
        if (c) return { repositoryId: id, size: c.after.length, bytes: c.after };
      }
      throw new BrowseError("path_not_found", "path not found in this revision");
    },
  };
  return { browser, reportsDir, reads, names };
}
