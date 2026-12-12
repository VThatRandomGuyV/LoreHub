// Track Y1 feasibility check (research only): parses every editor snapshot with the
// prototype subset reader and checks it against facts known independently of the reader:
// - Data.asset `probes` must decode to exactly the strings the generator wrote (C# oracle);
// - every reference keeps its fileID as text, including values beyond 2^53;
// - hostile inputs are refused with an error, never expanded.
//
//   node scripts/unity-y1/prototype/check.ts <LOREHUB_OUT dir>
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseUnityYaml, type Node } from "./subset.ts";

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

let failures = 0;
const fail = (msg: string) => { failures++; console.log("FAIL " + msg); };

function refs(node: Node, out: string[]): void {
  if (node.kind === "map") {
    const keys = node.entries.map(([k]) => k).join(",");
    if (keys === "fileID" || keys === "fileID,guid,type") {
      for (const [, v] of node.entries) if (v.kind !== "scalar") fail("reference field is not a scalar");
      out.push(node.entries.map(([, v]) => (v.kind === "scalar" ? v.text : "?")).join("/"));
    }
    for (const [, v] of node.entries) refs(v, out);
  } else if (node.kind === "seq") for (const v of node.items) refs(v, out);
}

const root = process.argv[2];
if (!root) throw new Error("usage: check.ts <dir>");
let files = 0, docs = 0, references = 0, bytes = 0, ms = 0, beyond53 = 0;
for (const step of readdirSync(root).filter((d) => /^\d/.test(d)).sort()) {
  for (const f of readdirSync(path.join(root, step)).filter((f) => /\.(unity|prefab|mat|asset)$/.test(f))) {
    const file = path.join(root, step, f);
    const src = readFileSync(file, "utf8");
    bytes += statSync(file).size;
    const t0 = performance.now();
    const r = parseUnityYaml(src);
    ms += performance.now() - t0;
    files++;
    if (!r.ok) { fail(`${step}/${f}: line ${r.line}: ${r.message}`); continue; }
    docs += r.docs.length;
    const ids = new Set<string>();
    for (const d of r.docs) {
      if (ids.has(d.fileId)) fail(`${step}/${f}: duplicate fileID ${d.fileId}`);
      ids.add(d.fileId);
      if (BigInt(d.fileId) > 2n ** 53n || BigInt(d.fileId) < -(2n ** 53n)) beyond53++;
      const found: string[] = [];
      refs(d.body, found);
      references += found.length;
      for (const ref of found) {
        const id = ref.split("/")[0]!;
        if (!/^-?\d+$/.test(id)) fail(`${step}/${f}: reference fileID not decimal text: ${ref}`);
        if (BigInt(id) > 2n ** 53n || BigInt(id) < -(2n ** 53n)) beyond53++;
      }
    }
    if (f === "Data.asset") {
      const probes = r.docs[0]!.body.entries.find(([k]) => k === "probes")?.[1];
      if (!probes || probes.kind !== "seq") { fail(`${step}/Data.asset: no probes`); continue; }
      const got = probes.items.map((n) => (n.kind === "scalar" ? n.text : "<not scalar>"));
      if (got.length !== PROBES.length) fail(`${step}/Data.asset: ${got.length} probes, expected ${PROBES.length}`);
      PROBES.forEach((want, k) => { if (got[k] !== want) fail(`${step}/Data.asset probe ${k}: got ${JSON.stringify(got[k])} want ${JSON.stringify(want)}`); });
    }
  }
}
console.log(`editor files: ${files} files, ${docs} documents, ${references} references, ${beyond53} ids beyond 2^53, ${(bytes / 1024).toFixed(0)} KiB in ${ms.toFixed(1)} ms`);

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
