// Browsing operations without a server: parsers fed with event shapes recorded from
// Lore 0.14.0 (the seeded lorehub-test repository), and LoreBrowser with a fake session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import { LoreBrowser, toBrowseError, toHistoryPage, toTreeEntries, validatePath, type BrowseSession, type BrowserOptions } from "../src/browse.ts";
import { BrowseError } from "../src/errors.ts";
import { fileRevisions, LoreCallError, revisionsWithMetadata, type BranchData, type FileRevisionData, type RevisionWithMetadata, type TreeNode } from "../src/sdk.ts";
import type { Cloner } from "../src/mirrors.ts";
import { cleanupAll } from "./cleanup.ts";

const R2 = "cf5bbd163993712c456aad2a4f4f54298d07c06f45ddaf431c4e8c8ca25797d9";
const R1 = "b2c76027f0da8d24a344ef22ffceece07a59f33a38674c66a43aca0314d9ab05";
const ZERO = "0".repeat(64);
const ID_A = "01a22fa2fca773059f7dec58cbf7d177";
const ID_B = "01a2c0ffee0000000000000000000000";
const h = (n: number) => n.toString(16).padStart(64, "a");

// ---------------------------------------------------------------- parsers

const meta = (key: string, value: unknown) => ({ tag: LoreEventTag.METADATA, data: { key, value } }) as unknown as LoreEvent;
const recordedHistory = [
  { tag: LoreEventTag.REVISION_HISTORY, data: { repository: ID_A, branch: "e726318bbc3fd75ac8733a7e030cc35b" } },
  { tag: LoreEventTag.REVISION_HISTORY_ENTRY, data: { revision: R2, revisionNumber: 2, parent: [R1, ZERO] } },
  meta("branch", { tag: 3, tagName: "context", data: "e726318bbc3fd75ac8733a7e030cc35b" }),
  meta("timestamp", { tag: 5, tagName: "numeric", data: 1796095541151 }),
  meta("message", { tag: 6, tagName: "string", data: "LoreHub test: one change of every kind" }),
  { tag: LoreEventTag.REVISION_HISTORY_ENTRY, data: { revision: R1, revisionNumber: 1, parent: [ZERO, ZERO] } },
  meta("timestamp", { tag: 5, tagName: "numeric", data: 1796095540986n }),
  meta("message", { tag: 6, tagName: "string", data: "LoreHub test: initial files" }),
  { tag: LoreEventTag.COMPLETE, data: { status: 0, error: { errorCode: 0, message: "", traceLocations: [] } } },
] as unknown as LoreEvent[];

test("history entries carry the metadata events that follow each of them", () => {
  const entries = revisionsWithMetadata(recordedHistory, LoreEventTag.REVISION_HISTORY_ENTRY);
  assert.deepEqual(entries.map(e => [e.revisionNumber, e.metadata.message, e.metadata.timestamp]), [
    [2, "LoreHub test: one change of every kind", 1796095541151],
    [1, "LoreHub test: initial files", 1796095540986], // a bigint numeric becomes a number
  ]);
  assert.equal(entries[0].metadata.branch, undefined, "context-typed metadata is left out");
});

test("revision info metadata stops at the first event of another kind (delta entries)", () => {
  const events = [
    { tag: LoreEventTag.REVISION_INFO, data: { repository: ID_A, revision: R2, revisionNumber: 2, parent: [R1, ZERO] } },
    meta("message", { tag: 6, tagName: "string", data: "m" }),
    { tag: LoreEventTag.REVISION_INFO_DELTA, data: { path: "Docs", size: 49, action: 0 } },
    meta("message", { tag: 6, tagName: "string", data: "file metadata, not the revision's" }),
  ] as unknown as LoreEvent[];
  const [r] = revisionsWithMetadata(events, LoreEventTag.REVISION_INFO);
  assert.equal(r.metadata.message, "m");
});

test("a history page shows limit entries; the extra one's hash is the next cursor", () => {
  const entries = revisionsWithMetadata(recordedHistory, LoreEventTag.REVISION_HISTORY_ENTRY);
  const first = toHistoryPage(ID_A, R2, entries, 1);
  assert.deepEqual(first.revisions.map(r => [r.revision, r.number, r.parents, r.message, r.timestamp, r.author]),
    [[R2, 2, [R1], "LoreHub test: one change of every kind", 1796095541151, null]]);
  assert.equal(first.nextCursor, R1);
  assert.equal(first.anchor, R2);
  const last = toHistoryPage(ID_A, R2, entries.slice(1), 1);
  assert.deepEqual([last.revisions[0].parents, last.nextCursor], [[], null]);
});

test("tree entries: directories first, then by name; paths joined; content id as hash-context", () => {
  const node = (nodeId: number, name: string, kind: number): TreeNode => ({ nodeId, name, kind, size: 1, address: { hash: "ab", context: "cd" } });
  const entries = toTreeEntries("Content", [node(1, "b.uasset", 1), node(2, "Zeta", 0), node(3, "AI", 0), node(4, "a.txt", 1), node(5, "lnk", 2)]);
  assert.deepEqual(entries.map(e => [e.path, e.kind]), [
    ["Content/AI", "directory"], ["Content/Zeta", "directory"], ["Content/a.txt", "file"], ["Content/b.uasset", "file"], ["Content/lnk", "link"],
  ]);
  assert.equal(entries[0].contentId, "ab-cd");
  assert.equal(toTreeEntries("", [node(1, "Docs", 0)])[0].path, "Docs");
});

test("paths are relative, '/'-separated and free of '.', '..', empty segments, backslashes and NUL", () => {
  assert.equal(validatePath("", true), "");
  assert.equal(validatePath("Content/AI/BB_Exp.uasset", false), "Content/AI/BB_Exp.uasset");
  for (const bad of ["/abs", "a/../b", "./a", "a/.", "a//b", "a/", "a\\b", "a\0b", ".."]) {
    assert.throws(() => validatePath(bad, true), (e: unknown) => e instanceof BrowseError && e.code === "bad_request", bad);
  }
  assert.throws(() => validatePath("", false), /must name a file/);
});

test("Lore failures map to client-safe codes; Lore's message stays in detail", () => {
  const local = "C:\\Users\\someone\\.lorehub-data\\clones\\x";
  const cases: [LoreCallError, string][] = [
    [new LoreCallError("repository list", 28, `Disconnected from server ${local}`), "lore_unavailable"],
    [new LoreCallError("repository clone", 79, "Not found"), "repository_not_found"],
    [new LoreCallError("revision history", 79, "Not found"), "revision_not_found"],
    [new LoreCallError("revision tree load", 79, "Not found"), "revision_not_found"],
    [new LoreCallError("branch list", 89, "repository not found"), "repository_not_found"],
    [new LoreCallError("revision history", 87, "branch not found"), "branch_not_found"],
    [new LoreCallError("storage open", 12, `locked ${local}`), "lore_error"],
  ];
  for (const [error, code] of cases) {
    const b = toBrowseError(error);
    assert.equal(b.code, code, error.message);
    assert.equal(b.loreCode, error.code);
    assert.ok(!b.message.includes("Users"), b.message);
    assert.equal(b.detail, error.message);
  }
  assert.equal(toBrowseError(new Error(`odd ${local}`)).message, "unexpected error while reading from Lore");
});

// ---------------------------------------------------------------- LoreBrowser with a fake session

interface FakeRepo {
  id: string;
  name: string;
  /** What the (possibly stale) branch list answers. */
  branches?: BranchData[];
  /** The server's branches now, as a single-branch lookup sees them; defaults to the list's location-1 entries. */
  remote?: BranchData[];
  history?: RevisionWithMetadata[];
  /** Lore's own `fileHistory` answers, by `<path>@<revision number>`; none: file not found. */
  files?: Record<string, FileRevisionData[]>;
  /** path → node; "" is the root (a directory). */
  nodes?: Record<string, { kind: number; size: number; children?: string[] }>;
  content?: Record<string, string>;
}

interface Fake {
  calls: string[];
  failClose?: boolean;
  /** Makes the single-branch lookup fail with this Lore code. */
  failResolve?: number;
  /** Makes the named call wait until released. */
  hold?: { call: string; until: Promise<void> };
}

function fakeSession(repo: () => FakeRepo, fake: Fake): (path: string, guard: () => void) => BrowseSession {
  return (_path, guard) => {
    const step = async (name: string) => {
      guard();
      fake.calls.push(name);
      if (fake.hold?.call === name) await fake.hold.until;
    };
    const ids = new Map<number, string>();
    let next = 1;
    const nodeOf = (path: string) => repo().nodes?.[path];
    const s: BrowseSession = {
      async repository() {
        await step("repository");
        const r = repo();
        return { id: r.id, name: r.name, remoteUrl: "lore://h:1", defaultBranchName: "main", description: "", created: 1796095539958 };
      },
      async branches() { await step("branches"); return repo().branches ?? []; },
      async resolveRemoteBranch(store, repositoryId, name) {
        await step(`branch resolve ${name}`);
        assert.equal(store, 1, "through the open storage handle");
        if (fake.failResolve) throw new LoreCallError("branch resolve", fake.failResolve, "failed");
        const r = repo();
        // As Lore: an unknown repository id and a missing or archived branch are both 87.
        if (repositoryId !== r.id) throw new LoreCallError("branch resolve", 87, `branch not found: ${name}`);
        const all = r.remote ?? (r.branches ?? []).filter(b => b.location === 1);
        const found = all.find(b => !b.archived && b.name.toLowerCase() === name.toLowerCase());
        if (!found) throw new LoreCallError("branch resolve", 87, `branch not found: ${name}`);
        return found;
      },
      async history(revision, length) {
        await step(`history ${revision.slice(0, 4)} ${length}`);
        const all = repo().history ?? [];
        const i = all.findIndex(e => e.revision === revision);
        if (i < 0) throw new LoreCallError("revision history", 79, "Not found");
        return all.slice(i, i + length);
      },
      async fileHistory(path, revision, length, depth) {
        assert.equal(depth, 500, "looks further back than Lore's own 10 revisions");
        const n = parseInt(revision.replace(/^a+/, ""), 16);
        await step(`file history ${path}@${n} ${length}`);
        const all = repo().files?.[`${path}@${n}`];
        if (!all) throw new LoreCallError("file history", 82, `file not found: ${path}`);
        return all.slice(0, length + 1); // Lore returns one more than asked
      },
      async revisionWithMetadata(revision) {
        await step("revision info");
        const r = (repo().history ?? []).find(e => e.revision === revision);
        if (!r) throw new LoreCallError("revision info", 79, "Not found");
        return r;
      },
      async delta() { await step("delta"); return [{ path: "a.txt", action: 1, isFile: true, modified: false, size: 1, fromPath: "" }]; },
      async diff() {
        await step("diff");
        const a = { hash: "1".repeat(64), context: "c" };
        const b = { hash: "2".repeat(64), context: "c" };
        return [
          { path: "z.txt", action: 0, oldIsFile: true, newIsFile: true, oldAddress: a, newAddress: b, fromPath: "" },
          { path: "b/new.txt", action: 3, oldIsFile: true, newIsFile: true, oldAddress: a, newAddress: a, fromPath: "a/old.txt" },
          { path: "dir", action: 1, oldIsFile: false, newIsFile: false, oldAddress: a, newAddress: a, fromPath: "" },
        ];
      },
      async writeContent(address, output) {
        await step("file write");
        writeFileSync(output, repo().content?.[address] ?? "");
      },
      async storageOpen() { await step("storage open"); return 1; },
      async treeLoad(_store, _repo, revision) {
        await step("tree load");
        if (!(repo().history ?? []).some(e => e.revision === revision)) throw new LoreCallError("revision tree load", 79, "Not found");
        return 2;
      },
      async treeResolve(_tree, path) {
        await step(`resolve ${path}`);
        if (!nodeOf(path)) return null;
        const id = next++;
        ids.set(id, path);
        return id;
      },
      async treeNodeInfo(_tree, nodeId) {
        await step("node info");
        const path = ids.get(nodeId)!;
        const n = nodeOf(path)!;
        return { nodeId, name: path.split("/").pop()!, kind: n.kind, size: n.size, address: { hash: path, context: "ctx" } };
      },
      async treeChildren(_tree, nodeId) {
        await step("children");
        const path = ids.get(nodeId)!;
        return (nodeOf(path)!.children ?? []).map((name, i) => {
          const child = path ? `${path}/${name}` : name;
          const n = nodeOf(child)!;
          return { nodeId: 100 + i, name, kind: n.kind, size: n.size, address: { hash: child, context: "ctx" } };
        });
      },
      async treeEntries() { assert.fail("only a merge without listed changes is compared folder by folder"); },
      async treeClose() { fake.calls.push("tree close"); if (fake.failClose) throw new LoreCallError("revision tree close", 3, ""); },
      async storageClose() { fake.calls.push("storage close"); },
    };
    return s;
  };
}

const okCloner = (ids: () => Record<string, string>): Cloner => async (url, path) => {
  mkdirSync(path, { recursive: true });
  return { repositoryId: ids()[url.split("/").pop()!] };
};

function setup(t: { after(fn: () => void): void }, over: Partial<BrowserOptions> & { repo?: () => FakeRepo; fake?: Fake } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "lorehub-browse-test-"));
  const fake: Fake = over.fake ?? { calls: [] };
  const sample: FakeRepo = {
    id: ID_A, name: "game",
    branches: [
      { location: 0, id: "b1", name: "main", latest: h(1), created: 5, archived: false }, // the clone's stale pointer
      { location: 1, id: "b2", name: "feature", latest: h(9), created: 7, archived: false },
      { location: 1, id: "b1", name: "main", latest: h(3), created: 5, archived: false },
      { location: 1, id: "b3", name: "old", latest: h(4), created: 6, archived: true },
    ],
    history: [3, 2, 1].map(n => ({ revision: h(n), revisionNumber: n, parents: [n > 1 ? h(n - 1) : ZERO, ZERO] as [string, string], metadata: { message: `r${n}`, timestamp: n } })),
    nodes: {
      "": { kind: 0, size: 0, children: ["README.md", "Content"] },
      "Content": { kind: 0, size: 10, children: ["big.bin"] },
      "README.md": { kind: 1, size: 5 },
      "Content/big.bin": { kind: 1, size: 10_000 },
    },
    content: { "README.md-ctx": "hello" },
  };
  const repo = over.repo ?? (() => sample);
  const logs: string[] = [];
  const browser = LoreBrowser.open({
    dataDir,
    servers: [{ id: "local", url: "lore://h:1" }],
    lockEnvironment: { pid: 1, hostname: "test", isAlive: () => true },
    cloner: okCloner(() => ({ [repo().name]: repo().id })),
    lister: async () => [{ id: repo().id, name: repo().name }],
    session: fakeSession(repo, fake),
    log: m => logs.push(m),
    ...over,
  });
  t.after(() => cleanupAll(() => browser.close(), () => rmSync(dataDir, { recursive: true, force: true })));
  return { browser, fake, logs, dataDir };
}

const rejectsWith = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof BrowseError && e.code === code);

test("branches come from the server's entries only, archived excluded, default first", async t => {
  const { browser } = setup(t);
  const { repositoryId, branches } = await browser.branches("local", "game");
  assert.equal(repositoryId, ID_A);
  assert.deepEqual(branches.map(b => [b.name, b.latestRevision, b.isDefault]), [["main", h(3), true], ["feature", h(9), false]]);
});

// ---------------------------------------------------------------- branch resolution (F051)

const branch = (name: string, latest: string, over: Partial<BranchData> = {}): BranchData =>
  ({ location: 1, id: `id-${name}`, name, latest, created: 5, archived: false, ...over });

/** A server whose branch list is behind: main moved to h(5) and `late` was created since the shared read. */
const staleListRepo = (): FakeRepo => ({
  id: ID_A, name: "game",
  branches: [branch("main", h(3)), branch("feature", h(9))],
  remote: [branch("main", h(5)), branch("feature", h(9)), branch("late", h(6)), branch("old", h(4), { archived: true }), branch("fresh", ZERO)],
});

test("resolution is a single-branch lookup, independent of a stale branch list", async t => {
  const { browser, fake } = setup(t, { repo: staleListRepo });
  assert.equal((await browser.branches("local", "game")).branches.find(b => b.name === "main")!.latestRevision, h(3), "the list is behind");
  fake.calls.length = 0;
  assert.deepEqual(await browser.resolveBranch("local", "game", "main"), { repositoryId: ID_A, branch: "main", revision: h(5) });
  assert.deepEqual(fake.calls, ["storage open", "branch resolve main", "storage close"], "no branch list, the handle released");
});

test("a branch absent from a stale branch list still resolves", async t => {
  const { browser } = setup(t, { repo: staleListRepo });
  assert.ok(!(await browser.branches("local", "game")).branches.some(b => b.name === "late"));
  assert.deepEqual(await browser.resolveBranch("local", "game", "late"), { repositoryId: ID_A, branch: "late", revision: h(6) });
});

test("the name compares regardless of case; the answer carries the branch's own spelling", async t => {
  const { browser } = setup(t, { repo: staleListRepo });
  assert.deepEqual(await browser.resolveBranch("local", "game", "MAIN"), { repositoryId: ID_A, branch: "main", revision: h(5) });
});

test("a missing or archived branch is branch_not_found after one name check, with no retry; the handle is released", async t => {
  let lists = 0;
  const { browser, fake } = setup(t, { repo: staleListRepo, lister: async () => { lists++; return [{ id: ID_A, name: "game" }]; }, limits: { repositoryMapTtlMs: 60_000 } });
  await browser.repositories("local");
  for (const name of ["nope", "old"]) {
    lists = 0;
    fake.calls.length = 0;
    await rejectsWith(browser.resolveBranch("local", "game", name), "branch_not_found");
    assert.equal(lists, 1, "the repository name is looked up again once");
    assert.deepEqual(fake.calls, ["storage open", `branch resolve ${name}`, "storage close"], "the lookup ran once");
  }
});

test("a branch without revisions is branch_empty", async t => {
  const { browser } = setup(t, { repo: staleListRepo });
  await rejectsWith(browser.resolveBranch("local", "game", "fresh"), "branch_empty");
});

test("other lookup failures keep their code and still release the handle", async t => {
  const fake: Fake = { calls: [], failResolve: 28 };
  const { browser } = setup(t, { repo: staleListRepo, fake });
  await rejectsWith(browser.resolveBranch("local", "game", "main"), "lore_unavailable");
  assert.deepEqual(fake.calls.slice(-2), ["branch resolve main", "storage close"]);
});

test("a name recreated as another repository: the lookup's not-found re-checks the name and resolves in the new repository", async t => {
  let current: FakeRepo = { ...staleListRepo(), id: ID_A };
  let listedId = ID_A;
  const listed: string[] = [];
  const { browser, fake } = setup(t, {
    repo: () => current,
    lister: async () => { listed.push(listedId); return [{ id: listedId, name: "game" }]; },
    cloner: async (_url, path) => { mkdirSync(path, { recursive: true }); return { repositoryId: current.id }; },
    limits: { repositoryMapTtlMs: 60_000 },
  });
  assert.equal((await browser.resolveBranch("local", "game", "main")).revision, h(5)); // clone of ID_A, map game → ID_A
  // The server now has another repository under the name; the existing clone is still ID_A's.
  current = { id: ID_B, name: "game", remote: [branch("main", h(7))] };
  listedId = ID_B;
  fake.calls.length = 0;
  assert.deepEqual(await browser.resolveBranch("local", "game", "main"), { repositoryId: ID_B, branch: "main", revision: h(7) });
  assert.deepEqual(listed, [ID_A, ID_B]);
  assert.deepEqual(fake.calls.filter(c => c.startsWith("storage")), ["storage open", "storage close", "storage open", "storage close"]);
});

const KEEP = 0, ADD = 1, DELETE = 2, MOVE = 3;
/** Revision `n` changing `path`; its first parent is `n - 1`, none for 1. */
const change = (n: number, action: number, path: string, fromPath = "", parents: [string, string] = [n > 1 ? h(n - 1) : ZERO, ZERO]): FileRevisionData =>
  ({ revision: h(n), revisionNumber: n, parents, metadata: { message: `r${n}` }, path, fromPath, action });
const withFiles = (files: Record<string, FileRevisionData[]>) => (): FakeRepo => ({ id: ID_A, name: "game", files });

test("file history events: path, action and origin, each with its own revision's metadata", () => {
  const events = [
    { tag: LoreEventTag.FILE_HISTORY, data: { path: "b.txt", fromPath: "a.txt", action: 3, repository: ID_A, revision: R2, revisionNumber: 2, parent: [R1, ZERO], size: 3, address: {} } },
    meta("message", { tag: 6, tagName: "string", data: "move" }),
    { tag: LoreEventTag.FILE_HISTORY, data: { path: "a.txt", fromPath: "", action: 1, repository: ID_A, revision: R1, revisionNumber: 1, parent: [ZERO, ZERO], size: 3, address: {} } },
    meta("message", { tag: 6, tagName: "string", data: "first" }),
  ] as unknown as LoreEvent[];
  assert.deepEqual(fileRevisions(events).map(e => [e.path, e.fromPath, e.action, e.revision, e.metadata.message]), [["b.txt", "a.txt", 3, R2, "move"], ["a.txt", "", 1, R1, "first"]]);
});

test("a file's history follows moves and says it starts where the file was added", async t => {
  const { browser, fake } = setup(t, { repo: withFiles({ "new/a.txt@9": [change(8, KEEP, "new/a.txt"), change(6, MOVE, "new/a.txt", "a.txt"), change(2, KEEP, "a.txt"), change(1, ADD, "a.txt")] }) });
  const page = await browser.fileHistory("local", "game", h(9), "new/a.txt");
  assert.deepEqual(page.entries.map(e => [e.revision.number, e.kind, e.path, e.previousPath]),
    [[8, "modified", "new/a.txt", undefined], [6, "moved", "new/a.txt", "a.txt"], [2, "modified", "a.txt", undefined], [1, "added", "a.txt", undefined]]);
  assert.deepEqual([page.revision, page.path, page.next, page.end, page.repositoryId], [h(9), "new/a.txt", null, "added", ID_A]);
  assert.deepEqual(fake.calls, ["file history new/a.txt@9 31"], "the first revision has no parent to look before");
});

test("a file added again goes on with the earlier file at that path, across pages", async t => {
  // Added in 1, changed in 2, removed in 4, added again in 6, changed in 7. Lore's answer at 9 stops at 6.
  const files = {
    "a.txt@9": [change(7, KEEP, "a.txt"), change(6, ADD, "a.txt")],
    "a.txt@7": [change(7, KEEP, "a.txt"), change(6, ADD, "a.txt")],
    "a.txt@6": [change(6, ADD, "a.txt")],
    "a.txt@5": [change(4, DELETE, "a.txt"), change(2, KEEP, "a.txt"), change(1, ADD, "a.txt")],
    "a.txt@4": [change(4, DELETE, "a.txt"), change(2, KEEP, "a.txt"), change(1, ADD, "a.txt")],
    "a.txt@2": [change(2, KEEP, "a.txt"), change(1, ADD, "a.txt")],
    "a.txt@1": [change(1, ADD, "a.txt")],
  };
  const { browser } = setup(t, { repo: withFiles(files) });
  const whole = await browser.fileHistory("local", "game", h(9), "a.txt");
  assert.deepEqual([whole.entries.map(e => [e.revision.number, e.kind]), whole.next, whole.end], [[[7, "modified"], [6, "added"], [4, "removed"], [2, "modified"], [1, "added"]], null, "added"]);
  for (const limit of [1, 2, 3, 5]) {
    const seen: number[] = [];
    let at: { revision: string; path: string } | null = { revision: h(9), path: "a.txt" };
    let end = null;
    while (at) {
      const p: Awaited<ReturnType<typeof browser.fileHistory>> = await browser.fileHistory("local", "game", at.revision, at.path, { limit });
      assert.ok(p.entries.length <= limit && (p.next === null) !== (p.end === null), "a page either continues or says why it ends");
      seen.push(...p.entries.map(e => e.revision.number));
      at = p.next; end = p.end;
    }
    assert.deepEqual([seen, end], [[7, 6, 4, 2, 1], "added"], `limit ${limit}`);
  }
});

test("a file history that stops without the file's addition is not called complete; unknown paths and bad input are refused", async t => {
  const { browser, fake } = setup(t, { repo: withFiles({
    "cut.txt@9": [change(8, KEEP, "cut.txt")],
    "late.txt@601": [change(601, ADD, "late.txt")],
    "copy.txt@9": [change(8, KEEP, "copy.txt"), change(5, 4, "copy.txt", "source.txt")],
  }) });
  assert.equal((await browser.fileHistory("local", "game", h(9), "cut.txt")).end, "unknown");
  assert.equal((await browser.fileHistory("local", "game", h(601), "late.txt")).end, "search_limit", "the search before it can't reach revision 1");
  const copied = await browser.fileHistory("local", "game", h(9), "copy.txt");
  assert.deepEqual([copied.end, copied.entries.at(-1)!.previousPath], ["copied", "source.txt"]);
  await rejectsWith(browser.fileHistory("local", "game", h(9), "never.txt"), "path_not_found");
  fake.calls.length = 0;
  await rejectsWith(browser.fileHistory("local", "game", h(9), "../x"), "bad_request");
  await rejectsWith(browser.fileHistory("local", "game", h(9), ""), "bad_request");
  await rejectsWith(browser.fileHistory("local", "game", "main", "a.txt"), "bad_request");
  await rejectsWith(browser.fileHistory("local", "game", h(9), "a.txt", { limit: 101 }), "bad_request");
  assert.deepEqual(fake.calls, []);
});

test("history is read by hash with limit + 1 entries and pages by cursor", async t => {
  const { browser, fake } = setup(t);
  const p1 = await browser.history("local", "game", h(3), { limit: 2 });
  assert.deepEqual([p1.revisions.map(r => r.number), p1.nextCursor, p1.anchor, p1.repositoryId], [[3, 2], h(1), h(3), ID_A]);
  const p2 = await browser.history("local", "game", h(3), { cursor: p1.nextCursor, limit: 2 });
  assert.deepEqual([p2.revisions.map(r => r.number), p2.nextCursor, p2.anchor], [[1], null, h(3)]);
  assert.deepEqual(fake.calls.filter(c => c.startsWith("history")), ["history aaaa 3", "history aaaa 3"]);
  await rejectsWith(browser.history("local", "game", h(7)), "revision_not_found");
});

test("invalid input is refused before any Lore call", async t => {
  const { browser, fake } = setup(t);
  await rejectsWith(browser.history("local", "game", "main@2"), "bad_request");
  await rejectsWith(browser.history("local", "game", ZERO), "bad_request");
  await rejectsWith(browser.history("local", "game", h(3), { cursor: "abc" }), "bad_request");
  await rejectsWith(browser.history("local", "game", h(3), { limit: 101 }), "bad_request");
  await rejectsWith(browser.history("local", "game", h(3), { limit: 0 }), "bad_request");
  await rejectsWith(browser.tree("local", "game", h(3), "../x"), "bad_request");
  await rejectsWith(browser.blob("local", "game", h(3), ""), "bad_request");
  await rejectsWith(browser.resolveBranch("local", "game", ""), "bad_request");
  await rejectsWith(browser.repositories("elsewhere"), "unknown_server");
  await rejectsWith(browser.branches("local", ""), "bad_request");
  assert.deepEqual(fake.calls, []);
});

test("revision details list changed paths sorted, with moves, against the first parent", async t => {
  const { browser } = setup(t);
  const d = await browser.revision("local", "game", h(3));
  assert.deepEqual([d.number, d.message, d.base, d.author], [3, "r3", h(2), null]);
  assert.deepEqual(d.changes, [
    { path: "b/new.txt", previousPath: "a/old.txt", kind: "moved", contentChanged: false },
    { path: "z.txt", kind: "modified", contentChanged: true },
  ]);
  assert.deepEqual(d.warnings, ["dir: directory added"]);
  const first = await browser.revision("local", "game", h(1));
  assert.deepEqual([first.base, first.changes], [null, [{ path: "a.txt", kind: "added", contentChanged: true }]]);
});

// ---------------------------------------------------------------- merges (issue #79)

const revisionOf = (n: number, number: number, parents: number[], by: string, message: string): RevisionWithMetadata =>
  ({ revision: h(n), revisionNumber: number, parents: [parents[0] ? h(parents[0]) : ZERO, parents[1] ? h(parents[1]) : ZERO], metadata: { "created-by": by, message, timestamp: n } });

test("the merges of a page: what each brought in, counted by recorded name, with the newest commits listed", async t => {
  // 1 ← 2 ← 7 (merges 5) ← 8: Ben's 3 and 4 and Cy's 5 reach main only through Ann's merge.
  const all = new Map([
    revisionOf(1, 1, [], "Ann", "base"), revisionOf(2, 2, [1], "Ann", "door"), revisionOf(3, 2, [1], "Ben", "lamp"), revisionOf(4, 3, [3], "Ben", "brighter lamp"),
    revisionOf(5, 4, [4], "cy@example.com", "moth"), revisionOf(7, 5, [2, 5], "Ann", ""), revisionOf(8, 6, [7], "Ann", "after"),
  ].map(r => [r.revision, r]));
  const fake: Fake = { calls: [] };
  const base = fakeSession(() => assert.fail("only the history is read"), fake);
  const { browser } = setup(t, {
    session: (path, guard) => ({
      ...base(path, guard),
      async history(from, length) {
        fake.calls.push(`history ${parseInt(from.replace(/^a+/, ""), 16)} ${length}`);
        const line: RevisionWithMetadata[] = [];
        for (let r = all.get(from); r && line.length < length; r = all.get(r.parents[0])) line.push(r);
        return line;
      },
    }),
  });
  const page = await browser.merges("local", "game", h(8), { limit: 5, commits: 2 });
  assert.deepEqual([page.repositoryId, page.revision, page.merges.length], [ID_A, h(8), 1]);
  const [merge] = page.merges;
  assert.deepEqual([merge!.revision, merge!.commits, merge!.complete, merge!.authors], [h(7), 3, true, [{ name: "Ben", commits: 2 }, { name: null, commits: 1 }]], "an email address is never shown as a name");
  assert.deepEqual(merge!.listed.map(r => [r.revision, r.message, r.author]), [[h(5), "moth", null], [h(4), "brighter lamp", "Ben"]]);
  assert.deepEqual(fake.calls, ["history 8 6", "history 5 4"], "the page's line, then the merged side");
  assert.deepEqual((await browser.merges("local", "game", h(2), {})).merges, [], "no merge on this line");
  assert.deepEqual((await browser.merges("local", "game", h(7), { limit: 1, commits: 0 })).merges.map(m => [m.commits, m.listed]), [[3, []]], "counted without a list");
  fake.calls.length = 0;
  for (const bad of [{ limit: 0 }, { limit: 101 }, { commits: -1 }, { commits: 1.5 }, { limit: 100, commits: 4 }]) await rejectsWith(browser.merges("local", "game", h(8), bad), "bad_request");
  await rejectsWith(browser.merges("local", "game", "main", {}), "bad_request");
  assert.deepEqual(fake.calls, []);
});

test("two merge lookups run at once: the others wait without taking a place from anyone else", async t => {
  let release!: () => void;
  const fake: Fake = { calls: [], hold: { call: "history aaaa 2", until: new Promise<void>(r => { release = r; }) } };
  const { browser } = setup(t, { fake, limits: { maxConcurrentLoreCalls: 3, maxQueuedLoreCalls: 3 } });
  await browser.repositories("local");
  const lookups = Array.from({ length: 5 }, () => browser.merges("local", "game", h(3), { limit: 1 }));
  await rejectsWith(browser.merges("local", "game", h(3), { limit: 1 }), "busy");
  assert.deepEqual([browser.stats().running, browser.stats().queued], [2, 3]);
  assert.equal((await browser.history("local", "game", h(3), { limit: 5 })).revisions.length, 3, "a page of history doesn't wait for them");
  assert.equal(fake.calls.filter(c => c === "history aaaa 2").length, 2);
  release();
  assert.equal((await Promise.all(lookups)).length, 5);
  assert.deepEqual([browser.stats().running, browser.stats().queued], [0, 0]);
});

test("a merge lookup's time limit counts its wait, and shutdown refuses the ones that wait", async t => {
  let release!: () => void;
  const hold = () => ({ call: "history aaaa 2", until: new Promise<void>(r => { release = r; }) });
  const fake: Fake = { calls: [], hold: hold() };
  const { browser } = setup(t, { fake, limits: { requestTimeoutMs: 60 } });
  const look = () => browser.merges("local", "game", h(3), { limit: 1 });
  const started = performance.now();
  await Promise.all([look(), look(), look()].map(p => rejectsWith(p, "timeout")));
  assert.ok(performance.now() - started < 1000);
  release();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual([browser.stats().running, browser.stats().queued], [0, 0]);
  fake.hold = hold();
  const waiting = [look(), look(), look()].map(p => p.then(() => "answered", (e: BrowseError) => e.code));
  const closing = browser.close();
  release();
  await closing;
  assert.equal((await Promise.all(waiting))[2], "busy");
});

test("a merge without listed changes is said to have left the files as they were only when both trees prove it", async t => {
  const line = [revisionOf(3, 3, [2, 9], "Ann", ""), revisionOf(2, 2, [1], "Ann", "nothing either"), revisionOf(1, 1, [], "Ann", "base")];
  const file = (hash: string) => [{ nodeId: 5, name: "a.gd", kind: 1, size: 1, mode: 0, address: { hash, context: "id" } }];
  let now = file("h1"), failing = false, listed: unknown[] = [];
  const repo = (): FakeRepo => ({ id: ID_A, name: "game", history: line });
  const fake: Fake = { calls: [] };
  const { browser, logs } = setup(t, {
    repo,
    session: (path, guard) => ({
      ...fakeSession(repo, fake)(path, guard),
      async diff() { return listed as Awaited<ReturnType<BrowseSession["diff"]>>; },
      async treeLoad(_store, _repository, revision) { fake.calls.push("tree load"); if (failing) throw new LoreCallError("revision tree load", 12, "broken"); return revision === h(3) ? 3 : 2; },
      async treeResolve() { return 1; },
      async treeEntries(tree) { return tree === 3 ? now : file("h1"); },
    }),
  });
  const merge = async () => { const d = await browser.revision("local", "game", h(3)); return [d.changes.length, d.sameAsBase]; };
  assert.deepEqual(await merge(), [0, true]);
  assert.equal(fake.calls.filter(c => c === "tree close").length, 2, "both trees are released");
  now = file("h2");
  assert.deepEqual(await merge(), [0, undefined], "Lore's empty list alone is not enough");
  now = file("h1"); failing = true;
  assert.deepEqual(await merge(), [0, undefined], "the page doesn't fail with the comparison");
  assert.match(logs.at(-1)!, /could not be compared/);
  failing = false; fake.calls.length = 0;
  assert.equal((await browser.revision("local", "game", h(2))).sameAsBase, undefined, "not a merge");
  listed = [{ path: "empty", action: 1, oldIsFile: false, newIsFile: false, oldAddress: { hash: ZERO, context: "" }, newAddress: { hash: "f1", context: "" }, fromPath: "" }];
  assert.deepEqual(await merge(), [0, undefined], "a folder was added");
  assert.ok(!fake.calls.includes("tree load"), "nothing is compared when it can't be the same");
});

test("folder listings resolve the path, check it is a directory, and always release the tree and storage", async t => {
  const { browser, fake } = setup(t);
  const root = await browser.tree("local", "game", h(3));
  assert.deepEqual(root.entries.map(e => [e.path, e.kind]), [["Content", "directory"], ["README.md", "file"]]);
  assert.deepEqual(fake.calls.slice(-5), ["tree load", "resolve ", "children", "tree close", "storage close"]);
  await rejectsWith(browser.tree("local", "game", h(3), "Missing"), "path_not_found");
  await rejectsWith(browser.tree("local", "game", h(3), "README.md"), "not_a_directory");
  await rejectsWith(browser.tree("local", "game", h(8)), "revision_not_found");
  assert.equal(fake.calls.filter(c => c === "storage open").length, fake.calls.filter(c => c === "storage close").length);
});

test("a folder over the entry limit is too_large", async t => {
  const { browser } = setup(t, { limits: { maxTreeEntries: 1 } });
  await rejectsWith(browser.tree("local", "game", h(3)), "too_large");
});

test("file content: checked to be a file within the size limit before any read", async t => {
  const { browser, fake } = setup(t, { limits: { maxBlobBytes: 100 } });
  const blob = await browser.blob("local", "game", h(3), "README.md");
  assert.deepEqual([new TextDecoder().decode(blob.bytes), blob.size, blob.repositoryId], ["hello", 5, ID_A]);
  fake.calls.length = 0;
  await rejectsWith(browser.blob("local", "game", h(3), "Content/big.bin"), "too_large");
  await rejectsWith(browser.blob("local", "game", h(3), "Content"), "not_a_file");
  await rejectsWith(browser.blob("local", "game", h(3), "Nope.txt"), "path_not_found");
  assert.ok(!fake.calls.includes("file write"));
});

test("a failed close marks the clone suspect: it is recreated before the next operation", async t => {
  const fake: Fake = { calls: [], failClose: true };
  const { browser, logs } = setup(t, { fake });
  const listing = await browser.tree("local", "game", h(3));
  assert.equal(listing.entries.length, 2, "the operation's result stands");
  assert.ok(logs.some(l => l.includes("is suspect")));
  assert.ok(logs.some(l => l.includes("removed suspect clone")));
  fake.failClose = false;
  await browser.tree("local", "game", h(3));
});

test("a name recreated as another repository: the clone's id is checked, the name looked up again, and the new repository used", async t => {
  let current: FakeRepo = { id: ID_A, name: "game", history: [{ revision: h(3), revisionNumber: 1, parents: [ZERO, ZERO], metadata: {} }] };
  const listed: string[] = [];
  let listedId = ID_A;
  const { browser } = setup(t, {
    repo: () => current,
    lister: async () => { listed.push(listedId); return [{ id: listedId, name: "game" }]; },
    // The server already has the new repository under the old name; the map still says ID_A.
    cloner: async (_url, path) => { mkdirSync(path, { recursive: true }); return { repositoryId: ID_B }; },
    limits: { repositoryMapTtlMs: 60_000 },
  });
  await browser.repositories("local"); // map: game → ID_A
  current = { ...current, id: ID_B };
  listedId = ID_B;
  const page = await browser.history("local", "game", h(3));
  assert.equal(page.repositoryId, ID_B);
  assert.deepEqual(listed, [ID_A, ID_B]);
});

test("a repository that disappears from the server is repository_not_found", async t => {
  let present = true;
  const { browser } = setup(t, {
    lister: async () => (present ? [{ id: ID_A, name: "game" }] : []),
    cloner: async () => { throw new LoreCallError("repository clone", 79, "Not found"); },
  });
  await browser.repositories("local");
  present = false;
  await rejectsWith(browser.branches("local", "game"), "repository_not_found");
});

test("the name map is reused while fresh and refreshed after its TTL", async t => {
  let lists = 0;
  const { browser } = setup(t, { lister: async () => { lists++; return [{ id: ID_A, name: "game" }]; }, limits: { repositoryMapTtlMs: 40 } });
  await browser.branches("local", "game");
  await browser.branches("local", "game");
  assert.equal(lists, 1);
  await new Promise(r => setTimeout(r, 60));
  await browser.branches("local", "game");
  assert.equal(lists, 2);
});

test("a timed-out operation answers timeout at once, starts no further Lore call, and releases its handles when its call completes", async t => {
  let release!: () => void;
  const fake: Fake = { calls: [], hold: { call: "resolve ", until: new Promise<void>(r => { release = r; }) } };
  const { browser } = setup(t, { fake, limits: { requestTimeoutMs: 50, maxConcurrentLoreCalls: 1 } });
  await browser.repositories("local");
  const t0 = performance.now();
  await rejectsWith(browser.tree("local", "game", h(3)), "timeout");
  assert.ok(performance.now() - t0 < 1000);
  assert.deepEqual(browser.stats().timedOutStillRunning, 1);
  assert.deepEqual(browser.stats().clones[Object.keys(browser.stats().clones)[0]].inFlight, 1, "the clone stays in use");

  release();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(fake.calls.slice(-3), ["resolve ", "tree close", "storage close"], "no listing after the timeout; cleanup ran");
  assert.equal(browser.stats().timedOutStillRunning, 0);
  assert.equal(browser.stats().running, 0);
  fake.hold = undefined;
  assert.equal((await browser.tree("local", "game", h(3))).entries.length, 2);
});

test("error messages never contain the data directory path", async t => {
  const { browser, dataDir } = setup(t, {
    lister: async () => { throw new LoreCallError("repository list", 28, `Disconnected; working directory ${dataDir}`); },
  });
  await assert.rejects(browser.repositories("local"), (e: unknown) =>
    e instanceof BrowseError && e.code === "lore_unavailable" && !e.message.includes(dataDir) && e.detail!.includes(dataDir));
});

// ---------------------------------------------------------------- shutdown, configuration, clone creation under timeouts

test("shutdown keeps the data directory locked until a timed-out operation's Lore call settles", async t => {
  let release!: () => void;
  const fake: Fake = { calls: [], hold: { call: "resolve ", until: new Promise<void>(r => { release = r; }) } };
  const { browser, dataDir } = setup(t, { fake, limits: { requestTimeoutMs: 50 } });
  await rejectsWith(browser.tree("local", "game", h(3)), "timeout");
  assert.equal(browser.stats().timedOutStillRunning, 1);

  const closing = browser.close();
  assert.equal(browser.close(), closing, "repeated close returns the same promise");
  await rejectsWith(browser.history("local", "game", h(3)), "busy");
  await rejectsWith(browser.repositories("local"), "busy");
  let closed = false;
  closing.then(() => { closed = true; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(closed, false);
  assert.throws(() => LoreBrowser.open({ dataDir, servers: [] }), /in use by process/, "still owned");

  release();
  await closing;
  assert.deepEqual(fake.calls.slice(-2), ["tree close", "storage close"], "handles released before the lock");
  const next = LoreBrowser.open({ dataDir, servers: [] });
  await next.close();
  await browser.close();
});

test("the configuration is validated before the data directory is touched", () => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-config-test-"));
  try {
    const dataDir = join(root, "data");
    const servers = [{ id: "local", url: "lore://h:1" }];
    const bad: [Partial<BrowserOptions>, RegExp][] = [
      [{ dataDir: "" }, /dataDir/],
      [{ servers: [{ id: "bad id", url: "lore://h:1" }] }, /server id/],
      [{ servers: [...servers, ...servers] }, /configured twice/],
      [{ servers: [{ id: "x", url: "lore://h:1/repo" }] }, /name only the server/],
      [{ limits: { maxConcurrentLoreCalls: 0 } }, /maxConcurrentLoreCalls/],
      [{ limits: { maxQueuedLoreCalls: -1 } }, /maxQueuedLoreCalls/],
      [{ limits: { requestTimeoutMs: 1.5 } }, /requestTimeoutMs/],
      [{ limits: { maxBlobBytes: Number.NaN } }, /maxBlobBytes/],
      [{ limits: { typo: 5 } as Partial<BrowserOptions["limits"]> }, /unknown limit "typo"/],
    ];
    for (const [over, message] of bad) {
      assert.throws(() => LoreBrowser.open({ dataDir, servers, ...over } as BrowserOptions), message);
      assert.equal(existsSync(dataDir), false, `nothing created for ${message}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clone creation outlives its requester's timeout: it completes, the slot stays held, and the clone serves the next request", async t => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let clones = 0;
  const fake: Fake = { calls: [] };
  const { browser } = setup(t, {
    fake,
    limits: { requestTimeoutMs: 50, maxConcurrentLoreCalls: 1, maxQueuedLoreCalls: 0 },
    cloner: async (_url, path) => { clones++; mkdirSync(path, { recursive: true }); await gate; return { repositoryId: ID_A }; },
  });
  await browser.repositories("local");
  await rejectsWith(browser.branches("local", "game"), "timeout");
  assert.deepEqual([browser.stats().running, browser.stats().timedOutStillRunning], [1, 1], "the slot is held while the clone runs");
  await rejectsWith(browser.branches("local", "game"), "busy");

  release();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(browser.stats().running, 0);
  assert.deepEqual(fake.calls, [], "the abandoned operation never used the clone");
  const { branches } = await browser.branches("local", "game");
  assert.equal(branches[0].name, "main");
  assert.equal(clones, 1, "the completed clone is reused");
});

// F078 (item 4): the API's authorization runs on every id an operation resolves a name to.
const onlyA = (seen: string[]) => (id: string) => {
  seen.push(id);
  if (id !== ID_A) throw new BrowseError("repository_not_found", "repository not found");
};

test("F078: a guard refusing the id a retry resolves to ends the operation before the replacement is cloned or read", async t => {
  let current: FakeRepo = { ...staleListRepo(), id: ID_A };
  let listedId = ID_A;
  const cloned: string[] = [];
  const { browser, fake } = setup(t, {
    repo: () => current,
    lister: async () => [{ id: listedId, name: "game" }],
    cloner: async (_url, path) => { cloned.push(current.id); mkdirSync(path, { recursive: true }); return { repositoryId: current.id }; },
    limits: { repositoryMapTtlMs: 60_000 },
  });
  const seen: string[] = [];
  assert.equal((await browser.resolveBranch("local", "game", "main", onlyA(seen))).revision, h(5));
  // The name now belongs to another repository; the existing clone and the name map are still ID_A's.
  current = { id: ID_B, name: "game", remote: [branch("main", h(7))] };
  listedId = ID_B;
  fake.calls.length = 0;
  await rejectsWith(browser.resolveBranch("local", "game", "main", onlyA(seen)), "repository_not_found");
  assert.deepEqual(seen, [ID_A, ID_A, ID_B], "the retry's id was checked");
  assert.deepEqual(cloned, [ID_A], "the replacement was never cloned");
  assert.deepEqual(fake.calls.filter(c => c.startsWith("storage")), ["storage open", "storage close"], "only ID_A's clone was opened");
});

test("F078: an unauthorized id is refused before any clone or read, so its errors (here too_large with its size) never surface", async t => {
  const cloned: string[] = [];
  const { browser, fake } = setup(t, {
    lister: async () => [{ id: ID_B, name: "game" }],
    cloner: async (_url, path) => { cloned.push("game"); mkdirSync(path, { recursive: true }); return { repositoryId: ID_B }; },
    limits: { maxTreeEntries: 1 },
  });
  const seen: string[] = [];
  for (const read of [() => browser.tree("local", "game", h(3), "", onlyA(seen)), () => browser.blob("local", "game", h(3), "Content/big.bin", onlyA(seen))]) {
    await assert.rejects(read(), (e: unknown) => e instanceof BrowseError && e.code === "repository_not_found" && e.message === "repository not found");
  }
  assert.deepEqual(seen, [ID_B, ID_B]);
  assert.deepEqual([cloned, fake.calls], [[], []], "nothing cloned, opened or read");
  // Without a guard (development mode), the same read answers as before.
  await rejectsWith(browser.tree("local", "game", h(3)), "too_large");
});

// ---------------------------------------------------------------- repository creation (self-service S2)

test("S2: a create call outlives its caller's deadline: `settled` waits for the native call; its instance directory is removed", async t => {
  let finish!: (v: { id: string; name: string }) => void;
  const calls: Array<{ url: string; dir: string; token: string }> = [];
  const { browser, dataDir } = setup(t, {
    limits: { requestTimeoutMs: 30 },
    creator: async (url, dir, spec, token) => {
      calls.push({ url, dir, token });
      assert.ok(existsSync(dir), "its own directory under the data directory");
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const call = browser.createRepository("local", { id: ID_A, name: "game", description: "" }, "provisioning-token");
  await rejectsWith(call.outcome, "timeout");
  let settled = false;
  void call.settled.then(() => { settled = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(settled, false, "the native call is still running");
  assert.equal(browser.stats().running, 1, "and keeps its limiter slot");
  finish({ id: ID_A, name: "game" });
  await call.settled;
  assert.deepEqual(calls.map(c => [c.url, c.token]), [["lore://h:1", "provisioning-token"]]);
  assert.ok(calls[0]!.dir.startsWith(join(dataDir, "tmp")) && !existsSync(calls[0]!.dir));
});

test("S2: a definitive refusal is classified; any other failure leaves the outcome unknown; an unknown server never calls Lore", async t => {
  const failures = [new LoreCallError("repository create", 3, "invalid"), new LoreCallError("repository create", 17, "not authorized"), new LoreCallError("repository create", -1, "already exists")];
  const { browser } = setup(t, { creator: async () => { throw failures.shift(); } });
  const spec = { id: ID_A, name: "game", description: "" };
  assert.deepEqual(await browser.createRepository("local", spec, "x").outcome, { kind: "refused", reason: "invalid_arguments", loreCode: 3, detail: "invalid" });
  assert.equal((await browser.createRepository("local", spec, "x").outcome as { reason: string }).reason, "unauthorized");
  await rejectsWith(browser.createRepository("local", spec, "x").outcome, "lore_error");
  const unknown = browser.createRepository("nowhere", spec, "x");
  await rejectsWith(unknown.outcome, "unknown_server");
  await unknown.settled;
});
