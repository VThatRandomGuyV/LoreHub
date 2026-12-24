// Response budget, concurrency and cache: acceptance criteria 18 and 19 of
// docs/design/semantic-diff-integration.md. Synthetic reports only (report-fixtures.ts).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { ReportLookup } from "@lorehub/api-types";
import type { FileReport } from "@lorehub/core";
import type { ReportKey, StoredReport } from "@lorehub/report-store";
import { cutDisplay, projectReport } from "../src/report-projection.ts";
import { FAILURE_CODES, JOB_STATES } from "@lorehub/jobs";
import type { ReportProcessing } from "@lorehub/api-types";
import { MAX_PROGRESS_FILES } from "../src/processing/status.ts";
import { CACHE_ENTRY_OVERHEAD, PROCESSING_RESERVE_BYTES, ProjectionCache, REPORT_LIMITS, processingMember } from "../src/reports.ts";
import { KEY, available, diffed, envelope, event, everyOutcome, gen, outcome, report, rev, setup } from "./report-fixtures.ts";

const LIMITS = { maxResponseBytes: 4 * 1024 * 1024, maxEventsPerFile: 1000, maxDisplayChars: 2000 };

// ---------------------------------------------------------------- 18

/** Strings whose JSON or UTF-8 form is much larger than their length. */
const AWKWARD = ['"'.repeat(50), "\\".repeat(50), "\u0000\u0001\u001f".repeat(20), "\u{1f600}".repeat(20), "\ud800".repeat(20), "€".repeat(40), String.fromCharCode(0x2028, 0x2029), "plain"];

/** Every file's identity in the response must be exactly the stored one. */
function checkIdentity(stored: StoredReport, files: ReturnType<typeof available>["files"]) {
  assert.deepEqual(files.map(f => [f.path, f.previousPath, f.kind, f.contentChanged]), stored.report.files.map(f => [f.path, f.previousPath, f.kind, f.contentChanged]));
  files.forEach((f, i) => {
    const changes = (stored.report.files[i]!.processing.output?.result as { changes?: { graph?: { id: string } }[] } | undefined)?.changes;
    if (!changes) return;
    assert.equal(f.semantic!.eventCount, changes.length);
    assert.equal(f.semantic!.eventsShown, f.semantic!.events.length);
    assert.deepEqual(f.semantic!.graphIds, [...new Set(changes.flatMap(c => c.graph ? [c.graph.id] : []))]);
    f.semantic!.events.forEach((e, n) => assert.equal(e.graph?.id, changes[n]!.graph?.id));
  });
}

describe("criterion 18: response budget", () => {
  test("over the default 4 MiB: every file, path, count and graph id is kept; events and text are not", async t => {
    const s = setup(t);
    const files: FileReport[] = [];
    for (let i = 0; i < 12; i++) {
      files.push(diffed(`Content/${String(i).padStart(2, "0")}.uasset`, Array.from({ length: 1500 }, (_, n) =>
        event(n, { text: "t".repeat(300), name: AWKWARD[n % AWKWARD.length]!, graph: { id: `graph-${i}-${n % 7}`, name: "Same name" } }))));
    }
    const stored = envelope(files);
    await s.publish(stored);
    const r = await s.raw();
    const bytes = r.rawPayload.length;
    assert.ok(bytes <= LIMITS.maxResponseBytes && bytes > LIMITS.maxResponseBytes - 2048, `${bytes} bytes: within the budget, and using it`);
    const found = available(r.json() as ReportLookup);
    assert.equal(found.limited, true);
    checkIdentity(stored, found.files);
    assert.deepEqual([found.files[0]!.semantic!.eventCount, found.files[0]!.semantic!.eventsShown], [1500, 1000], "1,000 events per file");
    assert.equal(found.files.at(-1)!.semantic!.eventsShown, 0, "later files get no events");
    assert.equal(found.files.at(-1)!.semantic!.graphIds.length, 7, "but keep their graph ids");
    assert.ok(s.service.stats().cacheBytes <= REPORT_LIMITS.cacheBytes);
  });

  test("the serialized body never exceeds the budget, whatever the budget and the text (sweep)", () => {
    const files: FileReport[] = [];
    AWKWARD.forEach((text, i) => {
      const f = diffed(`Content/${i}-${"é€\u{1f600}".repeat(i)}.uasset`, AWKWARD.map((name, n) => event(n, { name, text: text + name, op: name.slice(0, 5), kind: text.slice(0, 5), graph: { id: name.slice(0, 120), name: text } })),
        i % 2 ? "ok" : "partial", { after: { class: text } });
      f.processing.output!.summary = AWKWARD;
      f.processing.output!.warnings = [text];
      files.push(f);
    });
    files.push(outcome("z/\u0007\"moved.uasset", "unchanged", { kind: "moved", previousPath: "z/\u0007old\".uasset" }));
    const stored = envelope(files, { report: report(files, { warnings: AWKWARD }) });
    const full = projectReport(stored, [], LIMITS)!;
    let shown = -1;
    let refused = 0;
    for (let budget = 500; budget < full.length + 2000; budget += 173) {
      const body = projectReport(stored, [], { ...LIMITS, maxResponseBytes: budget });
      if (!body) {
        refused++;
        assert.equal(shown, -1, "once the identity part fits, it fits every larger budget");
        continue;
      }
      assert.ok(body.length <= budget, `${body.length} > ${budget}`);
      const found = available(JSON.parse(body.toString("utf8")) as ReportLookup);
      checkIdentity(stored, found.files);
      const events = found.files.reduce((sum, f) => sum + (f.semantic?.eventsShown ?? 0), 0);
      assert.ok(events >= shown, "a larger budget never shows less");
      shown = events;
      assert.equal(found.limited, body.length < full.length);
    }
    assert.ok(refused > 0 && shown === AWKWARD.length * AWKWARD.length, "the sweep covers refusal, cutting and the full report");
  });

  test("identity alone over half the budget is too_large_to_show; exactly half is shown", async t => {
    const stored = envelope(Array.from({ length: 40 }, (_, i) => outcome(`Content/${String(i).padStart(3, "0")}/${"d".repeat(100)}`, "no_handler")));
    const identity = projectReport(stored, [], LIMITS)!.length; // no display text in it
    assert.ok(projectReport(stored, [], { ...LIMITS, maxResponseBytes: identity * 2 }));
    assert.equal(projectReport(stored, [], { ...LIMITS, maxResponseBytes: identity * 2 - 1 }), null);
    const s = setup(t, { limits: { maxResponseBytes: identity * 2 - 1 } });
    await s.publish(stored);
    const found = await s.lookup();
    assert.equal(found.state === "invalid" && found.reason, "too_large_to_show");
  });

  test("F092: changes the differ found but did not store are counted apart from stored and shown, under any budget", () => {
    // As the Niagara pilot file: 11,669 found, 1,000 stored (MAX_GENERIC_EVENTS), the rest counted.
    const stored = envelope([diffed("Niagara.uasset", Array.from({ length: 1000 }, (_, n) => event(n)), "partial", { omittedChanges: 10_669 })]);
    const counts = (budget: number, maxEventsPerFile = 1000) => {
      const body = projectReport(stored, [], { ...LIMITS, maxResponseBytes: budget, maxEventsPerFile })!;
      assert.ok(body.length <= budget);
      const s = available(JSON.parse(body.toString()) as ReportLookup).files[0]!.semantic!;
      return [s.eventCount, s.eventsNotStored, s.eventsShown];
    };
    assert.deepEqual(counts(LIMITS.maxResponseBytes), [1000, 10_669, 1000], "found = 11,669; stored = 1,000; shown = 1,000");
    assert.deepEqual(counts(LIMITS.maxResponseBytes, 300), [1000, 10_669, 300], "fewer shown: the other counts stay");
    // The count is identity: a budget too small for any event still carries it.
    const identity = projectReport(stored, [], { ...LIMITS, maxEventsPerFile: 0 })!.length;
    assert.deepEqual(counts(identity * 2, 1000)[1], 10_669);
    // A report from before the field (or a handler that stored everything) says 0.
    const plain = envelope([diffed("a.uasset", [event(1)])]);
    const s = available(JSON.parse(projectReport(plain, [], LIMITS)!.toString()) as ReportLookup).files[0]!.semantic!;
    assert.equal(s.eventsNotStored, 0);
  });

  test("what was not stored, by kind (version 14), is sent whole or not at all, and is paid for", () => {
    const omittedByKind = [{ op: "added", kind: "object", class: "L".repeat(3000), count: 180 }, { op: "changed", kind: "property", count: 9 }];
    const stored = envelope([diffed("Level.umap", [event(1)], "partial", { omittedChanges: 189, omittedByKind })]);
    const at = (budget: number) => {
      const body = projectReport(stored, [], { ...LIMITS, maxResponseBytes: budget })!;
      assert.ok(body.length <= budget, `${body.length} > ${budget}`);
      return available(JSON.parse(body.toString()) as ReportLookup).files[0]!.semantic!;
    };
    assert.deepEqual(at(LIMITS.maxResponseBytes).notStoredByKind, [{ op: "added", kind: "object", class: `${"L".repeat(1999)}…`, count: 180 }, { op: "changed", kind: "property", count: 9 }]);
    const identity = projectReport(stored, [], { ...LIMITS, maxEventsPerFile: 0 })!.length;
    for (let budget = identity; budget < identity + 3000; budget += 97) {
      const s = at(budget);
      assert.ok(s.notStoredByKind === undefined || s.notStoredByKind.length === 2);
      assert.equal(s.eventsNotStored, 189, "the count is identity");
    }
    const plain = envelope([diffed("Level.umap", [event(1)], "partial", { omittedChanges: 189 })]);
    assert.equal("notStoredByKind" in available(JSON.parse(projectReport(plain, [], LIMITS)!.toString()) as ReportLookup).files[0]!.semantic!, false, "an older report says only how many");
  });

  test("graph ids count as identity: many of them are refused rather than dropped", () => {
    const stored = envelope([diffed("a.uasset", Array.from({ length: 300 }, (_, n) => event(n, { graph: { id: `${n}`.padEnd(128, "g"), name: "G" } })))]);
    assert.equal(projectReport(stored, [], { ...LIMITS, maxResponseBytes: 64 * 1024 }), null);
    const body = projectReport(stored, [], { ...LIMITS, maxResponseBytes: 128 * 1024, maxEventsPerFile: 0 })!;
    const [f] = available(JSON.parse(body.toString()) as ReportLookup).files;
    assert.deepEqual([f!.semantic!.graphIds.length, f!.semantic!.eventCount, f!.semantic!.eventsShown], [300, 300, 0]);
  });

  test("display strings are cut at 2,000 characters; identity strings are not", async t => {
    const s = setup(t);
    const long = "x".repeat(5000), cut = `${"x".repeat(1999)}…`;
    const path = `Content/${"p".repeat(3000)}.uasset`;
    const f = diffed(path, [event(1, { op: long, kind: long, name: long, text: long, graph: { id: "g".repeat(128), name: long } })], "ok", { after: { class: long } });
    f.processing.output!.summary = [long];
    f.processing.output!.warnings = [long];
    await s.publish(envelope([f], { report: report([f], { warnings: [long] }) }));
    const found = available(await s.lookup());
    const semantic = found.files[0]!.semantic!;
    assert.deepEqual([found.limited, found.warnings, semantic.summary, semantic.warnings, semantic.assetClass], [true, [cut], [cut], [cut], cut]);
    assert.deepEqual(semantic.events, [{ op: cut, kind: cut, name: cut, graph: { id: "g".repeat(128), name: cut }, text: cut }]);
    assert.equal(found.files[0]!.path, path);

    assert.equal(cutDisplay("x".repeat(2000), 2000).length, 2000, "exactly 2,000 is not cut");
    const emoji = cutDisplay("x".repeat(1998) + "\u{1f600}".repeat(5), 2000);
    assert.equal(emoji, `${"x".repeat(1998)}…`, "a surrogate pair is not split");
  });

  test("the 1,000 per file limit also holds for summary and warning lines", async t => {
    const s = setup(t);
    const f = diffed("a.uasset", [event(1)]);
    f.processing.output!.summary = Array.from({ length: 1001 }, (_, i) => `s${i}`);
    f.processing.output!.warnings = Array.from({ length: 1001 }, (_, i) => `w${i}`);
    await s.publish(envelope([f]));
    const found = available(await s.lookup());
    assert.deepEqual([found.limited, found.files[0]!.semantic!.summary.length, found.files[0]!.semantic!.warnings.length, found.files[0]!.semantic!.eventsShown], [true, 1000, 1000, 1]);
  });

  test("a malformed file takes part in the budget with its identity only", () => {
    const files = everyOutcome();
    const body = projectReport(envelope(files), ["Content/b.uasset"], LIMITS)!;
    const found = available(JSON.parse(body.toString()) as ReportLookup);
    assert.deepEqual([found.files.length, found.files[1]!.code, found.files[1]!.semantic, found.limited], [files.length, "malformed_output", null, false]);
  });
});

// ---------------------------------------------------------------- 19

/** Holds every read in `beforeRead` until released. */
function gate() {
  let open = false;
  const held: (() => void)[] = [];
  return {
    beforeRead: () => (open ? undefined : new Promise<void>(r => { held.push(r); })),
    releaseOne: () => held.shift()?.(),
    releaseAll: () => { open = true; for (const r of held.splice(0)) r(); },
  };
}
const keyFor = (n: number): ReportKey => ({ ...KEY, revision: rev(n) });

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise(r => setTimeout(r, 2));
  assert.ok(condition(), what);
}

describe("criterion 19: concurrency, single flight and cache", () => {
  test("one read active and four waiting across keys; the next key is busy; waiting lookups then succeed", async t => {
    const g = gate();
    let parses = 0, parsing = 0;
    const s = setup(t, { hooks: { beforeRead: async () => { parsing++; assert.equal(parsing, 1, "one at a time"); await g.beforeRead(); parsing--; }, onParse: () => { parses++; } } });
    s.defer(() => g.releaseAll());
    for (let n = 0; n < 6; n++) await s.publish(envelope(undefined, { key: keyFor(n) }), keyFor(n));
    const running = [0, 1, 2, 3, 4].map(n => s.lookup(rev(n)));
    await until(() => s.service.stats().waiting === 4, "four wait");
    assert.deepEqual([s.service.stats().active, s.service.stats().flights], [1, 5]);

    const busy = await s.raw(rev(5));
    assert.deepEqual([busy.statusCode, busy.json().error.code, busy.headers["retry-after"], busy.headers["cache-control"]], [503, "busy", "1", "no-store"]);
    assert.equal(s.service.stats().flights, 5, "a refused lookup leaves nothing behind");

    const joined = s.lookup(rev(4)); // the same key as a waiting one: joins it, needs no slot
    g.releaseAll();
    assert.deepEqual((await Promise.all([...running, joined])).map(l => l.state), Array(6).fill("available"));
    assert.equal(parses, 5);
    assert.equal((await s.lookup(rev(5))).state, "available", "free again");
    assert.deepEqual([s.service.stats().active, s.service.stats().waiting, s.service.stats().flights], [0, 0, 0]);
  });

  test("a missing or cached report needs no read slot", async t => {
    const g = gate();
    const s = setup(t, { limits: { maxQueuedReads: 0 }, hooks: { beforeRead: key => (key.revision === rev(1) ? g.beforeRead() : undefined) } });
    s.defer(() => g.releaseAll());
    await s.publish(envelope());
    await s.publish(envelope(undefined, { key: keyFor(1) }), keyFor(1));
    await s.lookup();
    const held = s.lookup(rev(1));
    await until(() => s.service.stats().active === 1, "the slot is taken");
    assert.equal((await s.lookup()).state, "available");
    assert.equal((await s.lookup(rev(2))).state, "missing");
    g.releaseAll();
    await held;
  });

  test("lookups of the same key share one read and parse; later ones use the cache", async t => {
    const g = gate();
    let parses = 0;
    const s = setup(t, { hooks: { beforeRead: g.beforeRead, onParse: () => { parses++; } } });
    s.defer(() => g.releaseAll());
    await s.publish(envelope());
    const many = Array.from({ length: 20 }, () => s.lookup());
    await until(() => s.listing.calls === 20 && s.service.stats().active === 1, "all have started");
    g.releaseAll();
    const all = await Promise.all(many);
    assert.ok(all.every(l => l.state === "available"));
    await s.lookup();
    assert.equal(parses, 1);
  });

  test("a replaced report is never served from the cache, not even with the same size and time", async t => {
    const s = setup(t);
    await s.publish(envelope(undefined, { generation: gen(1) }));
    assert.equal(available(await s.lookup()).generation, gen(1));
    const path = s.store.reportPath(KEY);
    const { atime, mtime } = statSync(path);
    await s.publish(envelope(undefined, { generation: gen(2) }));
    utimesSync(path, atime, mtime);
    assert.equal(available(await s.lookup()).generation, gen(2), "a new file");

    // Rewritten in place: the same inode, only the modification time differs.
    writeFileSync(path, JSON.stringify(envelope(undefined, { generation: gen(3) })));
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    assert.equal(available(await s.lookup()).generation, gen(3));
    assert.equal(s.service.stats().cacheEntries, 1, "one entry per key");

    rmSync(path);
    assert.equal((await s.lookup()).state, "missing");
    assert.equal(s.service.stats().cacheEntries, 0, "a removed report leaves the cache");
  });

  test("a lookup that starts after a replacement doesn't join the read of the old report", async t => {
    const g = gate();
    const s = setup(t, { hooks: { onParse: () => {}, beforeRead: g.beforeRead } });
    s.defer(() => g.releaseAll());
    await s.publish(envelope(undefined, { generation: gen(1) }));
    const before = s.lookup();
    await until(() => s.service.stats().active === 1, "reading");
    await s.publish(envelope(undefined, { generation: gen(2) }));
    const after = s.lookup();
    await until(() => s.service.stats().flights === 2, "its own read");
    g.releaseAll();
    await before;
    assert.equal(available(await after).generation, gen(2));
  });

  test("replaced while its old content is being parsed: the old result is not cached as the new file", async t => {
    let replace: (() => void) | null = null;
    const s = setup(t, { hooks: { onParse: () => { replace?.(); replace = null; } } });
    await s.publish(envelope(undefined, { generation: gen(1) }));
    const path = s.store.reportPath(KEY);
    replace = () => {
      writeFileSync(`${path}.new`, JSON.stringify(envelope(undefined, { generation: gen(2) })));
      renameSync(`${path}.new`, path);
    };
    assert.equal(available(await s.lookup()).generation, gen(1), "started before the replacement");
    assert.equal(available(await s.lookup()).generation, gen(2));
  });

  test("the cache never exceeds its byte budget and drops the least recently used", async t => {
    const size = Buffer.byteLength(JSON.stringify(await (async () => { const s = setup(t); await s.publish(envelope()); return s.lookup(); })()));
    const budget = 3 * (size + CACHE_ENTRY_OVERHEAD + 600);
    let parses = 0;
    const s = setup(t, { limits: { cacheBytes: budget }, hooks: { onParse: () => { parses++; } } });
    for (let n = 0; n < 8; n++) await s.publish(envelope(undefined, { key: keyFor(n) }), keyFor(n));
    for (let n = 0; n < 8; n++) {
      await s.lookup(rev(n));
      const { cacheBytes, cacheEntries } = s.service.stats();
      assert.ok(cacheBytes <= budget && cacheEntries <= 3, `${cacheBytes} bytes in ${cacheEntries} entries`);
    }
    assert.equal(s.service.stats().cacheEntries, 3);
    assert.equal(parses, 8);
    await s.lookup(rev(5)); // now the most recently used of 5, 6, 7
    await s.lookup(rev(0)); // pushes out 6
    parses = 0;
    for (const n of [5, 7, 0]) await s.lookup(rev(n));
    assert.equal(parses, 0);
    await s.lookup(rev(6));
    assert.equal(parses, 1);

    const none = setup(t, { limits: { cacheBytes: 0 } });
    await none.publish(envelope());
    assert.equal((await none.lookup()).state, "available");
    assert.deepEqual([none.service.stats().cacheBytes, none.service.stats().cacheEntries], [0, 0]);
  });

  test("cache accounting: bytes are exact after any sequence, and small entries are bounded too", () => {
    const cache = new ProjectionCache(10_000);
    let x = 1;
    const next = (n: number) => (x = (x * 48271) % 2147483647) % n; // deterministic
    for (let i = 0; i < 5000; i++) {
      const key = `k${next(40)}`, identity = `i${next(3)}`;
      if (next(3) === 0) cache.delete(key);
      else if (next(2) === 0) cache.get(key, identity);
      else cache.set(key, identity, Buffer.alloc(next(12_000)));
      assert.ok(cache.bytes >= 0 && cache.bytes <= 10_000);
      assert.ok(cache.size <= 10_000 / CACHE_ENTRY_OVERHEAD);
      assert.equal(cache.size === 0, cache.bytes === 0);
    }
  });
});

// ---------------------------------------------------------------- stage 5, F064

describe("F064: the response budget holds with the job's `processing` added", () => {
  const longest = <T extends string>(values: readonly T[]) => values.reduce((a, b) => (b.length > a.length ? b : a));
  /** The largest `processing` the API can send: every count a 16-digit safe integer, the longest state and code, progress at its limits. */
  const WORST: ReportProcessing = {
    state: longest(JOB_STATES), replacing: false, cancelRequested: false,
    claims: Number.MAX_SAFE_INTEGER, failures: Number.MAX_SAFE_INTEGER, maxAttempts: Number.MAX_SAFE_INTEGER, retryAt: Number.MAX_SAFE_INTEGER,
    code: longest(Object.keys(FAILURE_CODES) as Array<keyof typeof FAILURE_CODES>),
    progress: { phase: "comparing", filesDone: MAX_PROGRESS_FILES, filesTotal: MAX_PROGRESS_FILES },
  };

  test("the largest `processing` member fits its reserve", () => {
    const bytes = processingMember(WORST).length;
    assert.ok(bytes <= PROCESSING_RESERVE_BYTES, `${bytes} bytes`);
    assert.ok(bytes > 250, `${bytes} bytes: the worst case is really built`);
  });

  /** A report much larger than any budget below: `files` files of 1,500 long events each. */
  const big = (files = 12) => envelope(Array.from({ length: files }, (_, i) =>
    diffed(`Content/${String(i).padStart(2, "0")}.uasset`, Array.from({ length: 1500 }, (_, n) => event(n, { text: "t".repeat(300), name: AWKWARD[n % AWKWARD.length]! })))));

  for (const maxResponseBytes of [4096, 64 * 1024, REPORT_LIMITS.maxResponseBytes]) {
    test(`at maxResponseBytes ${maxResponseBytes}: every job state fits, from one cached projection`, async t => {
      let job: ReportProcessing | null = null;
      let parses = 0;
      const s = setup(t, { limits: { maxResponseBytes, maxEventsPerFile: 1000 }, processing: () => job, hooks: { onParse: () => { parses++; } } });
      await s.publish(big(maxResponseBytes < 8192 ? 2 : 12)); // at the smallest limit, few enough files to show
      const bodies: Buffer[] = [];
      for (const next of [null, WORST, { ...WORST, state: "queued", progress: null, code: null } as ReportProcessing, WORST]) {
        job = next;
        const r = await s.raw();
        assert.equal(r.statusCode, 200);
        assert.ok(r.rawPayload.length <= maxResponseBytes, `${r.rawPayload.length} bytes > ${maxResponseBytes}`);
        const lookup = r.json() as ReportLookup & { processing?: ReportProcessing };
        assert.equal(lookup.state, "available");
        assert.deepEqual(lookup.processing, next ?? undefined);
        bodies.push(r.rawPayload);
      }
      assert.equal(parses, 1, "one projection, cached, for every job state");
      // The projection uses its budget: within the reserve and 2 KiB of the limit with the largest member.
      assert.ok(bodies[1]!.length > maxResponseBytes - PROCESSING_RESERVE_BYTES - 2048, `${bodies[1]!.length} bytes`);
      // The report part is the same bytes whatever the job.
      const reportPart = (b: Buffer) => JSON.stringify({ ...JSON.parse(b.toString("utf8")), processing: undefined });
      assert.equal(new Set(bodies.map(reportPart)).size, 1);
    });
  }

  test("without processing, the whole budget is the report's, as before", async t => {
    const s = setup(t, { limits: { maxResponseBytes: 64 * 1024 } });
    await s.publish(big());
    const bytes = (await s.raw()).rawPayload.length;
    assert.ok(bytes <= 64 * 1024 && bytes > 64 * 1024 - 2048, `${bytes} bytes`);
  });
});
