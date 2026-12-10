// Unusable reports and malformed handler output: acceptance criteria 16 and 17 of
// docs/design/semantic-diff-integration.md. Synthetic reports only (report-fixtures.ts).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InvalidReason, ReportLookup } from "@lorehub/api-types";
import type { FileReport } from "@lorehub/core";
import { keyDirSegments, validateStoredReport, PROCESSOR_VERSION } from "@lorehub/report-store";
import {
  BASE, ID, KEY, OTHER_ID, POSIX, REV, available, diffed, envelope, event, everyOutcome, gen, linkDir, outcome, output, report, rev, setup,
} from "./report-fixtures.ts";

type Any = Record<string, any>;

/** The lookup must be invalid for `reason`, and nothing may be cached. */
async function expectInvalid(s: ReturnType<typeof setup>, reason: InvalidReason, label: string = reason) {
  assert.deepEqual(await s.lookup(), { state: "invalid", repositoryId: ID, revision: REV, reason }, label);
  assert.equal(s.service.stats().cacheEntries, 0, `${label}: nothing is cached`);
}

// ---------------------------------------------------------------- 16

describe("criterion 16: every InvalidReason", () => {
  test("too_large: one byte over the limit, and never parsed", async t => {
    const bytes = Buffer.from(JSON.stringify(envelope()));
    let parsed = 0;
    const s = setup(t, { limits: { maxStoredBytes: bytes.length - 1 }, hooks: { onParse: () => { parsed++; } } });
    await s.publishBytes(bytes);
    await expectInvalid(s, "too_large");
    assert.equal(parsed, 0);
    const exact = setup(t, { limits: { maxStoredBytes: bytes.length } });
    await exact.publishBytes(bytes);
    assert.equal((await exact.lookup()).state, "available");
  });

  test("not_regular_file: a directory where the report should be", async t => {
    const s = setup(t);
    mkdirSync(join(s.store.ensureDir(keyDirSegments(KEY)), `${PROCESSOR_VERSION}.json`));
    await expectInvalid(s, "not_regular_file");
  });

  test("store_link: the report is a link", async t => {
    const s = setup(t);
    const dir = s.store.ensureDir(keyDirSegments(KEY));
    mkdirSync(join(s.dir, "target"));
    linkDir(join(s.dir, "target"), join(dir, `${PROCESSOR_VERSION}.json`));
    await expectInvalid(s, "store_link");
  });

  test("store_link (POSIX): the report is a symbolic link to a valid report", { skip: !POSIX && "creating file symlinks needs privileges on Windows" }, async t => {
    const s = setup(t);
    writeFileSync(join(s.dir, "target.json"), JSON.stringify(envelope()));
    symlinkSync(join(s.dir, "target.json"), join(s.store.ensureDir(keyDirSegments(KEY)), `${PROCESSOR_VERSION}.json`));
    await expectInvalid(s, "store_link");
  });

  test("store_link: a link or junction at each directory level, the root included", async t => {
    for (const level of [0, 1, 2, 3]) {
      const s = setup(t);
      await s.publish(envelope());
      assert.equal((await s.lookup()).state, "available");
      const path = join(s.store.root, ...keyDirSegments(KEY).slice(0, level));
      renameSync(path, join(s.dir, "moved"));
      linkDir(join(s.dir, "moved"), path);
      await expectInvalid(s, "store_link", `level ${level}: not even from the cache`);
    }
    const first = setup(t, { noStore: true });
    mkdirSync(join(first.dir, "real"));
    linkDir(join(first.dir, "real"), first.reportsDir);
    await expectInvalid(first, "store_link", "a root that is a link when first opened");
  });

  test("store_untrusted: a file where a directory should be", async t => {
    const s = setup(t);
    writeFileSync(join(s.store.root, KEY.server), "");
    await expectInvalid(s, "store_untrusted");
  });

  test("store_untrusted (POSIX): a group- or world-writable directory", { skip: !POSIX && "POSIX permission bits only" }, async t => {
    const s = setup(t);
    await s.publish(envelope());
    chmodSync(join(s.store.root, KEY.server), 0o770);
    await expectInvalid(s, "store_untrusted");
    chmodSync(join(s.store.root, KEY.server), 0o700);
    chmodSync(s.store.root, 0o777);
    await expectInvalid(s, "store_untrusted", "root");
  });

  test("changed_while_reading: the file grows or shrinks during the read", async t => {
    for (const change of [(p: string) => appendFileSync(p, "x"), (p: string) => writeFileSync(p, "{}")]) {
      const s = setup(t, { hooks: { beforeContent: change } });
      await s.publish(envelope());
      await expectInvalid(s, "changed_while_reading");
    }
  });

  test("changed_while_reading: replaced between lstat and open twice; replaced once, the new file is read", async t => {
    for (const [times, expected] of [[Infinity, "changed_while_reading"], [1, "available"]] as const) {
      let replaced = 0;
      let path = "";
      const s = setup(t, {
        hooks: {
          afterLstat: () => {
            if (replaced >= times) return;
            replaced++;
            writeFileSync(`${path}.new`, JSON.stringify(envelope(undefined, { generation: gen(100 + replaced) })));
            renameSync(`${path}.new`, path);
          },
        },
      });
      await s.publish(envelope());
      path = s.store.reportPath(KEY);
      if (expected === "available") assert.equal(available(await s.lookup()).generation, gen(101));
      else await expectInvalid(s, expected);
    }
  });

  test("unreadable: a filesystem error (simulated)", async t => {
    const s = setup(t, { hooks: { afterLstat: () => { throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); } } });
    await s.publish(envelope());
    await expectInvalid(s, "unreadable");
  });

  test("unreadable (POSIX, not root): no permission to read the file", { skip: (!POSIX || process.getuid?.() === 0) && "needs POSIX and a normal user" }, async t => {
    const s = setup(t);
    await s.publish(envelope());
    chmodSync(s.store.reportPath(KEY), 0);
    await expectInvalid(s, "unreadable");
  });

  test("malformed_json: not JSON, truncated, empty, invalid UTF-8, or a byte order mark", async t => {
    const good = JSON.stringify(envelope());
    const cases: [string, Buffer][] = [
      ["not JSON", Buffer.from("not json")], ["truncated", Buffer.from(good.slice(0, -1))], ["empty", Buffer.alloc(0)],
      ["invalid UTF-8", Buffer.from(good.replace("Docs/n.txt", "Docs/né.txt"), "latin1")],
      ["byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(good)])],
    ];
    const s = setup(t);
    for (const [label, bytes] of cases) {
      await s.publishBytes(bytes);
      await expectInvalid(s, "malformed_json", label);
    }
  });

  test("deeply nested JSON is refused, and the server goes on", async t => {
    const s = setup(t);
    await s.publishBytes("[".repeat(1_000_000));
    assert.equal((await s.lookup()).state, "invalid");
    await s.publishBytes("[".repeat(200_000) + "]".repeat(200_000));
    assert.equal((await s.lookup()).state, "invalid");
    const nested = JSON.stringify(envelope([diffed("a.uasset", [event(1, { before: "NEST" })])])).replace('"NEST"', "[".repeat(100_000) + "]".repeat(100_000));
    await s.publishBytes(nested);
    assert.ok(["available", "invalid"].includes((await s.lookup()).state));
    await s.publish(envelope());
    assert.equal((await s.lookup()).state, "available");
  });

  test("schema, key, baseline and status", async t => {
    const s = setup(t);
    const inner = (change: (r: Any) => void) => {
      const e = structuredClone(envelope()) as unknown as Any;
      change(e.report);
      return e;
    };
    const cases: [InvalidReason, string, unknown][] = [
      ["wrong_schema", "null", null], ["wrong_schema", "a list", []],
      ["wrong_schema", "envelope schema", { ...envelope(), schema: "lorehub.stored-report/v2" }],
      ["wrong_schema", "report schema", inner(r => { r.schema = "lorehub.commit-report/v2"; })],
      ["wrong_schema", "generation", { ...envelope(), generation: "G".repeat(32) }],
      ["wrong_schema", "limits", { ...envelope(), limits: { maxHandledFiles: -1 } }],
      ["wrong_schema", "processor", { ...envelope(), processor: { version: PROCESSOR_VERSION, handlers: "uasset-diff", client: "x" } }],
      ["wrong_schema", "generatedAt", { ...envelope(), generatedAt: "now" }],
      ["wrong_schema", "source", inner(r => { r.source = {}; })],
      ["wrong_schema", "files", inner(r => { r.files = {}; })],
      ["wrong_schema", "warnings", inner(r => { r.warnings = [1]; })],
      ["key_mismatch", "stored key", { ...envelope(), key: { ...KEY, revision: rev(1) } }],
      ["key_mismatch", "extra key field", { ...envelope(), key: { ...KEY, extra: "x" } }],
      ["key_mismatch", "processor version", { ...envelope(), processor: { version: "1", handlers: [], client: "" } }],
      ["key_mismatch", "repository id", inner(r => { r.repository.id = OTHER_ID; })],
      ["key_mismatch", "revision id", inner(r => { r.revision.id = rev(1); })],
      ["baseline_mismatch", "base is not the first parent", inner(r => { r.revision.base = rev(1); })],
      ["baseline_mismatch", "base without parents", inner(r => { r.revision.parents = []; })],
      ["baseline_mismatch", "three parents", inner(r => { r.revision.parents = [BASE, rev(1), rev(2)]; })],
      ["baseline_mismatch", "short parent", inner(r => { r.revision.parents = ["abc"]; r.revision.base = "abc"; })],
      ["status_not_storable", "status error", inner(r => { r.status = "error"; r.files = []; })],
      ["status_not_storable", "no status", inner(r => { delete r.status; })],
      ["inconsistent_entries", "status ok with an error file", inner(r => { r.status = "ok"; })],
    ];
    for (const [reason, label, value] of cases) {
      await s.publish(value);
      await expectInvalid(s, reason, `${reason}: ${label}`);
    }
  });

  test("F030: a status of any type is status_not_storable, also one that can't be converted to text", async t => {
    const s = setup(t);
    const statuses: unknown[] = [JSON.parse('{"toString":null,"valueOf":null}'), JSON.parse('{"__proto__":null}'), {}, [], [["ok"]], null, true, 1, "", "OK", "error", "x".repeat(100_000)];
    for (const status of statuses) {
      const stored = envelope() as unknown as Any;
      stored.report.status = status;
      await s.publish(stored);
      const label = JSON.stringify(status).slice(0, 60);
      const r = await s.raw();
      assert.equal(r.statusCode, 200, label);
      assert.deepEqual(r.json(), { state: "invalid", repositoryId: ID, revision: REV, reason: "status_not_storable" }, label);
    }
    assert.ok(s.logs.every(l => l.length < 1000), "the stored value is not copied to the log");
    await s.publish(envelope());
    assert.equal((await s.lookup()).state, "available", "the read slot is free");
  });

  test("too_large_to_show (more in report-budget.test.ts)", async t => {
    const s = setup(t, { limits: { maxResponseBytes: 4096 } });
    await s.publish(envelope([outcome(`a/${"x".repeat(2100)}`, "no_handler")]));
    await expectInvalid(s, "too_large_to_show");
  });
});

// ---------------------------------------------------------------- 17

describe("criterion 17: incoherent entries and malformed handler output", () => {
  const withFile = (path: string, change: (f: Any) => void): FileReport[] => {
    const files = everyOutcome();
    change(files.find(f => f.path === path)!);
    return files;
  };
  const b = "Content/b.uasset";

  test("inconsistent_entries makes the whole report invalid", async t => {
    const s = setup(t);
    const long = `z/${"é".repeat(2048)}`; // 4,098 bytes, 2,050 characters
    const cases: [string, FileReport[]][] = [
      ["duplicate key", [...everyOutcome(), outcome("Docs/n.txt", "no_handler")]],
      ["duplicate path, another kind", [...everyOutcome(), outcome("Docs/n.txt", "unchanged", { kind: "moved", previousPath: "x" })]],
      ["two removed entries with one path", [outcome("a", "removed"), outcome("a", "removed")]],
      ["not sorted", [outcome("b", "no_handler"), outcome("a", "no_handler")]],
      ["added with previousPath", withFile("Content/a.uasset", f => { f.previousPath = "x"; })],
      ["added with contentChanged false", withFile("Content/a.uasset", f => { f.contentChanged = false; })],
      ["moved without previousPath", withFile("Content/m.uasset", f => { delete f.previousPath; })],
      ["moved onto itself", withFile("Content/m.uasset", f => { f.previousPath = f.path; f.before.path = f.path; })],
      ["skipped with contentChanged on modified", withFile("Docs/n.txt", f => { f.processing = { status: "skipped", code: "unchanged" }; })],
      ["contentChanged is not a boolean", withFile(b, f => { f.contentChanged = 1; })],
      ["diffed without a handler", withFile(b, f => { delete f.processing.handler; })],
      ["diffed without output", withFile(b, f => { delete f.processing.output; })],
      ["diffed with an error output", withFile(b, f => { f.processing.output = output("error"); })],
      ["unknown code", withFile("Content/l.uasset", f => { f.processing.code = "nope"; })],
      ["an API-only code", withFile("Content/l.uasset", f => { f.processing.code = "malformed_output"; })],
      ["a prototype name as code", withFile("Content/l.uasset", f => { f.processing.code = "constructor"; })],
      ["a prototype name as kind", withFile(b, f => { f.kind = "toString"; })],
      ["no code", withFile("Content/l.uasset", f => { delete f.processing.code; })],
      ["path with ..", withFile("Docs/n.txt", f => { f.path = "Docs/../n.txt"; f.before.path = f.after.path = f.path; })],
      ["absolute path", [outcome("/etc/passwd", "no_handler")]],
      ["backslash path", [outcome("a\\b", "no_handler")]],
      ["over-long path", [outcome(long, "no_handler")]],
      ["over-long previous path", [outcome("z", "unchanged", { kind: "moved", previousPath: long })]],
      ["side of another path", withFile(b, f => { f.after.path = "other"; })],
      ["missing side", withFile(b, f => { delete f.before; })],
      ["not an object", [null as unknown as FileReport]],
    ];
    for (const [label, files] of cases) {
      const stored = envelope([]);
      stored.report = report([], { files, status: "partial", repository: { id: ID }, revision: { id: REV, parents: [BASE], base: BASE } });
      await s.publish(stored);
      await expectInvalid(s, "inconsistent_entries", label);
    }
  });

  test("a removed file may share its path with another entry; only that entry is downgraded", async t => {
    const s = setup(t);
    await s.publish(envelope([diffed("a.uasset", [{ op: 1 }]), outcome("a.uasset", "removed")]));
    assert.deepEqual(available(await s.lookup()).files.map(f => [f.kind, f.processing, f.code]), [["modified", "error", "malformed_output"], ["removed", "skipped", "removed"]]);
  });

  test("malformed handler output downgrades only that file, also when the stored status is ok", async t => {
    const s = setup(t);
    const changed = (change: (o: Any) => void) => {
      const f = diffed("b.uasset", [event(1)]);
      change(f.processing.output as unknown as Any);
      return f;
    };
    const result = (change: (r: Any) => void) => changed(o => change(o.result));
    const cases: [string, FileReport][] = [
      ["changes is not a list", result(r => { r.changes = {}; })],
      ["an event is null", result(r => { r.changes = [null]; })],
      ["an event without op", result(r => { delete r.changes[0].op; })],
      ["an event with a numeric kind", result(r => { r.changes[0].kind = 1; })],
      ["an event without name", result(r => { delete r.changes[0].name; })],
      ["an event without text", result(r => { delete r.changes[0].text; })],
      ["a graph without id", result(r => { r.changes[0].graph = { name: "g" }; })],
      ["a graph id over 128 characters", result(r => { r.changes[0].graph = { id: "g".repeat(129), name: "g" }; })],
      ["a null graph", result(r => { r.changes[0].graph = null; })],
      ["a graph without name", result(r => { r.changes[0].graph = { id: "g" }; })],
      ["result status differs", result(r => { r.status = "partial"; })],
      ["identical is not a boolean", result(r => { r.identical = "no"; })],
      ["class is not a string", result(r => { r.after = { class: {} }; })],
      ["no result", changed(o => { delete o.result; })],
      ["summary is not a list", changed(o => { o.summary = "x"; })],
      ["warnings hold a number", changed(o => { o.warnings = [1]; })],
    ];
    for (const [label, file] of cases) {
      const stored = envelope([diffed("a.uasset", [event(1)]), file, diffed("c.uasset", [event(2)])]);
      assert.equal(stored.report.status, "ok");
      await s.publish(stored);
      const found = available(await s.lookup());
      assert.equal(found.status, "partial", label);
      assert.deepEqual(found.files[1], { path: "b.uasset", kind: "modified", contentChanged: true, processing: "error", code: "malformed_output", handler: "uasset-diff", semantic: null }, label);
      assert.deepEqual([found.files[0]!.semantic?.eventCount, found.files[2]!.semantic?.eventCount], [1, 1], `${label}: the other files are kept`);
      assert.deepEqual(found.coverage, { diffed: 2, partial: 0, skipped: 0, unsupported: 0, error: 1, limited: 0 }, label);
    }
  });

  test("malformed godot-diff and unity-diff results become malformed_output the same way", async t => {
    const s = setup(t);
    const neutral = (handler: string, result: unknown, summary = ["line"]): FileReport => {
      const f = diffed("b.tscn", []);
      f.processing = { status: "diffed", handler, output: { status: "ok", summary, warnings: [], result } };
      return f;
    };
    for (const handler of ["godot-diff", "unity-diff"]) {
      const cases: [string, FileReport][] = [
        ["no result", neutral(handler, undefined)],
        ["changes is not a list", neutral(handler, { changes: "x", identical: false })],
        ["a change is not an object", neutral(handler, { changes: [1], identical: false })],
        ["more changes than summary lines", neutral(handler, { changes: [{}, {}], identical: false })],
        ["identical not said", neutral(handler, { changes: [{}] })],
        ["class is not a string", neutral(handler, { changes: [], identical: true, after: { class: [] } })],
      ];
      for (const [label, file] of cases) {
        await s.publish(envelope([diffed("a.uasset", [event(1)]), file]));
        const found = available(await s.lookup());
        assert.equal(found.status, "partial", `${handler}: ${label}`);
        assert.deepEqual(found.files[1], { path: "b.tscn", kind: "modified", contentChanged: true, processing: "error", code: "malformed_output", handler, semantic: null }, `${handler}: ${label}`);
        assert.equal(found.files[0]!.semantic?.eventCount, 1, `${handler}: ${label}: the other file is kept`);
      }
    }
  });

  test("F107: identical bytes with listed changes is malformed_output for godot-diff and unity-diff, ok or partial; other files are kept", async t => {
    const s = setup(t);
    const file = (path: string, handler: string, status: "ok" | "partial", identical: boolean): FileReport => {
      const f = diffed(path, []);
      f.processing = { status: "diffed", handler, output: { status, summary: ["Player: speed changed"], warnings: [], result: { changes: [{ node: "Player" }], identical } } };
      return f;
    };
    for (const handler of ["godot-diff", "unity-diff"]) {
      for (const status of ["ok", "partial"] as const) {
        const label = `${handler} ${status}`;
        await s.publish(envelope([diffed("a.uasset", [event(1)]), file("b.tscn", handler, status, true), file("c.tscn", handler, "ok", false)]));
        const found = available(await s.lookup());
        assert.equal(found.status, "partial", label);
        assert.deepEqual(found.files[1], { path: "b.tscn", kind: "modified", contentChanged: true, processing: "error", code: "malformed_output", handler, semantic: null }, label);
        assert.equal(found.files[0]!.semantic?.eventCount, 1, `${label}: the Unreal file is kept`);
        assert.deepEqual([found.files[2]!.processing, found.files[2]!.semantic?.eventCount, found.files[2]!.semantic?.identical], ["diffed", 1, false], `${label}: the other file of this handler is kept`);
        assert.deepEqual(found.coverage, { diffed: 2, partial: 0, skipped: 0, unsupported: 0, error: 1, limited: 0 }, label);
      }
    }
  });

  test("coverage is counted after the downgrade and adds up to the number of files", async t => {
    const s = setup(t);
    const files = everyOutcome();
    (files[2]!.processing.output!.result as Any).changes = "broken"; // was partial
    (files[9]!.processing.output!.result as Any).status = "ok"; // was handler_unsupported
    await s.publish(envelope(files));
    const found = available(await s.lookup());
    assert.deepEqual(found.coverage, { diffed: 1, partial: 0, skipped: 3, unsupported: 1, error: 7, limited: 2 });
    assert.equal(Object.values(found.coverage).reduce((a, n) => a + n), found.files.length);
  });

  test("the generator's validation is not weakened: it still refuses these", () => {
    const stored = envelope([diffed("b.uasset", [{ op: 1 }])]);
    assert.equal(stored.report.status, "ok");
    assert.deepEqual(validateStoredReport(stored, KEY), { ok: false, reason: "inconsistent_entries", detail: "status ok with an error, partial or malformed file" });
    assert.equal(validateStoredReport(stored, KEY, { malformedOutput: "refuse" }).ok, false);
    assert.deepEqual(validateStoredReport(stored, KEY, { malformedOutput: "list" }), { ok: true, malformed: ["b.uasset"] });
    const wrong = envelope([outcome("a", "read_failed")]);
    wrong.report.status = "ok";
    assert.equal(validateStoredReport(wrong, KEY, { malformedOutput: "list" }).ok, false, "a real error file still needs partial");
  });

  test("F031: handler_error summaries are strings whatever the handler is called", async t => {
    const s = setup(t);
    const generic = "The file could not be read by its handler.";
    const handlers: [string, string][] = [
      ["uasset-diff", "The file could not be read as a supported Unreal package"],
      ["some-other-handler", generic], ["", generic], ["__proto__", generic], ["constructor", generic], ["toString", generic],
      ["hasOwnProperty", generic], ["valueOf", generic],
    ];
    for (const [handler, summary] of handlers) {
      const file = outcome("a.uasset", "handler_error");
      file.processing.handler = handler;
      await s.publish(envelope([file]));
      const r = await s.raw();
      assert.equal(r.statusCode, 200, handler);
      const [f] = available(r.json()).files;
      assert.deepEqual([f!.handler, f!.semantic!.summary, f!.semantic!.warnings], [handler, [summary], []], handler);
    }
  });

  test("no value anywhere in a stored report causes an error response", async t => {
    const s = setup(t);
    await s.publish(envelope());
    const hostile = [
      '{"toString":null,"valueOf":null}', '{"length":1e9}', "[]", "[null]", "null", "true", "-1", "1e308", '"__proto__"', '"constructor"', '"toString"', '""',
      '{"__proto__":{"status":"ok"},"constructor":null,"hasOwnProperty":1}',
    ];
    const good = envelope(everyOutcome(), { report: report(everyOutcome(), { warnings: ["w"] }) }) as unknown as Any;
    const path = s.store.reportPath(KEY);
    const counts: Record<string, number> = {};
    /** Replaces, one at a time, every value below `node` by each hostile one, and looks the report up. */
    const sweep = async (node: Any, where: string): Promise<void> => {
      for (const key of Object.keys(node)) {
        const original = node[key];
        node[key] = "@@HOSTILE@@";
        const text = JSON.stringify(good);
        node[key] = original;
        for (const value of hostile) {
          writeFileSync(path, text.replace('"@@HOSTILE@@"', () => value));
          const r = await s.raw();
          const label = `${where}.${key} = ${value}`;
          assert.equal(r.statusCode, 200, label);
          const found = r.json() as ReportLookup;
          counts[found.state] = (counts[found.state] ?? 0) + 1;
          if (found.state !== "available") continue;
          for (const f of found.report.files) {
            for (const line of [...f.semantic?.summary ?? [], ...f.semantic?.warnings ?? []]) assert.equal(typeof line, "string", label);
            for (const e of f.semantic?.events ?? []) for (const field of ["op", "kind", "name", "text"] as const) assert.equal(typeof e[field], "string", label);
          }
        }
        if (original && typeof original === "object") await sweep(original, `${where}.${key}`);
      }
    };
    await sweep(good, "envelope");
    assert.ok(counts.available! > 100 && counts.invalid! > 1000, JSON.stringify(counts));
    t.diagnostic(`${JSON.stringify(counts)} lookups, no error response`);
  });

  test("unknown op and kind values are kept", async t => {
    const s = setup(t);
    await s.publish(envelope([diffed("b.uasset", [event(1, { op: "exploded", kind: "quux" })])]));
    const [e] = available(await s.lookup()).files[0]!.semantic!.events;
    assert.deepEqual([e!.op, e!.kind], ["exploded", "quux"]);
  });
});
