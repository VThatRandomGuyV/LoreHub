// The report endpoint: acceptance criteria 14, 15 and 20 of
// docs/design/semantic-diff-integration.md. Synthetic reports only (report-fixtures.ts).
import { describe, test } from "node:test";
import { DEV_ACCESS } from "./access-fixtures.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FileReport } from "@lorehub/core";
import { BrowseError, LoreBrowser } from "@lorehub/lore-client";
import { COMPATIBLE_PROCESSOR_VERSIONS, MAX_OTHER_VERSIONS, MAX_VERSION_ENTRIES, keyDirSegments, PROCESSOR_VERSION } from "@lorehub/report-store";
import { buildServer } from "../src/server.ts";
import {
  BASE, ID, KEY, OTHER_ID, PORT, REV, SERVERS, available, diffed, envelope, everyOutcome, gen, linkDir, listingBrowser, report, rev, setup,
} from "./report-fixtures.ts";
import { cleanupStack } from "./cleanup.ts";

const revisionDir = (root: string) => join(root, ...keyDirSegments(KEY));

// Versions that are neither this one nor compatible with it, derived from the constant so that a
// processor bump cannot collide with them: "1" (below every compatible version) and two above.
const CURRENT = Number(PROCESSOR_VERSION);
const unrelated = (offset: number) => String(CURRENT + offset);
const OTHER_VERSIONS = ["1", unrelated(2), unrelated(1)];

// ---------------------------------------------------------------- 14

describe("criterion 14: missing and available", () => {
  const missing = { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: [] };

  test("missing: no store, an empty store, or only other versions", async t => {
    for (const v of OTHER_VERSIONS) assert.ok(v !== PROCESSOR_VERSION && !COMPATIBLE_PROCESSOR_VERSIONS.includes(v), `${v} is unrelated`);
    assert.deepEqual(await setup(t, { noStore: true }).lookup(), missing);

    const { lookup, store, publish } = setup(t);
    assert.deepEqual(await lookup(), missing);
    for (const v of OTHER_VERSIONS) await publish(envelope(), { ...KEY, processorVersion: v });
    const dir = revisionDir(store.root);
    // A mis-cased name, numbered clear of the current, compatible and other versions (on a
    // case-insensitive file system, "<current>.JSON" would be the current version's report).
    for (const name of ["0.json", "01.json", "1234567.json", "x.json", "3.json.tmp-1", "4", `${unrelated(45)}.JSON`]) writeFileSync(join(dir, name), "{}");
    // Directories, numbered clear of the current and other versions.
    mkdirSync(join(dir, `${unrelated(7)}.json`));
    linkDir(join(dir, `${unrelated(7)}.json`), join(dir, `${unrelated(8)}.json`));
    assert.deepEqual(await lookup(), { ...missing, otherProcessorVersions: [unrelated(2), unrelated(1), "1"] }, "only regular files named <version>.json, highest first");
  });

  test("a lookup never creates the store; a store created after startup is found", async t => {
    const { lookup, reportsDir } = setup(t, { noStore: true });
    await lookup();
    assert.equal(existsSync(reportsDir), false);
    mkdirSync(revisionDir(reportsDir), { recursive: true, mode: 0o700 });
    writeFileSync(join(revisionDir(reportsDir), `${PROCESSOR_VERSION}.json`), JSON.stringify(envelope()));
    assert.equal((await lookup()).state, "available");
  });

  test("the listing of other versions is bounded", async t => {
    const { lookup, store } = setup(t);
    const dir = store.ensureDir(keyDirSegments(KEY));
    const first = Number(PROCESSOR_VERSION) + 1; // other versions than this one
    for (let v = first; v < first + MAX_VERSION_ENTRIES + 50; v++) writeFileSync(join(dir, `${v}.json`), "");
    const found = await lookup();
    assert.equal(found.state === "missing" && found.otherProcessorVersions.length, MAX_OTHER_VERSIONS);
  });

  test("available: exactly the projected fields, for every outcome", async t => {
    const { lookup, publish } = setup(t);
    await publish(envelope(everyOutcome(), { report: report(everyOutcome(), { warnings: ["a merge revision"] }) }));
    const semantic = (over: object) => ({
      status: "ok", assetClass: "Blueprint", summary: [], warnings: [], events: [], eventCount: 0, eventsShown: 0, eventsNotStored: 0, graphIds: [], identical: false,
      // A version-7 report without records; limitations [] unless partial (then none stored: null).
      limitations: [], records: { state: "unavailable", shown: 0, items: [] }, ...over,
    });
    const file = (path: string, processing: string, code: string | null, over: object = {}) =>
      ({ path, kind: "modified", contentChanged: true, processing, code, handler: "uasset-diff", semantic: null, ...over });
    assert.deepEqual(await lookup(), {
      state: "available", repositoryId: ID, revision: REV,
      report: {
        generation: gen(1), base: BASE,
        processor: { version: PROCESSOR_VERSION, handlers: ["uasset-diff"], generatedAt: 1796183137576, durationMs: 8123 },
        limits: { maxHandledFiles: 500, maxFileBytes: 67108864 },
        status: "partial",
        warnings: ["a merge revision"],
        coverage: { diffed: 1, partial: 1, skipped: 3, unsupported: 2, error: 5, limited: 2 },
        files: [
          file("Content/a.uasset", "skipped", "added", { kind: "added", handler: null }),
          file("Content/b.uasset", "diffed", null, {
            semantic: semantic({
              summary: ["line 0", "line 1"], eventCount: 2, eventsShown: 2, graphIds: ["graph-1"],
              events: [
                { op: "added", kind: "node", name: "Node 1", graph: { id: "graph-1", name: "EventGraph" }, text: "Node added: Node 1" },
                { op: "changed", kind: "variable", name: "Node 2", graph: null, text: "Node added: Node 2" },
              ],
            }),
          }),
          file("Content/c.uasset", "diffed", null, {
            semantic: semantic({
              status: "partial", summary: ["line 0"], eventCount: 1, eventsShown: 1, limitations: null,
              events: [{ op: "added", kind: "node", name: "Node 3", graph: null, text: "Node added: Node 3" }],
            }),
          }),
          file("Content/d.uasset", "skipped", "removed", { kind: "removed", handler: null }),
          file("Content/e.uasset", "error", "file_limit"),
          file("Content/f.uasset", "error", "size_limit"),
          file("Content/g.uasset", "error", "size_unknown"),
          file("Content/h.uasset", "error", "handler_error", { semantic: semantic({ status: "error", summary: ["The file could not be read as a supported Unreal package"] }) }),
          file("Content/i.uasset", "error", "handler_threw"),
          file("Content/j.uasset", "unsupported", "handler_unsupported", { semantic: semantic({ status: "unsupported" }) }),
          file("Content/k.uasset", "error", "no_content"),
          file("Content/l.uasset", "error", "read_failed"),
          file("Content/m.uasset", "skipped", "unchanged", { kind: "moved", previousPath: "Old/m.uasset", contentChanged: false, handler: null }),
          file("Docs/n.txt", "unsupported", "no_handler", { handler: null }),
        ],
        limited: false,
      },
    });
  });

  test("status ok, no files, no base; output of another handler", async t => {
    const { lookup, publish } = setup(t);
    await publish(envelope([], { report: report([], { revision: { id: REV, parents: [], base: null } }) }));
    const empty = available(await lookup());
    assert.deepEqual([empty.status, empty.base, empty.files, empty.coverage], ["ok", null, [], { diffed: 0, partial: 0, skipped: 0, unsupported: 0, error: 0, limited: 0 }]);

    const other = diffed("a.txt", []);
    other.processing = { status: "diffed", handler: "other", output: { status: "ok", summary: ["s"], warnings: ["w"], result: { anything: ["raw"] } } };
    await publish(envelope([other], { generation: gen(2) }));
    assert.deepEqual(available(await lookup()).files[0]!.semantic,
      { status: "ok", assetClass: null, summary: ["s"], warnings: ["w"], events: [], eventCount: 0, eventsShown: 0, eventsNotStored: 0, graphIds: [], identical: null });
  });

  test("engine-neutral handlers (godot-diff, unity-diff): counts, identical, label and summary lines, never events", async t => {
    // Synthetic results in the shared shape (engine-support-proposal.md section 3). Their
    // engine-specific change objects carry fields that look like Unreal events: none is sent.
    const change = (n: number) => ({ op: "changed", kind: "property", name: `p${n}`, text: `raw ${n}`, graph: { id: `g${n}`, name: "G" }, omitted: 9 });
    const file = (path: string, handler: string, status: "ok" | "partial", changes: unknown[], summary: string[], result: Record<string, unknown> = {}): FileReport => {
      const f = diffed(path, []);
      f.processing = { status: "diffed", handler, output: { status, summary, warnings: status === "partial" ? ["a note"] : [], result: { changes, identical: false, ...result } } };
      return f;
    };
    const files = (handler: string) => [
      file("a", handler, "ok", [change(1), change(2)], ["Player: speed changed", "Player: name changed"], { before: { class: "Node3D" }, after: { class: "CharacterBody3D" }, omittedChanges: 5 }),
      file("b", handler, "partial", [change(3)], ["Enemy added", "Partial comparison: one resource was not read"]),
      file("c", handler, "ok", [], [], { identical: true, after: { class: "PackedScene" } }),
      file("d", handler, "ok", [], []),
    ];
    for (const handler of ["godot-diff", "unity-diff"]) {
      const { lookup, publish } = setup(t);
      await publish(envelope(files(handler), { processor: { version: KEY.processorVersion, handlers: [handler], client: "@lore-vcs/sdk 0.15.0" } }));
      const found = available(await lookup());
      const semantic = (i: number) => found.files[i]!.semantic!;
      const empty = { events: [], graphIds: [], eventsNotStored: 0, records: { state: "unavailable", shown: 0, items: [] } };
      assert.deepEqual(semantic(0), {
        status: "ok", assetClass: "CharacterBody3D", summary: ["Player: speed changed", "Player: name changed"], warnings: [], eventCount: 2, eventsShown: 2, identical: false, ...empty, eventsNotStored: 5, limitations: [],
      }, `${handler}: changes, the after side's label; omittedChanges is the shared count of changes not stored (F125)`);
      assert.deepEqual(semantic(1), {
        status: "partial", assetClass: null, summary: ["Enemy added", "Partial comparison: one resource was not read"], warnings: ["a note"], eventCount: 1, eventsShown: 1, identical: false, ...empty, limitations: null,
      }, `${handler}: a note line after the change lines is not counted`);
      assert.deepEqual([semantic(2).eventCount, semantic(2).identical, semantic(2).assetClass], [0, true, "PackedScene"], `${handler}: identical bytes`);
      assert.deepEqual([semantic(3).eventCount, semantic(3).identical, semantic(3).summary], [0, false, []], `${handler}: bytes differ, no changes recorded`);
      assert.deepEqual([found.status, found.coverage], ["partial", { diffed: 3, partial: 1, skipped: 0, unsupported: 0, error: 0, limited: 0 }], handler);
    }

    // When the response's per-file cap cuts the summary, eventsShown counts the change lines sent.
    const { lookup, publish } = setup(t, { limits: { maxEventsPerFile: 1 } });
    await publish(envelope([files("godot-diff")[0]!]));
    const cut = available(await lookup()).files[0]!.semantic!;
    assert.deepEqual([cut.summary, cut.eventCount, cut.eventsShown], [["Player: speed changed"], 2, 1]);
  });
});

// ---------------------------------------------------------------- 15

describe("criterion 15: repository identity", () => {
  test("every lookup lists the repositories; a repository recreated under the name never gets the old report", async t => {
    const { lookup, publish, listing } = setup(t);
    await publish(envelope());
    assert.equal((await lookup()).state, "available");
    assert.equal((await lookup()).state, "available", "cached");
    assert.equal(listing.calls, 2, "one listing per lookup, also when the report is cached");

    listing.id = OTHER_ID;
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: OTHER_ID, revision: REV, otherProcessorVersions: [] });
    assert.equal(listing.calls, 3);
  });

  test("the old report copied under the new id is refused", async t => {
    const { lookup, publish, listing } = setup(t);
    listing.id = OTHER_ID;
    await publish(envelope(), { ...KEY, repositoryId: OTHER_ID });
    assert.deepEqual(await lookup(), { state: "invalid", repositoryId: OTHER_ID, revision: REV, reason: "key_mismatch" });
  });

  test("with a real LoreBrowser: recreation inside the name map's 30 s is seen at once", async t => {
    const defer = cleanupStack(t);
    const dataDir = mkdtempSync(join(tmpdir(), "lorehub-reports-browser-"));
    defer(() => rmSync(dataDir, { recursive: true, force: true }));
    let id = ID;
    let listings = 0;
    const browser = LoreBrowser.open({ dataDir, servers: SERVERS, lister: async () => { listings++; return [{ id, name: "game" }]; } });
    defer(() => browser.close());
    assert.equal(browser.limits.repositoryMapTtlMs, 30_000);
    const { lookup, publish } = setup(t, { browser });
    await publish(envelope());
    await browser.repositories("local"); // the map now holds the old id, for 30 s
    assert.equal((await lookup()).state, "available");
    id = OTHER_ID;
    const after = await lookup();
    assert.deepEqual([after.state, after.repositoryId], ["missing", OTHER_ID]);
    assert.equal(listings, 3);
  });

  test("a report made from another server's URL doesn't match", async t => {
    const { lookup, publish } = setup(t);
    const key = { ...KEY, server: "0".repeat(16) };
    await publish(envelope(undefined, { key }), key);
    assert.equal((await lookup()).state, "missing");
  });

  test("listing errors are errors, not lookup states; a bad revision is refused before any Lore call", async t => {
    const { raw, publish, listing } = setup(t);
    await publish(envelope());
    const expect = async (status: number, code: string, r = raw()) => {
      const response = await r;
      assert.deepEqual([response.statusCode, response.json().error.code, response.headers["cache-control"]], [status, code, "no-store"]);
    };
    listing.repositories = [];
    await expect(404, "repository_not_found");
    listing.repositories = [{ server: "local", name: "game", id: ID }, { server: "local", name: "game", id: OTHER_ID }];
    await expect(502, "lore_error");
    listing.repositories = [{ server: "local", name: "game", id: "../../etc" }];
    await expect(502, "lore_error");
    for (const [code, status] of [["unknown_server", 404], ["busy", 503], ["timeout", 504], ["lore_unavailable", 502], ["lore_error", 502]] as const) {
      listing.fail = new BrowseError(code, "safe", { detail: "C:\\secret" });
      await expect(status, code);
    }
    const calls = listing.calls;
    for (const bad of ["main", "b".repeat(63), "B".repeat(64), "b".repeat(65), "..%2f..%2fx"]) await expect(400, "bad_request", raw(bad));
    assert.equal(listing.calls, calls);
  });
});

// ---------------------------------------------------------------- 20

describe("criterion 20: nothing internal leaves the API", () => {
  test("no response holds source, URLs, content ids, raw values, reasons, store paths or error text", async t => {
    const s = setup(t);
    const bodies: string[] = [];
    const take = async () => { bodies.push((await s.raw()).body); };
    await take();
    await s.publish(envelope(everyOutcome(), { report: report(everyOutcome()) }));
    await take();
    await s.publishBytes("{ broken");
    await take();
    rmSync(s.store.reportPath(KEY));
    mkdirSync(s.store.reportPath(KEY));
    await take();
    rmSync(join(s.store.root, KEY.server), { recursive: true });
    writeFileSync(join(s.store.root, KEY.server), "");
    await take();
    assert.deepEqual(bodies.map(b => JSON.parse(b).state), ["missing", "available", "invalid", "invalid", "invalid"]);
    const forbidden = ["source", "lore://", "example.test", "content-id", "raw property", "raw-id", "/Game/Snapshot", "free-text", "secret", "ENOENT",
      "Unexpected", "lorehub-reports-", s.dir, s.dir.replace(/\\/g, "\\\\"), s.dir.replace(/\\/g, "/"), KEY.server, "@lore-vcs", "timeoutMs", "heapMiB", "bare clone"];
    for (const body of bodies) for (const word of forbidden) assert.equal(body.includes(word), false, `${word} in ${body.slice(0, 200)}`);
    assert.ok(s.logs.some(l => l.includes("store_untrusted")), "the detail is in the server's log");
  });

  test("an unexpected failure is internal_error without its text, and frees the read slot", async t => {
    const s = setup(t, { hooks: { onParse: () => { throw new Error("C:\\secret\\stack"); } } });
    await s.publish(envelope());
    const r = await s.raw();
    assert.deepEqual([r.statusCode, r.json()], [500, { error: { code: "internal_error", message: "unexpected server error" } }]);
    assert.deepEqual([s.service.stats().active, s.service.stats().flights], [0, 0]);
  });

  test("headers, loopback checks, methods; query parameters change nothing", async t => {
    const s = setup(t);
    await s.publish(envelope());
    for (const revision of [REV, rev(9), "bad"]) {
      const r = await s.raw(revision);
      assert.equal(r.headers["cache-control"], "no-store", revision);
      assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(r.headers["x-content-type-options"], "nosniff");
    }
    const calls = s.listing.calls;
    for (const extra of [{ remoteAddress: "192.0.2.7" }, { headers: { host: "evil.example:4300" } }, { headers: { host: "127.0.0.1:9999" } }]) {
      const r = await s.raw(REV, extra);
      assert.deepEqual([r.statusCode, r.json().error.code, r.headers["cache-control"]], [403, "forbidden_host", "no-store"]);
    }
    for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) assert.equal((await s.raw(REV, { method })).statusCode, 404, method);
    assert.equal(s.listing.calls, calls);
    const query = await s.app.inject({
      method: "GET", url: `/api/repos/local/game/revisions/${REV}/report?url=lore://x&path=C:/x&reportsDir=/etc`, headers: { host: `127.0.0.1:${PORT}` },
    });
    assert.equal((query.json() as { state: string }).state, "available");
  });

  test("without a report service the endpoint doesn't exist", async t => {
    const app = buildServer({ access: DEV_ACCESS, browser: listingBrowser().browser, servers: SERVERS, port: PORT });
    t.after(() => app.close());
    const r = await app.inject({ method: "GET", url: `/api/repos/local/game/revisions/${REV}/report`, headers: { host: `127.0.0.1:${PORT}` } });
    assert.equal(r.statusCode, 404);
  });

  test("package boundary: the API process never loads the asset differ or the CLI", t => {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-api-modules-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const list = join(dir, "modules.txt");
    // No configuration: every module of the API is loaded, then it exits with 2.
    const run = spawnSync(process.execPath, [
      "--experimental-strip-types", "--no-warnings", "--import", new URL("./fixtures/module-log.mjs", import.meta.url).href,
      fileURLToPath(new URL("../src/main.ts", import.meta.url)),
    ], { env: { ...process.env, LOREHUB_CONFIG: "", MODULE_LOG: list }, encoding: "utf8" });
    assert.equal(run.status, 2, run.stderr);
    const loaded = readFileSync(list, "utf8").split("\n");
    for (const wanted of ["apps/api/src/reports.ts", "packages/report-store/src/envelope.ts"]) assert.ok(loaded.some(u => u.includes(wanted)), `${wanted} was loaded`);
    for (const u of loaded) assert.doesNotMatch(u, /uasset-diff|apps\/cli/);
  });
});
