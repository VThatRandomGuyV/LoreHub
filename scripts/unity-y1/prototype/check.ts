// Track Y1 feasibility check (research only). Parses every editor snapshot with the prototype
// subset reader and compares it with facts that do not come from that reader:
//
// 1. Completeness: every expected step directory and file exists, steps.log records every
//    snapshot, and no generator step was refused. A missing input is a failure, never a pass.
// 2. Header oracle: document headers found by a line regex over the raw text must equal the
//    reader's documents (class, fileID, stripped), in order; every `---` line must be a header.
// 3. Reference oracle: references found by a regex over the raw text must equal, as a multiset,
//    the references the reader yields (mappings whose key set is exactly {fileID} or
//    {fileID, guid, type}, in any order). Every reference must be canonical: a signed 64-bit
//    decimal fileID, a 32-digit lowercase hex guid, a decimal type.
// 4. Value oracle: Data.asset values must equal what the C# generator assigned (probe strings,
//    the long field, the List<long> written as little-endian hex).
// 5. Structure oracle: per-step counts that follow from the generator's edits (instances,
//    placeholders, added and removed records, GameObject names), independent of Unity's ids.
//    A mapping with a fileID key (any case) but not an exact reference key set fails, as does
//    any `fileID` text the reference regex did not account for.
// 6. Hostile inputs are refused.
//
// The regex oracles are narrower than the reader: they rely on Unity writing every reference as
// a one-line flow mapping, with keys in the order fileID, guid, type, which holds for these
// snapshots (a mismatch fails the check rather than passing it).
//
//   node scripts/unity-y1/prototype/check.ts <LOREHUB_OUT dir>
// Test-only fault injection for negative controls: Y1_CHECK_FAULT=drop-ref | drop-doc | flip-probe
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseUnityYaml, type Doc, type Mapping, type Node } from "./subset.ts";

const FAULT = process.env.Y1_CHECK_FAULT ?? "";
const repeat = (s: string, n: number) => Array(n).fill(s).join(" ");
// Must match LoreHubY1Generator.ProbeStrings.
const PROBES = [
  "World Pass Contract #1", "#hash first", "010", "No", "yes", "y", "~", "null", "true",
  "- dash", "a: b", ": colon first", " leading space", "trailing space ", "tab\there",
  "line1\nline2", "üñí 日本", "'single'", "\"double\"", "{brace}",
  "[bracket]", "*star", "&amp", "!bang", "%pct", "@at", "`tick", "", "---",
  "--- !u!1 &5", "0x3F800000", "1e5", "0e000000000000000", "back\\slash",
  repeat("long words wrap", 30),
  "emoji \u{1F600} here", "cr\rhere", "x".repeat(300),
  " quoted " + repeat("long words wrap", 20),
  "key: value # not a comment", "ends with colon:",
];
// The generator's longs: { long.MaxValue, long.MinValue, 9007199254740993, -1 }, little-endian.
const LONGS_HEX = [2n ** 63n - 1n, -(2n ** 63n), 9007199254740993n, -1n]
  .map((v) => { const b = Buffer.alloc(8); b.writeBigInt64LE(v); return b.toString("hex"); }).join("");

const STEPS = [
  "00-created", "01-resave", "02-rename", "03-reparent", "04-props", "05-components",
  "06-instances", "07-instance-edits", "08-stripped", "09-variant", "10-variant-edit",
  "11a-source-edit", "11b-scene-resave-after-source-edit", "12-reorder",
  "13-revert-rename-instance", "14-delete", "20-session2-resave",
];
const step = (s: string) => STEPS.indexOf(s);
const filesAt = (s: string) =>
  ["Main.unity", "Crate.prefab", "Red.mat", "Data.asset", ...(step(s) >= step("09-variant") ? ["CrateVariant.prefab"] : [])];

// Expected structure of Main.unity and CrateVariant.prefab per step, from the generator's edits.
function expectedMain(s: string) {
  const at = (from: string, to = "20-session2-resave") => step(s) >= step(from) && step(s) <= step(to);
  const names = new Set(["Player", at("02-rename") ? "Boss" : "Enemy"]);
  if (!at("14-delete")) names.add("Eye");
  if (at("07-instance-edits")) names.add("Extra");
  return {
    instances: at("14-delete") ? 1 : at("06-instances") ? 2 : 0,
    stripped: at("07-instance-edits") ? 2 : 0,
    addedGameObjects: at("07-instance-edits") ? 1 : 0,
    addedComponents: at("07-instance-edits") ? 1 : 0,
    removedComponents: at("07-instance-edits", "13-revert-rename-instance") ? 1 : 0,
    removedGameObjects: at("07-instance-edits", "13-revert-rename-instance") ? 1 : 0,
    names,
  };
}
const expectedVariant = (s: string) => ({ instances: 1, stripped: step(s) >= step("10-variant-edit") ? 2 : 0 });

let failures = 0;
const fail = (msg: string) => { failures++; console.log("FAIL " + msg); };

const HEADER = /^--- !u!(\d+) &(-?\d+)( stripped)?$/;
const REF = /\{fileID: (-?\d+)(?:, guid: ([0-9a-f]{32}), type: (\d+))?\}/g;
const INT64 = (t: string) => /^(0|-?[1-9]\d{0,18})$/.test(t) && BigInt(t) >= -(2n ** 63n) && BigInt(t) <= 2n ** 63n - 1n;

const get = (m: Mapping, key: string) => m.entries.find(([k]) => k === key)?.[1];
const scalar = (n: Node | undefined) => (n?.kind === "scalar" ? n.text : undefined);

// References the reader yields, as canonical "id|guid|type" strings (order of keys ignored).
function readerRefs(node: Node, out: string[], where: string): void {
  if (node.kind === "map") {
    const keys = node.entries.map(([k]) => k).sort().join(",");
    if (keys === "fileID" || keys === "fileID,guid,type") {
      const v = (k: string) => scalar(get(node, k));
      const [id, guid, type] = [v("fileID"), v("guid"), v("type")];
      if (id === undefined || !INT64(id)) fail(`${where}: reference fileID not canonical int64: ${id}`);
      if (keys !== "fileID" && (guid === undefined || !/^[0-9a-f]{32}$/.test(guid))) fail(`${where}: reference guid not 32 lowercase hex: ${guid}`);
      if (keys !== "fileID" && (type === undefined || !/^(0|[1-9]\d{0,9})$/.test(type))) fail(`${where}: reference type not decimal: ${type}`);
      out.push(`${id}|${guid ?? ""}|${type ?? ""}`);
      return;
    }
    // A mapping with a fileID key (any case) that is not exactly a reference is malformed, never
    // silently treated as ordinary data (research section 9.4.3). Mappings without one are data.
    if (node.entries.some(([k]) => /^fileid$/i.test(k)))
      fail(`${where}: malformed reference mapping with keys {${keys}}`);
    for (const [, v] of node.entries) readerRefs(v, out, where);
  } else if (node.kind === "seq") for (const v of node.items) readerRefs(v, out, where);
}

function sameMultiset(a: string[], b: string[]): string | null {
  const count = new Map<string, number>();
  for (const x of a) count.set(x, (count.get(x) ?? 0) + 1);
  for (const x of b) count.set(x, (count.get(x) ?? 0) - 1);
  for (const [x, n] of count) if (n !== 0) return `${x} (${n > 0 ? "only in text" : "only in reader"})`;
  return null;
}

const listLength = (d: Doc, key: string) => {
  const mod = get(d.body, "m_Modification");
  const list = mod?.kind === "map" ? get(mod, key) : undefined;
  return list?.kind === "seq" ? list.items.length : 0;
};

const root = process.argv[2];
if (!root || !existsSync(root)) { console.log("FAIL usage: check.ts <existing LOREHUB_OUT dir>"); process.exit(1); }

// 1. completeness
const logPath = path.join(root, "steps.log");
const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
if (!log) fail("steps.log missing or empty");
if (!/serialization ForceText/.test(log)) fail("steps.log does not record Force Text serialization");
for (const line of log.split(/\r?\n/)) if (line.startsWith("REFUSED")) fail(`generator step refused: ${line}`);
for (const s of STEPS) if (!log.split(/\r?\n/).includes(`snapshot ${s}`)) fail(`steps.log lacks "snapshot ${s}"`);

let files = 0, docs = 0, references = 0, beyond53 = 0, probeChecks = 0, ms = 0;
for (const s of STEPS) {
  if (!existsSync(path.join(root, s))) { fail(`missing step directory ${s}`); continue; }
  for (const f of filesAt(s)) {
    const file = path.join(root, s, f);
    if (!existsSync(file)) { fail(`missing ${s}/${f}`); continue; }
    if (!existsSync(file + ".meta")) fail(`missing ${s}/${f}.meta`);
    const src = readFileSync(file, "utf8");
    const t0 = performance.now();
    const r = parseUnityYaml(src);
    ms += performance.now() - t0;
    files++;
    if (!r.ok) { fail(`${s}/${f}: line ${r.line}: ${r.message}`); continue; }
    const parsed = FAULT === "drop-doc" && f === "Main.unity" ? r.docs.slice(1) : r.docs;
    docs += parsed.length;

    // 2. header oracle
    const lines = src.split("\n").map((l) => l.replace(/\r$/, ""));
    const headers = lines.filter((l) => l.startsWith("---"));
    const matched = headers.map((l) => HEADER.exec(l)).filter((m): m is RegExpExecArray => m !== null);
    if (matched.length !== headers.length) fail(`${s}/${f}: ${headers.length - matched.length} '---' lines are not headers`);
    const textDocs = matched.map((m) => `${m[1]}&${m[2]}${m[3] ? "s" : ""}`).join(" ");
    const readerDocs = parsed.map((d) => `${d.classId}&${d.fileId}${d.stripped ? "s" : ""}`).join(" ");
    if (textDocs !== readerDocs) fail(`${s}/${f}: reader documents differ from the header scan`);
    if (new Set(matched.map((m) => m[2])).size !== matched.length) fail(`${s}/${f}: duplicate document fileID`);

    // 3. reference oracle
    const textRefs: string[] = [];
    for (const l of lines) {
      if (l.startsWith("---")) continue;
      for (const m of l.matchAll(REF)) textRefs.push(`${m[1]}|${m[2] ?? ""}|${m[3] ?? ""}`);
    }
    const fileIdTokens = lines.filter((l) => !l.startsWith("---")).join("\n").match(/fileID/gi)?.length ?? 0;
    if (fileIdTokens !== textRefs.length) fail(`${s}/${f}: ${fileIdTokens - textRefs.length} fileID occurrences are not canonical references`);
    const found: string[] = [];
    for (const d of parsed) readerRefs(d.body, found, `${s}/${f} &${d.fileId}`);
    if (FAULT === "drop-ref" && found.length) found.pop();
    const diff = sameMultiset(textRefs, found);
    if (diff) fail(`${s}/${f}: references differ from the text scan: ${diff}`);
    if (!found.length) fail(`${s}/${f}: no references found`);
    references += found.length;
    for (const x of [...matched.map((m) => m[2]!), ...found.map((r) => r.split("|")[0]!)]) {
      if (BigInt(x) > 2n ** 53n || BigInt(x) < -(2n ** 53n)) beyond53++;
    }

    // 4. value oracle
    if (f === "Data.asset") {
      const body = parsed[0]!.body;
      const probes = get(body, "probes");
      const got = probes?.kind === "seq" ? probes.items.map((n) => scalar(n) ?? "<not scalar>") : [];
      if (FAULT === "flip-probe" && got.length) got[0] = "World Pass Contract";
      if (got.length !== PROBES.length) fail(`${s}/Data.asset: ${got.length} probes, expected ${PROBES.length}`);
      PROBES.forEach((want, k) => { probeChecks++; if (got[k] !== want) fail(`${s}/Data.asset probe ${k}: got ${JSON.stringify(got[k])} want ${JSON.stringify(want)}`); });
      if (scalar(get(body, "bigValue")) !== "9007199254740993") fail(`${s}/Data.asset: bigValue`);
      if (scalar(get(body, "longs")) !== LONGS_HEX) fail(`${s}/Data.asset: longs hex differs from the C# values`);
      if (scalar(get(body, "count")) !== (step(s) >= step("04-props") ? "4" : "3")) fail(`${s}/Data.asset: count`);
    }

    // 5. structure oracle
    if (f === "Main.unity" || f === "CrateVariant.prefab") {
      const exp = f === "Main.unity" ? expectedMain(s) : { ...expectedVariant(s), names: undefined };
      const instances = parsed.filter((d) => d.type === "PrefabInstance");
      const stripped = parsed.filter((d) => d.stripped);
      if (instances.length !== exp.instances) fail(`${s}/${f}: ${instances.length} PrefabInstances, expected ${exp.instances}`);
      if (stripped.length !== exp.stripped) fail(`${s}/${f}: ${stripped.length} stripped documents, expected ${exp.stripped}`);
      for (const d of stripped) {
        const keys = d.body.entries.map(([k]) => k).sort().join(",");
        if (keys !== "m_CorrespondingSourceObject,m_PrefabAsset,m_PrefabInstance") fail(`${s}/${f}: stripped &${d.fileId} has fields ${keys}`);
      }
      if ("addedGameObjects" in exp) {
        const sum = (k: string) => instances.reduce((n, d) => n + listLength(d, k), 0);
        for (const [k, want] of [["m_AddedGameObjects", exp.addedGameObjects], ["m_AddedComponents", exp.addedComponents],
          ["m_RemovedComponents", exp.removedComponents], ["m_RemovedGameObjects", exp.removedGameObjects]] as const) {
          if (sum(k) !== want) fail(`${s}/${f}: ${sum(k)} ${k} entries, expected ${want}`);
        }
        const names = new Set(parsed.filter((d) => d.type === "GameObject" && !d.stripped).map((d) => scalar(get(d.body, "m_Name"))));
        if ([...names].sort().join() !== [...exp.names!].sort().join()) fail(`${s}/${f}: GameObjects ${[...names].sort().join()} expected ${[...exp.names!].sort().join()}`);
      }
    }
  }
}
const expectedFiles = STEPS.reduce((n, s) => n + filesAt(s).length, 0);
if (files !== expectedFiles) fail(`read ${files} files, expected ${expectedFiles}`);
console.log(`editor files: ${files}/${expectedFiles}, ${docs} documents, ${references} references (equal to the text scan), ${beyond53} ids beyond 2^53, ${probeChecks} probe comparisons, ${ms.toFixed(1)} ms`);

// 6. hostile inputs
const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!114 &1\nMonoBehaviour:\n";
const hostile: Array<[string, string]> = [
  ["anchor", HEAD + "  a: &x [1]\n"],
  ["alias", HEAD + "  a: *x\n"],
  ["block scalar", HEAD + "  a: |\n    text\n"],
  ["tag in body", HEAD + "  a: !!str 1\n"],
  ["fileID beyond int64", "--- !u!1 &9223372036854775808\nGameObject:\n  m_Name: a\n"],
  ["non-canonical fileID", "--- !u!1 &007\nGameObject:\n  m_Name: a\n"],
  ["unterminated quote", HEAD + "  a: 'open\n"],
  ["depth limit", HEAD + "  a: " + "[".repeat(100) + "]".repeat(100) + "\n"],
  ["junk before header", "hello\n--- !u!1 &1\nGameObject:\n  m_Name: a\n"],
];
for (const [name, src] of hostile) {
  const r = parseUnityYaml(src);
  if (r.ok) fail(`hostile input accepted: ${name}`);
  else console.log(`refused ${name}: line ${r.line}: ${r.message}`);
}
console.log(failures ? `${failures} failures` : "all checks passed");
process.exitCode = failures ? 1 : 0;
