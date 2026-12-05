// Live browsing tests against a real Lore server.
//
//   LOREHUB_LORE_URL          a repository seeded by scripts/seed-lore-test-repo.ts (read only)
//   LOREHUB_LORE_MOVE_URL     optional: a repository whose latest revision has a Lore-staged move
//                             (docs/lore-integration.md); read only
//   LOREHUB_LORE_SCRATCH_URL  optional: an existing, owner-approved scratch repository whose name
//                             ends in "-scratch". The freshness test PUSHES one small revision to it.
//
// e.g. LOREHUB_LORE_URL=lore://127.0.0.1:41337/lorehub-test npm test
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoreBrowser } from "../src/browse.ts";
import { BrowseError } from "../src/errors.ts";
import { serverKey } from "../src/mirrors.ts";
import { LoreSession } from "../src/sdk.ts";
import { recordLoreCalls } from "./call-log.ts";
import { cleanupAll } from "./cleanup.ts";

const split = (url: string) => ({ server: url.replace(/\/[^/]+\/?$/, ""), repo: url.replace(/\/$/, "").split("/").pop()! });
const URL_ = process.env.LOREHUB_LORE_URL;
const MOVE_URL = process.env.LOREHUB_LORE_MOVE_URL;
const SCRATCH_URL = process.env.LOREHUB_LORE_SCRATCH_URL;
const skip = !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts";

const rejectsWith = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof BrowseError && e.code === code ? true : assert.fail(`expected ${code}, got ${e instanceof BrowseError ? e.code : e}`));

function newDataDir(): string {
  return mkdtempSync(join(tmpdir(), "lorehub-browse-live-"));
}

describe("live: browsing the seeded test repository", { skip }, () => {
  const { server, repo } = split(URL_ ?? "lore://unset:1/unset");
  const servers = [{ id: "test", url: server }, { id: "closed", url: "lore://127.0.0.1:9" }];
  let dataDir: string;
  let browser: LoreBrowser;
  let main: string;
  let r1: string;

  before(async () => {
    dataDir = newDataDir();
    browser = LoreBrowser.open({ dataDir, servers });
    // The first operations create a fresh clone. When they fail (an intermittent timeout, T002),
    // report each native Lore call's duration, or how long it had been running.
    const calls = recordLoreCalls();
    try {
      main = (await browser.resolveBranch("test", repo, "main")).revision;
      r1 = (await browser.history("test", repo, main, { limit: 2 })).revisions[1].revision;
    } catch (e) {
      throw new Error(`setup on a fresh clone failed: ${(e as Error).message}
Lore calls so far:
${calls.describe()}`, { cause: e });
    } finally {
      calls.stop();
    }
  });
  // Both steps run even if the first throws; rmSync throws if a handle left the clone's files locked.
  after(() => cleanupAll(() => browser?.close(), () => dataDir && rmSync(dataDir, { recursive: true, force: true })));

  test("the repository list has the test repository with its 32-hex id", async () => {
    const repos = await browser.repositories("test");
    const mine = repos.find(r => r.name === repo);
    assert.ok(mine);
    assert.match(mine.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(repos.map(r => r.name), [...repos.map(r => r.name)].sort());
  });

  test("repository details come from the clone, which lives under the server key and repository id", async () => {
    const info = await browser.repository("test", repo);
    assert.deepEqual([info.name, info.defaultBranch, info.description], [repo, "main", "LoreHub integration test repository"]);
    assert.ok(info.createdAt && info.createdAt > 1.7e12);
    const clone = join(dataDir, "clones", serverKey(server), info.id);
    const record = JSON.parse(readFileSync(join(clone, "lorehub-clone.json"), "utf8"));
    assert.deepEqual([record.repositoryId, record.repositoryName, record.serverUrl], [info.id, repo, server.toLowerCase()]);
  });

  test("branches: main is the default, and resolves to the head of the seeded history", async () => {
    const { repositoryId, branches } = await browser.branches("test", repo);
    assert.match(repositoryId, /^[0-9a-f]{32}$/);
    assert.equal(branches[0].name, "main");
    assert.equal(branches[0].isDefault, true);
    assert.equal(branches[0].latestRevision, main);
    await rejectsWith(browser.resolveBranch("test", repo, "no-such-branch"), "branch_not_found");
  });

  test("history pages by hash: the start revision is included and the extra entry is the cursor", async () => {
    const p1 = await browser.history("test", repo, main, { limit: 1 });
    assert.deepEqual(p1.revisions.map(r => [r.number, r.message, r.author]), [[2, "LoreHub test: one change of every kind", null]]);
    assert.equal(p1.nextCursor, r1);
    assert.ok(p1.revisions[0].timestamp! > 1.7e12);
    assert.deepEqual(p1.revisions[0].parents, [r1]);
    const p2 = await browser.history("test", repo, main, { cursor: p1.nextCursor, limit: 1 });
    assert.deepEqual([p2.anchor, p2.revisions.map(r => [r.number, r.message, r.parents]), p2.nextCursor],
      [main, [[1, "LoreHub test: initial files", []]], null]);
  });

  test("revision details list the seeded changes without reading content", async () => {
    const d = await browser.revision("test", repo, main);
    assert.deepEqual([d.number, d.base, d.incomplete], [2, r1, false]);
    assert.deepEqual(d.changes.map(c => [c.path, c.kind]), [
      ["Content/AI/BB_AI_Base.uasset", "removed"],
      ["Content/AI/BB_Exp.uasset", "modified"],
      ["Content/AI/BP_AIBaseController.uasset", "removed"],
      ["Content/AI/Blackboards/BB_AI_Base.uasset", "added"],
      ["Content/Blueprints/BP_Exp.uasset", "modified"],
      ["Content/Blueprints/BP_New.uasset", "added"],
      ["Content/Broken.uasset", "modified"],
      ["Content/Materials/M_Exp.uasset", "modified"],
      ["Docs/notes.txt", "modified"],
    ]);
    assert.deepEqual(d.warnings, ["Content/AI/Blackboards: directory added"]);
    const first = await browser.revision("test", repo, r1);
    assert.deepEqual([first.base, first.changes.length, first.changes.every(c => c.kind === "added")], [null, 7, true]);
  });

  test("folder listings are pinned to a revision", async () => {
    const root = await browser.tree("test", repo, main);
    assert.deepEqual(root.entries.map(e => [e.name, e.kind]), [["Content", "directory"], ["Docs", "directory"]]);
    const ai1 = await browser.tree("test", repo, r1, "Content/AI");
    const ai2 = await browser.tree("test", repo, main, "Content/AI");
    assert.ok(ai1.entries.some(e => e.name === "BB_AI_Base.uasset"));
    assert.ok(!ai2.entries.some(e => e.name === "BB_AI_Base.uasset"));
    assert.deepEqual(ai2.entries.filter(e => e.kind === "directory").map(e => e.path), ["Content/AI/Blackboards"]);
    const docs = await browser.tree("test", repo, main, "Docs");
    assert.deepEqual(docs.entries.map(e => [e.path, e.kind, e.size]), [["Docs/notes.txt", "file", 49]]);
    await rejectsWith(browser.tree("test", repo, main, "Docs/notes.txt"), "not_a_directory");
    await rejectsWith(browser.tree("test", repo, main, "No/Such"), "path_not_found");
  });

  test("file content is the committed bytes of that revision", async () => {
    const v1 = await browser.blob("test", repo, r1, "Docs/notes.txt");
    assert.equal(new TextDecoder().decode(v1.bytes), "LoreHub integration test repository.\nRevision 1.\n");
    const v2 = await browser.blob("test", repo, main, "Docs/notes.txt");
    assert.equal(v2.size, 49);
    assert.notDeepEqual(v2.bytes, v1.bytes);
    await rejectsWith(browser.blob("test", repo, main, "Docs"), "not_a_file");
    await rejectsWith(browser.blob("test", repo, main, "Docs/missing.txt"), "path_not_found");
    assert.deepEqual(readdirSync(join(dataDir, "tmp")), [], "temp files removed");
  });

  test("unknown revisions, repositories and servers", async () => {
    const unknown = "ab".repeat(32);
    await rejectsWith(browser.history("test", repo, unknown), "revision_not_found");
    await rejectsWith(browser.revision("test", repo, unknown), "revision_not_found");
    await rejectsWith(browser.tree("test", repo, unknown), "revision_not_found");
    await rejectsWith(browser.branches("test", "lorehub-does-not-exist"), "repository_not_found");
    await rejectsWith(browser.repositories("nope"), "unknown_server");
  });

  test("an unreachable server is lore_unavailable (Lore code 28)", async () => {
    await assert.rejects(browser.repositories("closed"), (e: unknown) => e instanceof BrowseError && e.code === "lore_unavailable" && e.loreCode === 28);
  });

  test("concurrent operations on one clone all succeed and release their handles", async () => {
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => browser.tree("test", repo, i % 2 ? main : r1, i % 3 ? "" : "Content")),
      browser.history("test", repo, main),
      browser.blob("test", repo, main, "Docs/notes.txt"),
    ]);
    assert.equal(results.length, 10);
    assert.deepEqual([browser.stats().running, browser.stats().queued], [0, 0]);
  });

  test("a second browser cannot open the same data directory", () => {
    assert.throws(() => LoreBrowser.open({ dataDir, servers }), /in use by process/);
  });
});

describe("live: clone lifecycle", { skip }, () => {
  const { server, repo } = split(URL_ ?? "lore://unset:1/unset");

  test("a bare clone's branch list is the server's (location 1), with the branch's latest revision", async () => {
    // Lore 0.15 lists only the instance's own branches unless the call asks for the remote's;
    // browsing resolves branches from the server's entries alone, so the session must ask.
    const dir = mkdtempSync(join(tmpdir(), "lorehub-branches-live-"));
    try {
      const session = await LoreSession.clone(`${server}/${repo}`, join(dir, "clone"), true, { ownStore: true });
      const branches = await session.branches();
      assert.ok(branches.length > 0, "the server lists at least one branch");
      assert.deepEqual([...new Set(branches.map(b => b.location))], [1], JSON.stringify(branches));
      const main = branches.find(b => b.name === "main");
      assert.ok(main && /^[0-9a-f]{64}$/.test(main.latest) && !/^0+$/.test(main.latest));
      const [head] = await session.history(main.latest, 1);
      assert.equal(head.revision, main.latest);
    } finally {
      // The SDK may still be flushing the clone's store for a few hundred ms after a read
      // (Lore 0.15, docs/lore-0.15.md section 4): retry instead of failing with ENOTEMPTY.
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("branch resolution compares the name regardless of case, answers the server's spelling, and refuses a missing branch", async () => {
    const dataDir = newDataDir();
    const browser = LoreBrowser.open({ dataDir, servers: [{ id: "test", url: server }] });
    try {
      const main = await browser.resolveBranch("test", repo, "main");
      assert.deepEqual(await browser.resolveBranch("test", repo, "MAIN"), main);
      assert.equal(main.branch, "main");
      const listed = (await browser.branches("test", repo)).branches.find(b => b.name === "main");
      assert.equal(listed?.latestRevision, main.revision, "a read-only repository: enumeration and resolution agree");
      await rejectsWith(browser.resolveBranch("test", repo, "no-such-branch"), "branch_not_found");
      await browser.close();
      rmSync(dataDir, { recursive: true }); // EBUSY on Windows if a lookup left its storage handle open
    } finally {
      await cleanupAll(() => browser.close(), () => rmSync(dataDir, { recursive: true, force: true }));
    }
  });

  test("a brand-new clone reads nested folders and files before any other revision call", async () => {
    // A bare clone holds almost no tree data; the storage handle must fetch it from the server.
    const dataDir = newDataDir();
    const browser = LoreBrowser.open({ dataDir, servers: [{ id: "test", url: server }] });
    try {
      const head = (await browser.resolveBranch("test", repo, "main")).revision; // a branch lookup only, no revision call
      const ai = await browser.tree("test", repo, head, "Content/AI/Blackboards");
      assert.deepEqual(ai.entries.map(e => e.name), ["BB_AI_Base.uasset"]);
      const notes = await browser.blob("test", repo, head, "Docs/notes.txt");
      assert.equal(notes.size, 49);
    } finally {
      await cleanupAll(() => browser.close(), () => rmSync(dataDir, { recursive: true, force: true }));
    }
  });

  test("after operations that fail inside an open tree, the data directory can be deleted at once", async () => {
    const dataDir = newDataDir();
    const browser = LoreBrowser.open({ dataDir, servers: [{ id: "test", url: server }] });
    try {
      try {
        const head = (await browser.resolveBranch("test", repo, "main")).revision;
        await rejectsWith(browser.tree("test", repo, head, "No/Such"), "path_not_found");
        await rejectsWith(browser.tree("test", repo, head, "Docs/notes.txt"), "not_a_directory");
        await rejectsWith(browser.blob("test", repo, head, "Docs"), "not_a_file");
      } finally {
        await browser.close();
      }
      rmSync(dataDir, { recursive: true }); // EBUSY on Windows if a storage handle or tree were left open
      assert.equal(existsSync(dataDir), false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true }); // whatever failed above
    }
  });

  test("a clone is reused across restarts, and an interrupted one is recreated", async () => {
    const dataDir = newDataDir();
    const opened: LoreBrowser[] = [];
    const open = () => { const b = LoreBrowser.open({ dataDir, servers: [{ id: "test", url: server }] }); opened.push(b); return b; };
    try {
      const first = open();
      const info = await first.repository("test", repo);
      await first.close();
      const record = join(dataDir, "clones", serverKey(server), info.id, "lorehub-clone.json");
      const createdAt = JSON.parse(readFileSync(record, "utf8")).createdAt;

      const second = open();
      await second.repository("test", repo);
      await second.close();
      assert.equal(JSON.parse(readFileSync(record, "utf8")).createdAt, createdAt, "reused");

      rmSync(record); // as if creation had been interrupted
      const third = open();
      await third.repository("test", repo);
      await third.close();
      assert.notEqual(JSON.parse(readFileSync(record, "utf8")).createdAt, createdAt, "recreated");
    } finally {
      // close() is idempotent: browsers already closed above just return.
      await cleanupAll(...opened.map(b => () => b.close()), () => rmSync(dataDir, { recursive: true, force: true }));
    }
  });
});

describe("live: a Lore-staged move", { skip: skip || (!MOVE_URL && "set LOREHUB_LORE_MOVE_URL to a repository with a Lore-staged move") }, () => {
  test("revision details report the move with its previous path", async () => {
    const { server, repo } = split(MOVE_URL!);
    const dataDir = newDataDir();
    const browser = LoreBrowser.open({ dataDir, servers: [{ id: "test", url: server }] });
    try {
      const head = (await browser.resolveBranch("test", repo, "main")).revision;
      const d = await browser.revision("test", repo, head);
      const moves = d.changes.filter(c => c.kind === "moved");
      assert.ok(moves.length > 0, `expected a move in ${JSON.stringify(d.changes)}`);
      for (const m of moves) assert.ok(m.previousPath && m.previousPath !== m.path);
    } finally {
      await cleanupAll(() => browser.close(), () => rmSync(dataDir, { recursive: true, force: true }));
    }
  });
});

describe("live: freshness after a push (scratch repository only)", {
  skip: skip || (!SCRATCH_URL && "set LOREHUB_LORE_SCRATCH_URL to an approved *-scratch repository to run the push test"),
}, () => {
  test("a branch resolves to a revision pushed after the clone was made; older anchors are unchanged", async () => {
    const { server, repo } = split(SCRATCH_URL!);
    assert.ok(repo.endsWith("-scratch"), `refusing to push: "${repo}" does not end in "-scratch"`);
    const dataDir = newDataDir();
    const work = mkdtempSync(join(tmpdir(), "lorehub-scratch-work-"));
    const browser = LoreBrowser.open({ dataDir, servers: [{ id: "s", url: server }] });
    try {
      assert.ok((await browser.repositories("s")).some(r => r.name === repo), `${repo} must already exist; this test never creates repositories`);
      const before = await browser.resolveBranch("s", repo, "main");
      const beforePage = await browser.history("s", repo, before.revision, { limit: 3 });

      // Push one revision from a separate working copy.
      const wc = await LoreSession.clone(`${server}/${repo}`, join(work, "wc"), false);
      const name = `browse-live-${Date.now()}.txt`;
      mkdirSync(join(work, "wc", "revs"), { recursive: true });
      writeFileSync(join(work, "wc", "revs", name), "LoreHub browse live test\n");
      await wc.stage(["revs"]);
      await wc.commit("LoreHub browse live test: freshness");
      await wc.push();

      // Immediately, with no wait or retry. A Lore 0.15 server answers branch *lists* from shared
      // reads up to `branch_list_share_window_millis` old (default 1000 ms), so a list could
      // still name the old head here; resolution is a single-branch lookup that sees the push
      // on a default-configured server (F051, docs/lore-0.15.md).
      const after = await browser.resolveBranch("s", repo, "main");
      assert.notEqual(after.revision, before.revision, "branch resolution answered the head from before the push");
      const page = await browser.history("s", repo, after.revision, { limit: 2 });
      assert.deepEqual([page.revisions[0].revision, page.revisions[0].parents[0], page.revisions[0].message],
        [after.revision, before.revision, "LoreHub browse live test: freshness"]);
      const revs = await browser.tree("s", repo, after.revision, "revs");
      assert.ok(revs.entries.some(e => e.name === name));
      const detail = await browser.revision("s", repo, after.revision);
      assert.deepEqual(detail.changes.map(c => [c.path, c.kind]), [[`revs/${name}`, "added"]]);
      const again = await browser.history("s", repo, before.revision, { limit: 3 });
      assert.deepEqual(again.revisions.map(r => r.revision), beforePage.revisions.map(r => r.revision), "pages from an older anchor never shift");
    } finally {
      await cleanupAll(
        () => browser.close(),
        () => rmSync(dataDir, { recursive: true, force: true }),
        () => rmSync(work, { recursive: true, force: true }),
      );
    }
  });
});
