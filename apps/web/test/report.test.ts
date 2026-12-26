// Semantic reports without React (criteria 21 to 24 of docs/design/semantic-diff-integration.md):
// the API client's checks, matching a report against the revision's details, the wording of
// every outcome, event groups, and the query's cache policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryObserver } from "@tanstack/react-query";
import type { ChangedPath, InvalidReason, ProcessingCode, ReportFile, ReportLookup, RevisionDetail, SemanticDiff, SemanticEvent, UnreadableCode } from "@lorehub/api-types";
import { ApiFailure, createApi } from "../src/lib/api.ts";
import { IdentityMismatchError, RepositoryIdentities, SupersededError } from "../src/lib/identity.ts";
import { createQueryClient, forgetRepository, queries } from "../src/lib/query-core.ts";
import {
  coverageIncomplete, coverageParts, entryKey, eventCountsNotice, generateCommand, graphsNotSent, groupEvents, incompleteReasons, INVALID_WORDING, limitsText, listedText, notStoredLines, opMarker, outcome, reconcile,
  reportWarnings, sentence, textDiffSides, usedChanges, withoutFolderNotes, type Reconciled,
} from "../src/lib/report.ts";
import { available, changeOf, coded, diffed, event, gen, report, semantic } from "./report-data.ts";

const ID = "a".repeat(32);
const OTHER = "b".repeat(32);
const REV = "1".repeat(64);
const BASE = "2".repeat(64);
const FILES = [diffed("Content/BP.uasset", { events: [event(1, { graph: { id: "g1", name: "EventGraph" } })] }), coded("Docs/n.txt", "no_handler")];

function detail(changes: ChangedPath[], extra: Partial<RevisionDetail> = {}): RevisionDetail {
  return { revision: REV, number: 2, parents: [BASE], message: "m", timestamp: null, author: null, repositoryId: ID, base: BASE, changes, warnings: [], incomplete: false, ...extra };
}

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
function client(answer: (path: string) => unknown) {
  const identities = new RepositoryIdentities();
  const calls: string[] = [];
  const api = createApi(async path => { calls.push(path); const r = answer(path); return r instanceof Response ? r : respond(r); }, identities);
  return { api, identities, calls };
}
const isFailure = (code: string) => (e: unknown) => e instanceof ApiFailure && e.code === code;

// ---------------------------------------------------------------- the API client

test("a lookup is asked for by name and hash, and every state is passed on unchanged", async () => {
  const lookups: ReportLookup[] = [
    available(ID, REV, report(BASE, FILES)),
    { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["2"] },
    { state: "invalid", repositoryId: ID, revision: REV, reason: "malformed_json" },
  ];
  for (const lookup of lookups) {
    const { api, calls, identities } = client(() => lookup);
    assert.deepEqual(await api.report("s", "my game", REV), lookup);
    assert.deepEqual(calls, [`/api/repos/s/my%20game/revisions/${REV}/report`]);
    assert.equal(identities.get("s", "my game"), ID);
  }
});

test("a lookup about another revision, or of the wrong shape, is refused and establishes no identity", async () => {
  const good = () => JSON.parse(JSON.stringify(available(ID, REV, report(BASE, FILES)))) as any;
  const broken: Array<[string, (v: any) => void]> = [
    ["another revision", v => { v.revision = BASE; }],
    ["an unknown state", v => { v.state = "pending"; }],
    ["no repository id", v => { delete v.repositoryId; }],
    ["no report", v => { delete v.report; }],
    ["a bad generation", v => { v.report.generation = "x"; }],
    ["a bad base", v => { v.report.base = "main"; }],
    ["a missing limit", v => { delete v.report.limits.maxFileBytes; }],
    ["a bad status", v => { v.report.status = "error"; }],
    ["coverage that doesn't add up", v => { v.report.coverage.diffed++; }],
    ["a negative count", v => { v.report.coverage.diffed = -1; }],
    ["an unknown kind", v => { v.report.files[0].kind = "renamed"; }],
    ["an unknown code", v => { v.report.files[1].code = "constructor"; }],
    ["a code that doesn't fit its status", v => { v.report.files[1].processing = "skipped"; }],
    ["a compared file with a code", v => { v.report.files[0].code = "added"; }],
    ["a compared file without a result", v => { v.report.files[0].semantic = null; }],
    ["a compared file whose result failed", v => { v.report.files[0].semantic.status = "error"; }],
    ["an event that is no object", v => { v.report.files[0].semantic.events = ["x"]; v.report.files[0].semantic.eventsShown = 1; }],
    ["an event with a number as text", v => { v.report.files[0].semantic.events[0].text = 5; }],
    ["counts that don't fit the events", v => { v.report.files[0].semantic.eventsShown = 0; }],
    ["fewer events than shown", v => { v.report.files[0].semantic.eventCount = 0; }],
    ["a not-stored count that is no count", v => { v.report.files[0].semantic.eventsNotStored = -1; }],
    ["no not-stored count", v => { delete v.report.files[0].semantic.eventsNotStored; }],
    ["an event's graph that is not listed", v => { v.report.files[0].semantic.graphIds = []; }],
    ["identical as a word", v => { v.report.files[0].semantic.identical = "no"; }],
    ["an entry twice", v => { v.report.files.push(v.report.files[1]); v.report.coverage.unsupported++; }],
  ];
  for (const [what, change] of broken) {
    const v = good();
    change(v);
    const { api, identities } = client(() => v);
    await assert.rejects(api.report("s", "g", REV), isFailure("invalid_response"), what);
    assert.equal(identities.get("s", "g"), undefined, what);
  }
  const { api } = client(() => ({ state: "invalid", repositoryId: ID, revision: REV, reason: "toString" }));
  await assert.rejects(api.report("s", "g", REV), isFailure("invalid_response"), "an unknown reason");
});

test("a lookup's repository id is checked like any other, in both orders, and API errors keep their code", async () => {
  const detailOf = (id: string) => detail([], { repositoryId: id });
  const answers = (path: string) => (path.endsWith("/report") ? { state: "missing", repositoryId: OTHER, revision: REV, otherProcessorVersions: [] } : detailOf(ID));
  const first = client(answers);
  await first.api.report("s", "g", REV);
  await assert.rejects(first.api.revision("s", "g", REV), IdentityMismatchError);
  const second = client(answers);
  await second.api.revision("s", "g", REV);
  await assert.rejects(second.api.report("s", "g", REV), IdentityMismatchError);
  assert.ok(second.identities.conflict("s", "g"));

  const busy = client(() => respond({ error: { code: "busy", message: "wait" } }, 503));
  await assert.rejects(busy.api.report("s", "g", REV), isFailure("busy"));
});

test("a conflict between data on hand is recorded without any id having been seen, once, and ends with starting over", () => {
  const identities = new RepositoryIdentities();
  let told = 0;
  identities.subscribe(() => told++);
  identities.recordConflict("s", "g", ID, ID);
  assert.deepEqual([identities.conflict("s", "g"), told], [undefined, 0], "equal ids are no conflict");
  identities.recordConflict("s", "g", ID, OTHER);
  const conflict = identities.conflict("s", "g");
  assert.deepEqual([conflict?.expected, conflict?.actual, told], [ID, OTHER, 1]);
  identities.recordConflict("s", "g", OTHER, ID);
  assert.equal(identities.conflict("s", "g"), conflict, "the first one stays");
  assert.equal(told, 1);
  assert.throws(() => identities.check("s", "g", ID, identities.ticket("s")), IdentityMismatchError, "every response is refused meanwhile");
  identities.forget("s", "g");
  assert.equal(identities.conflict("s", "g"), undefined);
});

test("cache: one lookup per visit, dropped when unused; start-over drops it, and a late old answer is refused", async () => {
  let generation = 1;
  const { api, identities, calls } = client(() => available(ID, REV, report(BASE, FILES, { generation: gen(generation) })));
  const qc = createQueryClient();
  const q = queries(api);
  const show = (visit: string) => {
    const o = new QueryObserver(qc, q.report("s", "g", REV, visit));
    const stop = o.subscribe(() => {});
    return { o, stop };
  };
  const settle = () => new Promise(r => setTimeout(r, 20));
  const generationOf = (o: QueryObserver<any, any, any, any, any>) => (o.getCurrentResult().data as any)?.report?.generation;

  const one = show("v1");
  await settle();
  generation = 2;
  assert.equal(generationOf(one.o), gen(1), "fixed within the visit");
  const two = show("v2");
  await settle();
  assert.equal(generationOf(two.o), gen(2), "another visit asks again");
  await one.o.refetch();
  assert.equal(generationOf(one.o), gen(2));
  one.stop();
  two.stop();
  await settle();
  assert.equal(qc.getQueryCache().findAll({ queryKey: ["repo", "s", "g", "live"] }).length, 0, "nothing is kept");
  const again = show("v1");
  await settle();
  assert.equal(calls.length, 4, "the same visit key, entered again (back or forward), asks again");

  forgetRepository(qc, identities, "s", "g");
  assert.equal(qc.getQueryCache().findAll({ queryKey: ["repo", "s", "g"] }).length, 0);
  again.stop();

  // A response on its way when the user starts over.
  let release!: () => void;
  const slow = createApi(() => new Promise<Response>(resolve => { release = () => resolve(respond(available(OTHER, REV, report(BASE, FILES)))); }), identities);
  const late = slow.report("s", "g", REV);
  forgetRepository(qc, identities, "s", "g");
  release();
  await assert.rejects(late, SupersededError);
  assert.equal(identities.get("s", "g"), undefined);
  qc.clear();
});

// ---------------------------------------------------------------- reconciliation

const isAvailable = (r: Reconciled) => { assert.equal(r.state, "available"); return r as Extract<Reconciled, { state: "available" }>; };

test("entries match by kind, path and previous path, and by nothing else", () => {
  const files = [
    diffed("a", {}), diffed("b", {}, { kind: "moved", previousPath: "old/b" }), coded("c", "removed"), coded("c", "added"), diffed("only in the report"),
  ];
  const changes: ChangedPath[] = [
    changeOf(files[0]!), changeOf(files[1]!), changeOf(files[2]!), changeOf(files[3]!),
    { path: "b", previousPath: "other/b", kind: "moved", contentChanged: true },
    { path: "b", previousPath: "old/b", kind: "copied", contentChanged: true },
    { path: "A", kind: "modified", contentChanged: true },
  ];
  const r = isAvailable(reconcile(detail(changes), available(ID, REV, report(BASE, files))));
  assert.deepEqual(changes.map(c => r.entry(c).state), ["matched", "matched", "matched", "matched", "absent", "absent", "absent"]);
  const removed = r.entry(changes[2]!);
  assert.ok(removed.state === "matched" && removed.file.code === "removed", "a removed and an added entry may share a path");
  assert.deepEqual(r.unmatched.map(f => f.path), ["only in the report"]);
  assert.deepEqual(r.absent, changes.slice(4));
  assert.deepEqual(r.disagreeing, []);
  assert.notEqual(entryKey({ kind: "moved", path: "b", previousPath: "" }), entryKey({ kind: "moved", path: "b" }));
});

test("an entry that contradicts the details, or could be about two of them, is not used", () => {
  const files = [diffed("a"), coded("b", "unchanged", { kind: "moved", previousPath: "x" }), diffed("twice")];
  const changes: ChangedPath[] = [
    changeOf(files[0]!), { ...changeOf(files[1]!), contentChanged: true }, changeOf(files[2]!), changeOf(files[2]!),
  ];
  const r = isAvailable(reconcile(detail(changes), available(ID, REV, report(BASE, files))));
  assert.deepEqual(changes.map(c => r.entry(c).state), ["matched", "disagrees", "disagrees", "disagrees"]);
  assert.deepEqual([r.disagreeing.length, r.absent.length, r.unmatched.length], [3, 0, 0]);
});

test("the headline counts only the changes of entries used for this revision, in files that have any (F066)", () => {
  const two = { events: [event(1), event(2)] };
  const files = [
    diffed("used", two), diffed("used, none"), coded("not compared", "no_handler"), coded("new", "added"),
    diffed("disagrees", two), diffed("twice", two), diffed("only in the report", two),
  ];
  const changes: ChangedPath[] = [
    ...files.slice(0, 4).map(changeOf), { ...changeOf(files[4]!), contentChanged: false }, changeOf(files[5]!), changeOf(files[5]!),
    { path: "absent", kind: "modified", contentChanged: true },
  ];
  const r = isAvailable(reconcile(detail(changes), available(ID, REV, report(BASE, files))));
  assert.deepEqual(usedChanges(r, changes), { events: 2, files: 1 });
  assert.deepEqual(usedChanges(r, []), { events: 0, files: 0 });
});

test("a report against another baseline is not used at all", () => {
  const lookup = available(ID, REV, report(BASE, FILES));
  for (const base of [null, "3".repeat(64)]) assert.deepEqual(reconcile(detail(FILES.map(changeOf), { base }), lookup), { state: "invalid", reason: "different_base" });
  assert.equal(reconcile(detail([], { base: null, parents: [] }), available(ID, REV, report(null, []))).state, "available", "a first revision has none");
});

// ---------------------------------------------------------------- wording

/** An outcome as the page has it: the short words, then what it says on request. */
const said = (f: ReportFile) => { const o = outcome(f); return o.detail === undefined ? o.text : `${o.text} | ${o.detail}`; };

test("every outcome is worded by its code: a few plain words, and the exact reason on request", () => {
  const text = said;
  const one = [event(1)];
  assert.equal(text(diffed("a", { events: one })), "1 change");
  assert.equal(text(diffed("a", { events: one, eventCount: 1200 })), "1,200 changes", "the stored count, not what was sent");
  assert.equal(text(diffed("a")), "No semantic changes | The file's bytes differ, but only in data LoreHub does not compare.");
  assert.equal(text(diffed("a", { identical: true })), "No changes");
  assert.equal(text(diffed("a", { identical: null })), "0 changes listed | The file was compared, and no change events were recorded.");
  assert.equal(text(diffed("a", { status: "partial" })), "0 changes listed");
  assert.equal(text(diffed("a", { status: "partial", events: one, identical: true })), "1 change");
  // F092: changes the differ found but did not store count too.
  assert.equal(text(diffed("a", { status: "partial", events: one, eventCount: 1000, eventsNotStored: 10_669 })), "11,669 changes");
  const expected: Record<ProcessingCode, string> = {
    added: "Added",
    removed: "Removed",
    unchanged: "Content unchanged",
    no_handler: "No semantic diff",
    handler_unsupported: "Not supported | LoreHub does not support this file's format or type.",
    file_limit: "Not compared | The revision has more changed files than this report's limit.",
    size_limit: "Not compared | The file is larger than this report's size limit.",
    size_unknown: "Not compared | The file's size could not be determined, so it was not read.",
    download_limit: "Not compared | The file is over this report's download budget.",
    read_failed: "Not compared | The content could not be read when the report was made.",
    no_content: "Not compared | The content could not be read when the report was made.",
    handler_threw: "Failed | The file could not be read as a supported Unreal package.",
    handler_error: "Failed | The file could not be read as a supported Unreal package.",
    malformed_output: "Failed | The stored result is malformed.",
  };
  for (const [code, words] of Object.entries(expected)) assert.equal(text(coded("a", code as ProcessingCode)), words, code);
  assert.equal(text(coded("a", "unchanged", { kind: "moved", previousPath: "old/a" })), "Moved from old/a, content unchanged");
  assert.equal(text(coded("a", "unchanged", { kind: "copied", previousPath: "old/a" })), "Copied from old/a, content unchanged");
  const same = coded("a", "handler_unsupported", { semantic: semantic({ status: "unsupported", identical: true }) });
  assert.equal(text(same), "Not supported | LoreHub does not support this file's format or type. The two versions are identical.");
});

test("#77: a file that is not supported says on request why, and what helps only where it does", () => {
  const unread = (path: string, unreadable: SemanticDiff["unreadable"]) => coded(path, "handler_unsupported", { semantic: semantic({ status: "unsupported", unreadable }) });
  const text = (path: string, unreadable: SemanticDiff["unreadable"]) => said(unread(path, unreadable));
  const both = (code: UnreadableCode) => ({ before: code, after: code });
  assert.equal(text("a.mat", both("unity_binary")), "Not supported | This Unity file is saved as binary. With Force Text, later changes can be compared.");
  assert.equal(text("Scenes/LightingData.asset", both("unity_binary")), "Not supported | This Unity file is saved as binary. With Force Text, later changes can usually be compared.");
  assert.equal(text("a.tscn", both("godot_3")), "Not supported | This file is in the Godot 3 format. LoreHub compares scenes and resources saved by Godot 4.");
  assert.equal(text("a.uasset", both("unreal_before_5_4")), "Not supported | This asset was saved by an Unreal Engine version before 5.4. Saved again in 5.4 or newer, later changes can be compared.");
  assert.equal(text("a.unity", both("unity_old_prefab")), "Not supported | This file uses Unity's prefab format from before 2018.3. Saved again in a newer Unity version, later changes can be compared.");
  // Only the previous version: nothing is left to do.
  assert.equal(text("a.unity", { before: "unity_old_prefab" }), "Not supported | The previous version uses Unity's prefab format from before 2018.3. Later changes can be compared.");
  assert.equal(text("a.mat", { before: "unity_binary" }), "Not supported | The previous version of this Unity file is saved as binary. Later changes can be compared.");
  // Both, for different reasons: the current version's counts. A reason without a code promises nothing.
  assert.match(text("a.mat", { before: "unity_old_prefab", after: "unity_binary" }), /This Unity file is saved as binary/);
  for (const u of [undefined, {}, both("other"), { before: "godot_3", after: "other" } as const]) assert.equal(text("a.tscn", u), "Not supported | LoreHub does not support this file's format or type.");

  const files = [
    unread("a.mat", both("unity_binary")), unread("b.mat", { after: "unity_binary" }), unread("c.unity", { before: "unity_old_prefab" }), unread("d.asset", undefined), coded("e.cs", "no_handler"),
  ];
  const r = isAvailable(reconcile(detail(files.map(changeOf)), available(ID, REV, report(BASE, files))));
  assert.deepEqual(incompleteReasons(r, detail(files.map(changeOf))), [
    "2 files were not compared (Unity files saved as binary)", "1 file was not compared (Unity's prefab format from before 2018.3)",
    "1 file was not compared (a format or type LoreHub does not support)",
  ]);
});

test("#77: the client takes known reasons, and reads any other as a reason it can't name", async () => {
  const file = coded("a.mat", "handler_unsupported", { semantic: semantic({ status: "unsupported" }) });
  const read = async (unreadable: unknown) => {
    const { api } = client(() => available(ID, REV, report(BASE, [{ ...file, semantic: { ...file.semantic!, unreadable: unreadable as SemanticDiff["unreadable"] } }])));
    const lookup = await api.report("s", "g", REV);
    return lookup.state === "available" ? lookup.report.files[0]!.semantic!.unreadable : null;
  };
  assert.deepEqual(await read({ before: "godot_3" }), { before: "godot_3" });
  assert.deepEqual(await read({ before: "constructor", after: "a newer reason" }), { before: "other", after: "other" });
  assert.equal(await read(undefined), undefined);
});

test("a phrase becomes a sentence of its own, once", () => {
  assert.deepEqual(["two files: read", "Done.", "really?", ""].map(sentence), ["Two files: read.", "Done.", "really?".replace("r", "R"), ""]);
});

test("limits never read as failures; only a complete comparison says that nothing changed", () => {
  const all: ReportFile[] = [
    ...(["added", "removed", "unchanged", "no_handler", "handler_unsupported", "file_limit", "size_limit", "size_unknown", "download_limit", "read_failed", "no_content", "handler_threw", "handler_error", "malformed_output"] as const).map(c => coded("a", c)),
    ...([true, false, null].map(identical => diffed("a", { status: "partial", identical }))), diffed("a", { identical: null }),
  ];
  for (const f of all) {
    const { text, tone } = outcome(f);
    assert.notEqual(tone, "none", text);
    assert.doesNotMatch(text, /no (semantic )?changes/i);
    if (f.code === "file_limit" || f.code === "size_limit" || f.code === "size_unknown" || f.code === "download_limit") assert.doesNotMatch(text, /fail/i);
  }
  assert.deepEqual([outcome(diffed("a")).tone, outcome(diffed("a", { identical: true })).tone], ["none", "none"]);
});

test("coverage and limits in words", () => {
  const r = report(BASE, [diffed("a"), diffed("b", { status: "partial" }), coded("c", "size_limit"), coded("d", "handler_error"), coded("e", "no_handler"), coded("f", "added")]);
  assert.deepEqual(coverageParts(r.coverage), [
    "1 compared", "1 partly compared", "1 not supported", "1 not compared because of limits", "1 failed or unreadable", "1 with nothing to compare (added, removed or unchanged)",
  ]);
  assert.equal(limitsText(r), "1 file was not compared because of this report's limits (500 files, 64 MiB per file)");
  assert.equal(limitsText(report(BASE, [coded("a", "size_limit"), coded("b", "file_limit")])), "2 files were not compared because of this report's limits (500 files, 64 MiB per file)");
  assert.deepEqual(coverageParts(report(BASE, [diffed("a")]).coverage), ["1 compared"]);
  assert.equal(coverageIncomplete(report(BASE, [diffed("a"), coded("f", "added")])), false);
  const unsupportedOnly = report(BASE, [diffed("a"), coded("e", "no_handler")]);
  assert.deepEqual([unsupportedOnly.status, coverageIncomplete(unsupportedOnly)], ["ok", true], "status ok does not mean everything was compared");
  for (const reason of Object.keys(INVALID_WORDING) as InvalidReason[]) assert.match(INVALID_WORDING[reason], /\.$/);
});

test("the command fills in only what is safe to copy into a shell", () => {
  const { command, nameLeftOut } = generateCommand("my-game_2.0", ID, REV);
  assert.equal(nameLeftOut, false);
  assert.equal(command, `npm run lore -- report --url lore://<host>:<port>/my-game_2.0 --repository-id ${ID} --revision ${REV} --store <reports directory>`);
  const rlo = String.fromCharCode(0x202e);
  for (const name of ["a b", "a;rm -rf x", "$(x)", "`x`", "a&b", "a|b", "-flag", "a\nb", `a${rlo}b`, "a'b", "a\"b", "%PATH%", "é", "", "a/b"]) {
    const c = generateCommand(name, ID, REV);
    assert.equal(c.nameLeftOut, true, JSON.stringify(name));
    assert.ok(c.command.includes("/<repository> "), JSON.stringify(name));
    assert.ok(name === "" || name.length < 3 || !c.command.includes(name));
  }
});

// ---------------------------------------------------------------- events

const inGraph = (id: string, name: string, n: number, kind = "node"): SemanticEvent => event(n, { kind, graph: { id, name } });
const shape = (s: ReturnType<typeof semantic>, shown = 1000) => groupEvents(s, shown).map(g => [g.title, g.events.map(e => e.name)]);

test("Blueprint events are grouped by kind and by graph, in the differ's order", () => {
  const events = [
    event(1, { kind: "blueprint" }), inGraph("g2", "Func", 2), event(3, { kind: "variable" }), event(4, { kind: "component" }), inGraph("g1", "EventGraph", 5, "link"),
    event(6, { kind: "asset" }), event(7, { kind: "interface" }), event(8, { kind: "default" }), event(9, { kind: "property" }), inGraph("g2", "Func", 10, "property"),
    event(11, { kind: "graph" }), event(12, { kind: "object" }), event(13, { kind: "brand new kind" }), event(14, { kind: "variable" }), event(15, { kind: "__proto__" }),
  ];
  assert.deepEqual(shape(semantic({ events })), [
    ["Class and defaults", ["V1", "V6", "V7", "V8", "V9"]], ["Variables", ["V3", "V14"]], ["Components", ["V4"]], ["Graphs", ["V11"]],
    ["Graph Func", ["V2", "V10"]], ["Graph EventGraph", ["V5"]], ["Other changes", ["V12", "V13", "V15"]],
  ]);
  const total = groupEvents(semantic({ events }), 1000).reduce((n, g) => n + g.events.length, 0);
  assert.equal(total, events.length, "every event is in exactly one group");
});

test("Blackboard events: keys, then properties, also when the class was cut from the response", () => {
  const events = [event(1, { kind: "property" }), event(2, { kind: "key" }), event(3, { kind: "blackboard" }), event(4, { kind: "asset" }), event(5, { kind: "key" })];
  const expected = [["Keys", ["V2", "V5"]], ["Properties", ["V1", "V3", "V4"]]];
  assert.deepEqual(shape(semantic({ events, assetClass: "BlackboardData" })), expected);
  assert.deepEqual(shape(semantic({ events, assetClass: null })), expected);
});

test("graphs with one name stay separate by id; a repeated or empty name gets a short id that tells them apart", () => {
  const a = "11111111aaaaaaaa0000000000000000";
  const b = "11111111bbbbbbbb0000000000000000";
  const c = "22222222cccccccc0000000000000000";
  const events = [inGraph(a, "Same", 1), inGraph(b, "Same", 2), inGraph(a, "Same", 3), inGraph(c, "Alone", 4), inGraph("e", "", 5)];
  assert.deepEqual(shape(semantic({ events })), [
    ["Graph Same (id 11111111aaaaaaaa)", ["V1", "V3"]], ["Graph Same (id 11111111bbbbbbbb)", ["V2"]], ["Graph Alone", ["V4"]], ["Graph without a name (id e)", ["V5"]],
  ]);
  // The label doesn't depend on how many events are shown yet.
  assert.deepEqual(shape(semantic({ events }), 1), [["Graph Same (id 11111111aaaaaaaa)", ["V1"]]]);
  assert.equal(new Set(groupEvents(semantic({ events }), 1000).map(g => g.key)).size, 4);
});

test("the first events are the differ's first events, whatever their groups; graphs without sent events are counted", () => {
  const events = [inGraph("g1", "One", 1), event(2), inGraph("g2", "Two", 3), event(4)];
  assert.deepEqual(shape(semantic({ events }), 2), [["Variables", ["V2"]], ["Graph One", ["V1"]]]);
  assert.equal(graphsNotSent(semantic({ events, graphIds: ["g1", "g2", "g3", "g4"], eventCount: 9 })), 2);
  assert.equal(graphsNotSent(semantic({ events })), 0);
});

test("F092: found, stored and received changes are said apart, whether or not the file has events or a summary", () => {
  const events = Array.from({ length: 3 }, (_, n) => event(n));
  // As the Niagara pilot file: the reader's limit cut it, and the page received all it stored.
  assert.equal(eventCountsNotice(semantic({ status: "partial", events, eventCount: 3, eventsNotStored: 10_666, summary: ["hidden while events exist"] })),
    "The reader found 10,669 changes and the stored report keeps only 3 of them. The rest are not listed anywhere.");
  // Both limits at once.
  assert.equal(eventCountsNotice(semantic({ status: "partial", events, eventCount: 1000, eventsNotStored: 10_669 })),
    "The reader found 11,669 changes and the stored report keeps only 1,000 of them; this page received 3. The rest are not listed anywhere.");
  // Only the response budget: the wording as before.
  assert.equal(eventCountsNotice(semantic({ events, eventCount: 9 })), "The page received 3 of 9 events; the stored report has 9.");
  assert.equal(eventCountsNotice(semantic({ events })), null);
});

test("issue #74: a cut file says which kinds of change are not listed, when its report does", () => {
  const events = [event(0)];
  const cut = (notStoredByKind: NonNullable<ReturnType<typeof semantic>["notStoredByKind"]>) =>
    semantic({ status: "partial", events, eventCount: 1000, eventsShown: 1000, eventsNotStored: notStoredByKind.reduce((n, k) => n + k.count, 0), notStoredByKind });
  const added = (cls: string | undefined, count: number, op = "added") => ({ op, kind: "object", ...(cls !== undefined && { class: cls }), count });
  const s = cut([added("StaticMeshComponent", 984), { op: "changed", kind: "property", count: 890 }, added("BoxComponent", 270), added("StaticMeshComponent", 111, "removed"), { op: "added", kind: "property", count: 98 },
    added("Bush", 43), added("Rock", 33), added("Tree", 14), added("Pond", 2), added(undefined, 5), { op: "changed", kind: "object", count: 1 }]);
  assert.equal(eventCountsNotice(s), "The reader found 3,451 changes and the stored report keeps 1,000 of them, edits to existing objects first. Not listed anywhere:");
  assert.deepEqual(notStoredLines(s), [
    "989 more edits to existing objects",
    "1,351 objects added: 984 StaticMeshComponent, 270 BoxComponent, 43 Bush, 33 Rock, 14 Tree, and 7 of other types",
    "111 objects removed: 111 StaticMeshComponent",
  ]);
  assert.deepEqual(notStoredLines(cut([added(undefined, 2), { op: "changed", kind: "property", count: 1 }])), ["1 more edit to existing objects", "2 objects added"]);
  assert.equal(eventCountsNotice({ ...s, eventsShown: 0 }), "The reader found 3,451 changes and the stored report keeps 1,000 of them, edits to existing objects first; this page received 0. Not listed anywhere:");
  // A report that doesn't say (older, or another engine), or a response without room for it: only the counts.
  assert.deepEqual(notStoredLines(semantic({ status: "partial", events, eventsNotStored: 5 })), []);
});

test("issue #74: the kinds not listed are read only when they add up to the count", async () => {
  const at = async (notStoredByKind: unknown) => {
    const file = diffed("Level.umap", { status: "partial", events: [event(1)], eventsNotStored: 5, notStoredByKind: notStoredByKind as never });
    const answer = await client(() => ({ state: "available", repositoryId: ID, revision: REV, report: report(BASE, [file]) })).api.report("s", "g", REV);
    return answer.state === "available" ? answer.report.files[0]!.semantic!.notStoredByKind : null;
  };
  const light = { op: "added", kind: "object", class: "Light", count: 5 };
  assert.deepEqual(await at([light]), [light]);
  for (const bad of [[{ ...light, count: 4 }], [{ ...light, count: "5" }], [{ ...light, class: 5 }], "x"]) assert.equal(await at(bad), undefined, JSON.stringify(bad));
});

test("engine-neutral handlers: the API client accepts change lines without events, and still checks the counts", async () => {
  // Regression (found replaying a Git history, G1): the client required eventsShown === events.length
  // for every handler, so every changed Godot or Unity file's report was refused.
  const neutral = (handler: string, s: Partial<ReturnType<typeof semantic>>) =>
    ({ ...diffed("game/main.tscn", { assetClass: "PackedScene", events: [], graphIds: [], summary: ["node Player: position changed", "node Enemy added"], eventCount: 2, eventsShown: 2, ...s }), handler });
  for (const handler of ["godot-diff", "unity-diff"]) {
    const ok = available(ID, REV, report(BASE, [neutral(handler, {})]));
    assert.deepEqual(await client(() => ok).api.report("s", "g", REV), ok, handler);
    const cut = available(ID, REV, report(BASE, [neutral(handler, { summary: ["node Player: position changed"], eventsShown: 1 })]));
    assert.deepEqual(await client(() => cut).api.report("s", "g", REV), cut, handler);
    for (const bad of [{ eventsShown: 3 }, { eventsShown: 3, eventCount: 3 }]) {
      await assert.rejects(client(() => available(ID, REV, report(BASE, [neutral(handler, bad)]))).api.report("s", "g", REV), isFailure("invalid_response"), JSON.stringify(bad));
    }
  }
  // uasset-diff keeps the strict rule: its changes are the events.
  const uasset = available(ID, REV, report(BASE, [diffed("Content/BP.uasset", { events: [], summary: ["a line"], eventCount: 1, eventsShown: 1 })]));
  await assert.rejects(client(() => uasset).api.report("s", "g", REV), isFailure("invalid_response"));
});

test("engine-neutral handlers: a godot-diff or unity-diff entry without events is counted, filtered and worded from its counts", () => {
  // As the API projects them: summary lines, no events, eventsShown = change lines sent.
  const neutral = (handler: string, path: string, s: Partial<ReturnType<typeof semantic>>) =>
    ({ ...diffed(path, { assetClass: "Node3D", events: [], graphIds: [], ...s }), handler });
  for (const handler of ["godot-diff", "unity-diff"]) {
    const changed = neutral(handler, "a", { summary: ["Player: speed changed", "Enemy added"], eventCount: 2, eventsShown: 2 });
    const same = neutral(handler, "b", { identical: true });
    const differ = neutral(handler, "c", { identical: false });
    const partial = neutral(handler, "d", { status: "partial", summary: ["Enemy added", "Partial comparison"], eventCount: 1, eventsShown: 1, identical: false });
    assert.deepEqual([changed, same, differ, partial].map(f => outcome(f)), [
      { tone: "changes", text: "2 changes" },
      { tone: "none", text: "No changes" },
      { tone: "none", text: "No semantic changes", detail: "The file's bytes differ, but only in data LoreHub does not compare." },
      { tone: "changes", text: "1 change" },
    ], handler);
    // The "With semantic changes" filter and the headline take the same count.
    const files = [changed, same, differ, partial];
    const r = isAvailable(reconcile(detail(files.map(changeOf)), available(ID, REV, report(BASE, files))));
    assert.deepEqual(usedChanges(r, files.map(changeOf)), { events: 3, files: 2 }, handler);
    // Every change line was sent: nothing to say about missing events.
    assert.equal(eventCountsNotice(changed.semantic!), null, handler);
    assert.equal(eventCountsNotice(neutral(handler, "e", { summary: ["one"], eventCount: 2, eventsShown: 1 }).semantic!), "The page received 1 of 2 events; the stored report has 2.");
    assert.deepEqual([listedText(changed.semantic!), listedText(neutral(handler, "e", { summary: ["one"], eventCount: 2, eventsShown: 1, eventsNotStored: 1000 }).semantic!)], [null, "1 of 1,002 changes are listed."], "in a few words");
    // A failure names no Unreal format for another engine's handler.
    for (const code of ["handler_error", "handler_threw"] as const) assert.equal(said(coded("f", code, { handler })), "Failed | The file could not be read by its handler.");
  }
});

test("every op has a text marker, unknown ones included, and none is an arrow or a tilde", () => {
  assert.deepEqual(["added", "removed", "renamed", "rewired", "changed", "teleported"].map(op => opMarker(op)), [
    { marker: "+", word: "added" }, { marker: "−", word: "removed" }, { marker: "•", word: "renamed" }, { marker: "•", word: "rewired" },
    { marker: "•", word: "changed" }, { marker: "•", word: "teleported" },
  ]);
});

test("text diffs are offered for modified files, and for moves and copies whose content changed", () => {
  const sides = (c: Partial<ChangedPath>, base: string | null = BASE) => textDiffSides({ path: "new", kind: "modified", contentChanged: true, ...c }, base, REV);
  assert.deepEqual(sides({}), { before: { rev: BASE, path: "new" }, after: { rev: REV, path: "new" } });
  assert.deepEqual(sides({ kind: "moved", previousPath: "old" }), { before: { rev: BASE, path: "old" }, after: { rev: REV, path: "new" } });
  assert.deepEqual(sides({ kind: "copied", previousPath: "old" })!.before, { rev: BASE, path: "old" });
  for (const c of [{ kind: "moved", previousPath: "old", contentChanged: false }, { kind: "copied", previousPath: "old", contentChanged: false }, { kind: "added" }, { kind: "removed" }] as const) assert.equal(sides(c), null);
  assert.equal(sides({}, null), null, "a first revision has nothing to compare with");
});

test("Lore's folder entries are not warnings: only the folder lines leave the list", () => {
  // The owner walkthrough (December 20): one Unreal revision listed every new folder as a warning.
  assert.deepEqual(withoutFolderNotes([
    "Content/Maps: directory added",
    "Content/Old: directory removed",
    "Saved/x.log: could not read: directory added later",
    "the history before this revision was not checked",
  ], []), ["Saved/x.log: could not read: directory added later", "the history before this revision was not checked"]);
});

test("a folder renamed only in letter case is a warning only while no file in it is listed", () => {
  const changes = [{ path: "game/Props/deep/crate.tscn" }, { path: "game/Propsy.txt" }];
  const warnings = ["game/Props: directory moved from game/props", "game/Props/deep: directory moved from game/props/Deep", "game/Empty: directory moved from game/empty"];
  assert.deepEqual(withoutFolderNotes(warnings, changes), ["game/Empty: directory moved from game/empty"]);
  assert.deepEqual(withoutFolderNotes(warnings, []), warnings);
  assert.deepEqual(withoutFolderNotes(["Propsy.txt: directory moved from x"], changes), ["Propsy.txt: directory moved from x"]);
});

test("the report repeats no warning that the revision's details give", () => {
  const merge = "merge revision: changes are listed against the first parent";
  const detail = { warnings: [merge, "Empty: directory moved from empty"], changes: [] };
  assert.deepEqual(reportWarnings({ warnings: [merge, "Empty: directory moved from empty", "only the report says this", "a: directory added"] }, detail), ["only the report says this"]);
});
