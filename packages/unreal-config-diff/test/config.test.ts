// unreal-config-diff (G1.5 PR 4b; docs/unreal-config-diff.md): engine-saved DefaultEditor.ini
// versions from Unreal Engine 5.8.4 with expected rows written from the raw text of each pair, and
// synthetic inputs for the reading rules pinned to the engine source (parse.ts) that the editor
// does not write itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { acceptsPath, configHandler, diffBytes, formatText, MAX_LCS_CELLS, MAX_RESULT_BYTES, MAX_VALUE_TEXT, parseConfig, readConfig } from "../src/index.ts";

const fixture = (step: string) => readFileSync(fileURLToPath(new URL(`./fixtures/ue-5.8/default-editor-${step}.ini`, import.meta.url)));
const enc = (s: string) => new TextEncoder().encode(s);
const rows = (a: string, b: string) => formatText(diffBytes(enc(a), enc(b)));
const S = "[/Script/WorldBookmark.WorldBookmarkEditorSettings]";
const cat = (name: string, c: string, g: string) => `+Categories=(Name="${name}",Color=(${c}),Guid=${g})`;
const G1 = "11111111AAAAAAAA11111111AAAAAAAA", G2 = "22222222BBBBBBBB22222222BBBBBBBB", G3 = "33333333CCCCCCCC33333333CCCCCCCC";

test("engine-saved steps (UE 5.8.4, DefaultEditor.ini written by TryUpdateDefaultConfigFile)", () => {
  const steps: [string, string, string[]][] = [
    ["01-two", "02-add", [`${S} added ${cat("Secrets", "B=200,G=60,R=90,A=255", G3)} (entry 3 of 3)`]],
    ["02-add", "03-recolor", [
      `${S} removed ${cat("Puzzle", "B=60,G=160,R=40,A=255", G2)} (was entry 2 of 3)`,
      `${S} added ${cat("Puzzle", "B=0,G=200,R=250,A=255", G2)} (entry 2 of 3)`,
    ]],
    ["03-recolor", "04-remove", [`${S} removed ${cat("Combat", "B=40,G=40,R=200,A=255", G1)} (was entry 1 of 3)`]],
    ["04-remove", "05-rename", [
      `${S} removed ${cat("Puzzle", "B=0,G=200,R=250,A=255", G2)} (was entry 1 of 2)`,
      `${S} added ${cat("Arena", "B=0,G=200,R=250,A=255", G2)} (entry 1 of 2)`,
    ]],
    // The emptied array is written as no line at all: the file no longer adds anything.
    ["05-rename", "06-empty", [
      `${S} removed ${cat("Arena", "B=0,G=200,R=250,A=255", G2)} (was entry 1 of 2)`,
      `${S} removed ${cat("Secrets", "B=200,G=60,R=90,A=255", G3)} (was entry 2 of 2)`,
    ]],
  ];
  for (const [a, b, expected] of steps) {
    const r = diffBytes(fixture(a), fixture(b));
    assert.equal(r.status, "ok", `${a} → ${b}`);
    assert.deepEqual(formatText(r), expected, `${a} → ${b}`);
    assert.equal(r.records!.length, r.changes.length);
    for (const rec of r.records!) assert.deepEqual(rec.section, [{ id: "section:/script/worldbookmark.worldbookmarkeditorsettings", label: S }]);
  }
  // The engine writes CRLF; the same file with LF line ends says the same.
  const crlf = fixture("02-add");
  const lf = enc(new TextDecoder().decode(crlf).replaceAll("\r\n", "\n"));
  assert.deepEqual(formatText(diffBytes(crlf, lf)), ["No setting changes (the bytes differ only in comments, spacing, quoting, the case of names, or the order of sections and keys)"]);
});

test("reading follows the pinned engine reader (FillFileFromBuffer, ParseLineExtended, ParseQuotedString)", () => {
  const doc = parseConfig([
    "Before=ignored",                 // no section yet
    "[A]",
    "; comment=1",                    // ; only in column 0
    "  ;NotComment=2",                // a key named ";NotComment" (leading spaces stripped from the name)
    "Url=http://example.com // note", // unquoted // starts a comment anywhere
    "Quoted=\"a//b\\\"c\" tail",       // quoted: no comment, escapes decoded, text after the quote dropped
    "Brace={x,",                      // braces dropped; the break inside them is one space
    "  y}",
    "Joined=one\\",                   // backslash before a break joins the lines
    "two",
    "~+Pkg=1",                        // ~ is skipped, then the command
    "NoEquals",
    "[a]",                            // the same section (case-insensitive), a second block
    "url=again",
    "Tab=\"\\tq\\x41\\101\"",
    "Odd=\"\\q\"",                    // an unknown escape keeps its backslash
  ].join("\n"));
  const a = doc.sections.get("a")!;
  assert.equal(doc.sections.size, 1);
  assert.deepEqual([...a.keys.values()].map(k => [k.name, k.commands.map(c => `${c.op}:${c.value}`)]), [
    [";NotComment", ["set:2"]],
    ["Url", ["set:http:", "set:again"]],
    ["Quoted", ["set:a//b\"c"]],
    ["Brace", ["set:x,   y"]],
    ["Joined", ["set:one two"]],
    ["Pkg", ["add:1"]],
    ["Tab", ["set:\tqAA"]],
    ["Odd", ["set:\\q"]],
  ]);
  assert.equal(doc.skipped, 3, "the line before a section, the comment, the line without =");
  // Each command character, as CommandLookup maps it.
  const ops = parseConfig("[S]\nK=0\n+K=1\n.K=2\n-K=3\n!K=4\n@K=5\n*K=6\n^K=7\n").sections.get("s")!.keys.get("k")!;
  assert.deepEqual(ops.commands.map(c => c.op), ["set", "add", "append", "remove", "clear", "structKey", "pocStructKey", "empty"]);
});

test("formatting is not a change: spacing, comments, quoting, name case, section and key order, split blocks", () => {
  const a = "[S]\nA=1\nB=two\n+L=x\n+L=y\n[T]\nC=3\n";
  const b = "; a comment\n[T]\nc = \"3\"\n[s]\nb=two   \n\n[T]\n[S]\n+l=x\na=1 // why\n+L=y\n";
  const r = diffBytes(enc(a), enc(b));
  assert.equal(r.changes.length, 0);
  assert.equal(r.status, "ok");
  assert.match(formatText(r)[0]!, /^No setting changes/);
});

test("settings: set, changed, no longer set in this file; values are never called effective", () => {
  assert.deepEqual(rows("[S]\nA=1\nB=2\n", "[S]\nA=5\nC=\n"), [
    "[S] A: 1 → 5",
    "[S] C: set to \"\"",
    "[S] B: no longer set in this file (was 2)",
  ]);
  const r = diffBytes(enc("[S]\nA=1\n"), enc("[S]\nA=5\n"));
  assert.deepEqual(r.records, [{ op: "changed", kind: "setting", section: [{ id: "section:s", label: "[S]" }], field: ["A"],
    before: { type: "string", text: "1", exact: true }, after: { type: "string", text: "5", exact: true } }]);
});

test("array commands: order is semantic, additions and removals keep their positions, a pure reorder is one row", () => {
  assert.deepEqual(rows("[S]\n+L=a\n+L=b\n", "[S]\n!L=ClearArray\n+L=a\n+L=b\n-L=c\n"), [
    "[S] added !L=ClearArray (entry 1 of 4)",
    "[S] added -L=c (entry 4 of 4)",
  ]);
  assert.deepEqual(rows("[S]\n+L=a\n+L=b\n+L=c\n+L=d\n", "[S]\n+L=a\n+L=c\n+L=b\n+L=d\n"), [
    "[S] L: entries reordered (entries 2–3 of 4): +b, +c → +c, +b",
  ]);
  // A remove before an add is not an add before a remove.
  assert.deepEqual(rows("[S]\n-L=x\n+L=x\n", "[S]\n+L=x\n-L=x\n"), ["[S] L: entries reordered: -x, +x → +x, -x"]);
  // `+` and `.` differ (add unique, add always); a plain line among array commands is a command too.
  assert.deepEqual(rows("[S]\n+L=a\n", "[S]\n.L=a\nL=b\n"), [
    "[S] removed +L=a",
    "[S] added .L=a (entry 1 of 2)",
    "[S] added L=b (entry 2 of 2)",
  ]);
});

test("a long unmatched run is still a correct edit script (no alignment above the cell limit)", () => {
  const n = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 1;
  const list = (p: string) => Array.from({ length: n }, (_, i) => `+L=${p}${i}`).join("\n");
  const r = diffBytes(enc(`[S]\n${list("a")}\n`), enc(`[S]\n${list("b")}\n`), 5000);
  assert.equal(r.changes.filter(c => c.op === "removed").length, n);
  assert.equal(r.changes.filter(c => c.op === "added").length, n);
});

test("the change limit makes the result partial with changes_truncated, and counts the rest", () => {
  const keys = (v: string) => Array.from({ length: 12 }, (_, i) => `K${i}=${v}`).join("\n");
  const r = diffBytes(enc(`[S]\n${keys("1")}\n`), enc(`[S]\n${keys("2")}\n`), 10);
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length, 10);
  assert.equal(r.omittedChanges, 2);
  assert.deepEqual(r.limitations, [{ code: "changes_truncated", count: 2 }]);
  assert.match(formatText(r).at(-1)!, /^Partial comparison: 2 more changes not listed/);
});

test("output is bounded: names are cut in every field, and rows past the byte budget are counted", async () => {
  // Review P1: a 20,000-character section name and 1,000 changed settings (27 KB) made 20.5 MB of
  // handler output, over the 16 MiB stored-report limit, because target held the whole name.
  const settings = (v: string) => Array.from({ length: 1000 }, (_, i) => `K${i}=${v}`).join("\n");
  const name = "S".repeat(20_000);
  const out = await configHandler.diff(enc(`[${name}]\n${settings("1")}\n`), enc(`[${name}]\n${settings("2")}\n`), "Config/DefaultGame.ini");
  const result = out.result as { changes: { target: string; field: string }[] };
  assert.equal(out.status, "ok");
  assert.equal(result.changes.length, 1000);
  assert.ok(result.changes.every(c => c.target.length <= MAX_VALUE_TEXT && c.field.length <= MAX_VALUE_TEXT));
  assert.ok(new TextEncoder().encode(JSON.stringify(out)).length < 2 * 1024 * 1024);

  // Every string is cut, but escaped characters still grow in JSON: kept rows stay in the budget.
  const long = (v: string) => Array.from({ length: 1000 }, (_, i) => `K${i}${"\u0001".repeat(195)}=${v}`).join("\n");
  const r = diffBytes(enc(`[S]\n${long("1")}\n`), enc(`[S]\n${long("2")}\n`));
  const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length + r.omittedChanges!, 1000);
  assert.ok(r.changes.length > 0 && bytes(r.changes) + bytes(formatText(r)) <= MAX_RESULT_BYTES + 1024);
  assert.match(r.partialReasons![0]!, /not listed \(over the limit of 2097152 bytes of change text\)$/);
  assert.deepEqual(r.limitations, [{ code: "changes_truncated", count: r.omittedChanges }]);
});

test("a comment ending in a backslash or with an unclosed brace takes in the next lines, as UE 5.8.4 reads them", () => {
  // The engine read this file back (fixtures/generator/read-settings.py): the settings on the lines a
  // comment joins are not set. LoreHub reads the same keys and warns about the joining comments.
  const at = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/ue-5.8/${name}`, import.meta.url)));
  const ini = at("comment-continuation.ini");
  const engine = JSON.parse(at("comment-continuation.engine.json").toString()) as Record<string, string>;
  const doc = readConfig(ini);
  const read = Object.fromEntries([...doc.sections.values()].flatMap(s => [...s.keys.values()].map(k => [k.name, k.commands.map(c => c.value)])));
  // An empty string is the property's default: the engine found no line for it.
  assert.deepEqual(read, Object.fromEntries(Object.entries(engine).filter(([, v]) => v !== "").map(([k, v]) => [k, [v]])));
  assert.deepEqual(Object.keys(engine).filter(k => engine[k] === "").sort(), ["Description", "Homepage", "LicensingTerms"]);
  assert.deepEqual(doc.continuedComments, [3, 6, 10]);

  // Closing the comments sets what they held: three settings, and the warning names the lines.
  const fixed = enc(new TextDecoder().decode(ini).replace("backslash \\", "backslash").replaceAll("{brace", "brace"));
  const r = diffBytes(ini, fixed);
  assert.deepEqual(formatText(r), [
    `[/Script/EngineSettings.GeneralProjectSettings] Homepage: set to joined-to-the-backslash-comment`,
    `[/Script/EngineSettings.GeneralProjectSettings] Description: set to inside-the-brace-comment`,
    `[/Script/EngineSettings.GeneralProjectSettings] LicensingTerms: set to inside-the-trailing-comment`,
  ]);
  assert.deepEqual(r.warnings, ["previous version: comments on lines 3, 6, 10 continue onto the next line (a trailing \\ or an unclosed {): the engine reads the joined lines as part of the comment, so settings written there are not read"]);
  assert.equal(r.status, "ok");
});

test("encodings and unreadable files", () => {
  const text = "[S]\nName=Ärger\n";
  const utf16 = new Uint8Array([0xff, 0xfe, ...Array.from(text).flatMap(ch => [ch.charCodeAt(0) & 0xff, ch.charCodeAt(0) >> 8])]);
  assert.equal(diffBytes(enc(text), utf16).changes.length, 0, "UTF-16 with a BOM reads as the same text");
  assert.equal(diffBytes(enc(text), new Uint8Array([0xef, 0xbb, 0xbf, ...enc(text)])).changes.length, 0, "a UTF-8 BOM is skipped");
  const bad = diffBytes(enc(text), new Uint8Array([0x5b, 0x53, 0x5d, 0x0a, 0xff, 0x3d]));
  assert.equal(bad.status, "error");
  assert.match(bad.reason!, /current version: not valid UTF-8/);
  assert.equal(diffBytes(enc(text), new Uint8Array([0x5b, 0, 0x5d])).status, "unsupported");
});

test("paths: .ini under a Config directory at any depth", () => {
  for (const p of ["Config/DefaultEngine.ini", "Game/Config/Windows/WindowsEngine.ini", "Plugins/X/Config/DefaultX.INI", "Game/Saved/Config/WindowsEditor/Editor.ini"]) assert.ok(acceptsPath(p), p);
  for (const p of ["Content/Lvl.ini", "config/settings.ini", "Config/readme.txt", "MyConfig/a.ini", "Config.ini"]) assert.ok(!acceptsPath(p), p);
});

test("handler output: summary rows are the changes, one record each", async () => {
  const out = await configHandler.diff(fixture("02-add"), fixture("03-recolor"), "Config/DefaultEditor.ini");
  const result = out.result as { changes: { text: string }[] };
  assert.equal(out.status, "ok");
  assert.deepEqual(out.summary, result.changes.map(c => c.text));
  assert.equal((out.records as unknown[]).length, result.changes.length);
  assert.equal("records" in (out.result as object), false, "records go beside the result");
});
