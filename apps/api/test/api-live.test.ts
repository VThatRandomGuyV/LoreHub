// Live: the API over a real LoreBrowser and Lore server. Read only.
//   LOREHUB_LORE_URL  a repository seeded by scripts/seed-lore-test-repo.ts
import { after, before, describe, test } from "node:test";
import { DEV_ACCESS } from "./access-fixtures.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { HistoryPage, RepositoryDetail, RepositorySummary, ResolvedBranch, RevisionDetail, TreeListing } from "@lorehub/api-types";
import { LoreBrowser } from "@lorehub/lore-client";
import { buildServer } from "../src/server.ts";
import { cleanupAll } from "./cleanup.ts";

const URL_ = process.env.LOREHUB_LORE_URL;
const skip = !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts";
const PORT = 4300;

describe("live: the browser API against a Lore server", { skip }, () => {
  const server = (URL_ ?? "lore://unset:1/unset").replace(/\/[^/]+\/?$/, "");
  const repo = (URL_ ?? "unset").replace(/\/$/, "").split("/").pop()!;
  const servers = [{ id: "test", label: "Test", url: server }, { id: "closed", label: "Closed", url: "lore://127.0.0.1:9" }];
  let dataDir: string;
  let browser: LoreBrowser;
  let app: FastifyInstance;
  const get = async (path: string) => {
    const r = await app.inject({ method: "GET", url: path, headers: { host: `127.0.0.1:${PORT}` } });
    return { status: r.statusCode, headers: r.headers, body: r.body, json: () => r.json() };
  };
  const base = () => `/api/repos/test/${encodeURIComponent(repo)}`;

  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), "lorehub-api-live-"));
    browser = LoreBrowser.open({ dataDir, servers });
    app = buildServer({ access: DEV_ACCESS, browser, servers, port: PORT });
  });
  // Every step runs even when an earlier one throws, so a failed HTTP shutdown still closes the browser.
  after(() => cleanupAll(
    () => app?.close(),
    () => browser?.close(),
    () => dataDir && rmSync(dataDir, { recursive: true, force: true }),
  ));

  test("navigate: repositories → repository → branch → history → tree → file → revision", async () => {
    const repos = (await get("/api/servers/test/repositories")).json() as RepositorySummary[];
    const mine = repos.find(r => r.name === repo)!;
    assert.match(mine.id, /^[0-9a-f]{32}$/);

    const detail = (await get(base())).json() as RepositoryDetail;
    assert.deepEqual([detail.id, detail.defaultBranch], [mine.id, "main"]);

    const resolved = (await get(`${base()}/resolve?branch=main`)).json() as ResolvedBranch;
    assert.equal(resolved.repositoryId, mine.id);

    const history = await get(`${base()}/history/${resolved.revision}?limit=1`);
    assert.equal(history.headers["cache-control"], "no-store");
    const page = history.json() as HistoryPage;
    assert.deepEqual([page.revisions[0].number, page.revisions[0].message], [2, "LoreHub test: one change of every kind"]);
    const older = (await get(`${base()}/history/${resolved.revision}?limit=1&cursor=${page.nextCursor}`)).json() as HistoryPage;
    assert.deepEqual([older.revisions[0].number, older.nextCursor], [1, null]);

    const root = (await get(`${base()}/tree/${resolved.revision}`)).json() as TreeListing;
    assert.deepEqual(root.entries.map(e => e.name), ["Content", "Docs"]);

    const r1 = page.nextCursor!;
    const file = await get(`${base()}/blob/${r1}?path=Docs/notes.txt`);
    assert.equal(file.status, 200);
    assert.equal(file.headers["content-type"], "application/octet-stream");
    assert.equal(file.body, "LoreHub integration test repository.\nRevision 1.\n");
    assert.equal(file.headers["x-lorehub-repository-id"], mine.id);

    const revision = (await get(`${base()}/revisions/${resolved.revision}`)).json() as RevisionDetail;
    assert.equal(revision.changes.length, 9);
    assert.equal(revision.base, r1);
  });

  test("errors from a real server map to API codes", async () => {
    const head = ((await get(`${base()}/resolve?branch=main`)).json() as ResolvedBranch).revision;
    const expect = async (path: string, status: number, code: string) => {
      const r = await get(path);
      assert.deepEqual([r.status, (r.json() as { error: { code: string } }).error.code], [status, code], path);
      assert.ok(!r.body.includes(dataDir), path);
    };
    await expect(`${base()}/resolve?branch=no-such-branch`, 404, "branch_not_found");
    await expect(`${base()}/history/${"ab".repeat(32)}`, 404, "revision_not_found");
    await expect(`${base()}/tree/${head}?path=No/Such`, 404, "path_not_found");
    await expect(`${base()}/tree/${head}?path=Docs/notes.txt`, 409, "not_a_directory");
    await expect(`${base()}/blob/${head}?path=Docs`, 409, "not_a_file");
    await expect("/api/repos/test/lorehub-does-not-exist", 404, "repository_not_found");
    await expect("/api/servers/closed/repositories", 502, "lore_unavailable");
  });
});
