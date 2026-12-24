// The graph routes (docs/report-api.md, "Graph views"; design 5.5 and criterion 8): answers from
// the stored report of the generation the page holds, within the response limit, never from an
// asset. Authorization is in access.test.ts with the report route's other cases.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { InjectOptions } from "fastify";
import type { GraphIndex, GraphViewAnswer } from "@lorehub/api-types";
import { GRAPH_VIEW_LIMITS, keyDirSegments } from "@lorehub/report-store";
import { KEY, PORT, REV, diffed, envelope, event, gen, outcome, report, setup, type SetupOptions } from "./report-fixtures.ts";
import { G, GRAPH, OTHER_GRAPH, chainSide, chainView, pinEvent, section, viewFile } from "./graph-fixtures.ts";

const GEN = gen(1);
type Setup = ReturnType<typeof setup>;
const get = (s: Setup, url: string) => s.app.inject({ method: "GET", url, headers: { host: `127.0.0.1:${PORT}` } } as InjectOptions);
const base = (repo = "game") => `/api/repos/local/${repo}/revisions/${REV}/report/graphs`;
const index = (s: Setup, entry: number | string = 0, generation = GEN, repo = "game") => get(s, `${base(repo)}?generation=${generation}&entry=${entry}`);
const view = (s: Setup, graph = GRAPH, entry: number | string = 0, generation = GEN) => get(s, `${base()}/${graph}?generation=${generation}&entry=${entry}`);
const errorOf = (r: { statusCode: number; json(): unknown }) => [r.statusCode, (r.json() as { error: { code: string; reason?: string } }).error.code, (r.json() as { error: { reason?: string } }).error.reason];

/** Entry 0: two graph views (events on nodes 1 and 3 of GRAPH); entry 1: no section; entry 2: added, not eligible. */
function files() {
  return [
    viewFile("Content/BP_A.uasset", [pinEvent(1), event(9, { kind: "variable" }), pinEvent(3)], section([chainView(GRAPH, 4, 2), chainView(OTHER_GRAPH, 2, 0)], [{ reason: "max_views", count: 1 }])),
    diffed("Content/BP_B.uasset", [pinEvent(1)]),
    outcome("Content/BP_C.uasset", "added"),
  ];
}
function published(t: { after(fn: () => unknown): void }, options: SetupOptions = {}, fs = files()) {
  const s = setup(t, options);
  s.publish(envelope(fs, { report: report(fs) }));
  return s;
}

describe("graph index and graph view", () => {
  test("the index lists each stored view with its counts and coverage", async t => {
    const s = published(t);
    const r = await index(s);
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["cache-control"], "no-store");
    const body = r.json() as GraphIndex;
    assert.deepEqual({ ...body, views: body.views.map(v => [v.id, v.eventCount, v.coverage.after?.nodes]) }, {
      repositoryId: KEY.repositoryId, revision: REV, generation: GEN, processorVersion: KEY.processorVersion, entry: 0, path: "Content/BP_A.uasset",
      eligible: { semantic: 3, layout: 0 },
      views: [[GRAPH, 2, { total: 4, stored: 4 }], [OTHER_GRAPH, 0, { total: 2, stored: 2 }]],
      omitted: [{ reason: "max_views", count: 1 }],
    });
    assert.deepEqual(Object.keys(body.views[0]!), ["id", "name", "label", "kind", "parent", "complete", "eligibility", "eventCount", "layout", "coverage"]);
  });

  test("a view answers the stored sides, marks and this graph's events, nothing else", async t => {
    const s = published(t);
    const r = await view(s);
    assert.equal(r.statusCode, 200);
    const body = r.json() as GraphViewAnswer;
    assert.deepEqual(body.marks.after.nodes, [[G(1), "modified"], [G(3), "modified"]]);
    assert.deepEqual(body.marks.before.nodes, [[G(1), "modified"], [G(3), "modified"]]);
    assert.deepEqual(body.events.map(e => [e.index, e.located, e.text, e.target]), [
      [0, "located", "Pin changed on Call 1", { before: G(1), after: G(1) }],
      [2, "located", "Pin changed on Call 3", { before: G(3), after: G(3) }],
    ]);
    assert.deepEqual([body.eventsInGraph, body.eventsShown, body.eventsNotStored, body.limited], [2, 2, 0, false]);
    assert.deepEqual(body.after, chainSide(4, 2));
    assert.deepEqual(body.graph.layout, { moved: [], resized: [] });
    // Never raw events or snapshot fields.
    for (const word of ["owner", "field", "raw", "/Game/", "content-id"]) assert.equal(r.body.includes(word), false, word);
  });

  test("a replaced report answers 409; the page must load the report again", async t => {
    const s = published(t);
    assert.deepEqual(errorOf(await index(s, 0, gen(2))), [409, "report_replaced", undefined]);
    assert.deepEqual(errorOf(await view(s, GRAPH, 0, gen(2))), [409, "report_replaced", undefined]);
  });

  test("missing views say why; the report's own state is separate", async t => {
    const s = published(t);
    assert.deepEqual(errorOf(await index(s, 1)), [404, "graph_view_missing", "not_stored"]);
    assert.deepEqual(errorOf(await index(s, 2)), [404, "graph_view_missing", "not_eligible"]);
    assert.deepEqual(errorOf(await index(s, 3)), [404, "graph_view_missing", "no_such_entry"]);
    assert.deepEqual(errorOf(await view(s, G(9, "C"))), [404, "graph_view_missing", "not_stored"]);

    const none = published(t, {}, [diffed("Content/BP_A.uasset", [pinEvent(1)])]);
    assert.deepEqual(errorOf(await index(none)), [404, "graph_view_missing", "no_views_in_report"]);

    const bad = files();
    (bad[0] as unknown as { graphViews: { views: { after: { nodes: { pins: { links: unknown[] }[] }[] } }[] } }).graphViews.views[0]!.after.nodes[0]!.pins[1]!.links = [{ node: G(77), pin: G(78, "B") }];
    const invalid = published(t, {}, bad);
    assert.deepEqual(errorOf(await index(invalid)), [404, "graph_view_missing", "graph_views_invalid"]);
    assert.equal((await index(invalid, 1)).json().error.reason, "not_stored", "only that entry's views are affected");
    const summary = await invalid.lookup();
    assert.equal(summary.state, "available", "the report itself stays available");
    assert.deepEqual(summary.state === "available" && summary.report.files.map(f => f.semantic?.graphViews), [{ state: "invalid" }, undefined, undefined]);
    const good = await s.lookup();
    assert.deepEqual(good.state === "available" && good.report.files[0]!.semantic?.graphViews, { state: "stored", semantic: 2, layout: 0, omitted: 1 });

    const empty = setup(t);
    assert.deepEqual(errorOf(await index(empty)), [404, "report_missing", undefined]);
    await empty.publishBytes("{ broken");
    assert.deepEqual(errorOf(await index(empty)), [422, "report_invalid", "malformed_json"]);
  });

  test("malformed handler output never yields graph marks, even with a valid section", async t => {
    const fs = files();
    (fs[0]!.processing.output as unknown as { summary: unknown }).summary = "not a list";
    const s = published(t, {}, fs);
    assert.deepEqual(errorOf(await index(s)), [404, "graph_view_missing", "malformed_output"]);
    assert.deepEqual(errorOf(await view(s)), [404, "graph_view_missing", "malformed_output"]);
  });

  test("graph reads share the report lookup's read admission: one more is busy", async t => {
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let first = true;
    const s = published(t, { limits: { maxQueuedReads: 0, cacheBytes: 0 }, hooks: { beforeRead: async () => { if (first) { first = false; await held; } } } });
    s.defer(() => release());
    const summary = s.lookup();
    for (let i = 0; i < 500 && s.service.stats().active === 0; i++) await new Promise(r => setTimeout(r, 2));
    assert.equal(s.service.stats().active, 1);
    const busy = await index(s);
    assert.deepEqual([busy.statusCode, busy.json().error.code], [503, "busy"]);
    release();
    assert.equal((await summary).state, "available");
    assert.equal((await index(s)).statusCode, 200);
  });

  test("entry, generation and graph id are validated before anything is read", async t => {
    const s = published(t);
    const calls = s.listing.calls;
    for (const entry of ["", "-1", "01", "1.5", "x", "12345678", "0x1"]) assert.deepEqual(errorOf(await index(s, entry)).slice(0, 2), [400, "bad_request"], `entry ${entry}`);
    for (const generation of ["", "G".repeat(32), "a".repeat(31), GEN.toUpperCase().replace(/0/g, "A")]) {
      assert.deepEqual(errorOf(await index(s, 0, generation)).slice(0, 2), [400, "bad_request"], `generation ${generation}`);
    }
    assert.deepEqual(errorOf(await get(s, `${base()}?entry=0`)).slice(0, 2), [400, "bad_request"]);
    for (const graph of [GRAPH.toLowerCase(), "x", `${GRAPH}0`]) assert.deepEqual(errorOf(await view(s, graph)).slice(0, 2), [400, "bad_request"], graph);
    assert.equal(s.listing.calls, calls);
  });

  test("the repository id comes from a fresh listing: a recreated repository has no report", async t => {
    const s = published(t);
    assert.equal((await index(s)).statusCode, 200);
    s.listing.id = "e".repeat(32);
    assert.deepEqual(errorOf(await index(s)), [404, "report_missing", undefined]);
  });

  test("a version-2 report is served when there is no version-3 one, and has no views", async t => {
    const s = setup(t);
    // A change that every version tells the same way (a changed pin default is not one, since version 14).
    const fs = [diffed("Content/BP_A.uasset", [event(1, { kind: "variable" })])];
    const v2 = { ...KEY, processorVersion: "2" };
    await s.publish(envelope(fs, { key: v2, report: report(fs) }), v2);
    const summary = await s.lookup();
    assert.equal(summary.state, "available");
    assert.equal(summary.state === "available" && summary.report.processor.version, "2");
    assert.deepEqual(errorOf(await index(s)), [404, "graph_view_missing", "no_views_in_report"]);
  });
});

describe("bounds", () => {
  test("a worst-case stored view answers within maxResponseBytes; a lowered limit answers 413", async t => {
    // Both sides at the node cap and close to the byte cap, every node changed and marked.
    const n = GRAPH_VIEW_LIMITS.nodesPerSide;
    const comment = "c".repeat(700);
    const big = chainView(GRAPH, n, n, comment);
    assert.ok(Buffer.byteLength(JSON.stringify(big.after)) <= GRAPH_VIEW_LIMITS.bytesPerSide);
    assert.ok(Buffer.byteLength(JSON.stringify(big.after)) > GRAPH_VIEW_LIMITS.bytesPerSide * 0.9);
    const events = Array.from({ length: n }, (_, i) => pinEvent(i + 1));
    const fs = [viewFile("Content/BP_Big.uasset", events, section([big]))];
    const s = published(t, {}, fs);
    const r = await view(s);
    assert.equal(r.statusCode, 200);
    assert.ok(r.rawPayload.length <= s.service.limits.maxResponseBytes);
    const body = r.json() as GraphViewAnswer;
    assert.equal(body.marks.after.nodes.length, n);
    assert.equal(body.eventsInGraph, n);

    const small = published(t, { limits: { maxResponseBytes: 1 << 20 } }, fs);
    assert.deepEqual(errorOf(await view(small)), [413, "too_large", "too_large_to_show"]);
    // A smaller limit with room for the sides: events are cut to fit and say so.
    const tight = published(t, { limits: { maxResponseBytes: r.rawPayload.length - 1000 } }, fs);
    const cut = await view(tight);
    assert.equal(cut.statusCode, 200);
    assert.ok(cut.rawPayload.length <= r.rawPayload.length - 1000);
    const cutBody = cut.json() as GraphViewAnswer;
    assert.equal(cutBody.limited, true);
    assert.ok(cutBody.eventsShown < n && cutBody.eventsShown === cutBody.events.length);
  });

  test("answers are cached within the graph cache's byte bound; a cached answer parses nothing", async t => {
    let parses = 0;
    const many = Array.from({ length: 6 }, (_, i) => chainView(G(10 + i, "C"), 200, 1, "x".repeat(200)));
    const fs = [viewFile("Content/BP_A.uasset", many.map((v, i) => ({ ...pinEvent(1, v.id), text: `e${i}` })), section(many))];
    const bound = 700 * 1024; // two answers of about 310 KB
    const s = published(t, { limits: { graphCacheBytes: bound }, hooks: { onParse: () => { parses++; } } }, fs);
    for (const v of many) assert.equal((await view(s, v.id)).statusCode, 200);
    assert.equal(parses, 6);
    assert.ok(s.service.stats().graphCacheBytes <= bound, `${s.service.stats().graphCacheBytes} bytes`);
    assert.ok(s.service.stats().graphCacheEntries < 6, "older answers were evicted");
    const last = many.at(-1)!.id;
    assert.equal((await view(s, last)).statusCode, 200);
    assert.equal(parses, 6, "the cached answer was served");
    assert.deepEqual([s.service.stats().active, s.service.stats().flights], [0, 0]);
  });

  test("a replaced report file is read again, never served from the cache", async t => {
    const s = published(t);
    assert.equal((await view(s)).statusCode, 200);
    const fs = files();
    await s.publishBytes(JSON.stringify(envelope(fs, { generation: gen(2), report: report(fs) })), KEY, gen(2));
    assert.deepEqual(errorOf(await view(s)), [409, "report_replaced", undefined]);
    assert.equal((await view(s, GRAPH, 0, gen(2))).statusCode, 200);
  });

  test("an unreadable stored file is report_invalid, never a crash", async t => {
    const s = setup(t);
    const dir = s.store.ensureDir(keyDirSegments(KEY));
    mkdirSync(join(dir, `${KEY.processorVersion}.json`));
    assert.equal(errorOf(await index(s))[1], "report_invalid");
  });
});
