// LoreHub Track Y1 research helper (not production code): summarizes the generator's
// snapshots. For each pair of consecutive steps and each file, lists the documents
// (by exact fileID text) that appeared or disappeared and the ones whose class changed.
// It reads document headers only; it is not a YAML parser.
//
//   node scripts/unity-y1/analyze.ts <LOREHUB_OUT dir>
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

const HEADER = /^--- !u!(\d+) &(-?\d+)( stripped)?$/;

function documents(file: string): Map<string, string> {
  const docs = new Map<string, string>();
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER.exec(lines[i]!);
    if (!m) continue;
    const type = (lines[i + 1] ?? "").replace(/:$/, "");
    const name = /^\s+m_Name: (.*)$/.exec(lines.slice(i + 2, i + 20).find((l) => /^\s+m_Name: /.test(l)) ?? "");
    const label = `${type}${m[3] ? " (stripped)" : ""}${type === "GameObject" && name ? " " + name[1] : ""}`;
    if (docs.has(m[2]!)) console.log(`  DUPLICATE fileID ${m[2]} in ${file}`);
    docs.set(m[2]!, label);
  }
  return docs;
}

const root = process.argv[2];
if (!root) throw new Error("usage: analyze.ts <dir>");
const steps = readdirSync(root).filter((d) => /^\d/.test(d)).sort();
const files = ["Main.unity", "Crate.prefab", "CrateVariant.prefab", "Red.mat", "Data.asset"];
for (let s = 1; s < steps.length; s++) {
  for (const f of files) {
    const a = path.join(root, steps[s - 1]!, f);
    const b = path.join(root, steps[s]!, f);
    if (!existsSync(a) || !existsSync(b)) continue;
    const da = documents(a);
    const db = documents(b);
    const removed = [...da].filter(([id]) => !db.has(id));
    const added = [...db].filter(([id]) => !da.has(id));
    const reclassed = [...db].filter(([id, l]) => da.has(id) && da.get(id) !== l);
    if (!removed.length && !added.length && !reclassed.length) continue;
    console.log(`${steps[s - 1]} -> ${steps[s]} ${f}`);
    for (const [id, l] of removed) console.log(`  - ${id} ${l}`);
    for (const [id, l] of added) console.log(`  + ${id} ${l}`);
    for (const [id, l] of reclassed) console.log(`  ~ ${id} ${da.get(id)} => ${l}`);
  }
}
