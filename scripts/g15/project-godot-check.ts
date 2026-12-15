// G1.5 PR 4a replay acceptance (docs/design/replay-findings-bulk-plan.md, section 8, PR 4a): for every
// stored report of one processor version in one repository's report directory, counts the
// project.godot files godot-diff compared, their rows by kind and operation, notes and cut texts,
// and checks that their stored records validate. With --api, it also runs a coverage check that
// does not use LoreHub's parser: both versions of each file are fetched through the API, split into
// settings by lines alone (a `[section]` line, a line starting a `key=`, the rest continuing the
// value), and every setting whose text differs must be named by a row; every row must name such a
// setting. Settings whose text differs with no row are counted (formatting-only differences).
//
// It prints aggregate counts only: no paths, names, values or messages, so it can run against a
// private replay and its output can be shared. Read-only: it only reads the store and sends GETs.
//
//   node --experimental-strip-types --no-warnings scripts/g15/project-godot-check.ts \
//     --store <report store>/<server id>/<repository id> [--version 8] [--api http://127.0.0.1:4300 --server local --repo <name>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateRecords } from "../../packages/report-store/src/index.ts";

const opt = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const store = opt("--store"), version = opt("--version") ?? "8", api = opt("--api"), server = opt("--server"), repo = opt("--repo");
if (!store) {
  console.error("usage: project-godot-check.ts --store <repository report directory> [--version 8] [--api <url> --server <id> --repo <name>]");
  process.exit(2);
}
const PROJECT = /(?:^|\/)project\.godot$/i;
const add = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };

/** Settings by full name, as text blocks, read by lines only (not LoreHub's parser). */
function blocks(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let section = "", current: string | null = null;
  for (const line of text.replace(/\r/g, "").split("\n")) {
    if (/^\s*;/.test(line) || line.trim() === "") continue;
    const head = /^\[(.*)\]\s*$/.exec(line);
    if (head) { section = head[1]!.trim(); current = null; continue; }
    const key = /^([^\s;"[\]{},=][^=]*)=(.*)$/.exec(line);
    if (key) {
      current = section ? `${section}/${key[1]}` : key[1]!;
      out.set(current, key[2]!);
      continue;
    }
    if (current !== null) out.set(current, `${out.get(current)}\n${line}`);
  }
  return out;
}

const out = {
  revisions: 0, files: 0, outcomes: {} as Record<string, number>, rows: 0, rowsByKind: {} as Record<string, number>,
  filesWithNoRows: 0, warnings: 0, partialReasons: 0, textCut: 0, sameDescriptionNotes: 0, unnamedKeys: 0,
  records: {} as Record<string, number>,
  coverage: api ? { filesChecked: 0, settingsChanged: 0, settingsNamedByARow: 0, settingsNotNamed: 0, rowsNamingNoChangedSetting: 0, fetchFailures: 0 } : null,
};

for (const rev of readdirSync(store).sort()) {
  const file = join(store, rev, `${version}.json`);
  if (!existsSync(file)) continue;
  out.revisions++;
  const envelope = JSON.parse(readFileSync(file, "utf8"));
  const report = envelope.report;
  for (const f of report.files) {
    if (!PROJECT.test(f.path) || f.processing.handler !== "godot-diff") continue;
    out.files++;
    const p = f.processing, o = p.output;
    add(out.outcomes, p.status === "diffed" ? o.status : p.code);
    if (p.status !== "diffed") continue;
    const changes = o.result.changes as { op: string; kind: string; text: string }[];
    out.rows += changes.length;
    if (!changes.length) out.filesWithNoRows++;
    for (const c of changes) {
      add(out.rowsByKind, `${c.kind} ${c.op}`);
      if (c.text.endsWith("…")) out.textCut++;
      if (c.text.includes("has the same description")) out.sameDescriptionNotes++;
      if (/\bkey [0-9]+\b/.test(c.text)) out.unnamedKeys++;
    }
    out.warnings += o.warnings.length;
    out.partialReasons += o.result.partialReasons?.length ?? 0;
    const records = f.records;
    add(out.records, records === undefined ? "absent" : validateRecords(records, p) ? "valid" : "invalid");

    if (out.coverage && f.kind === "modified" && report.revision.base) {
      const get = async (r: string) => {
        const res = await fetch(`${api}/api/repos/${encodeURIComponent(server!)}/${encodeURIComponent(repo!)}/blob/${r}?path=${encodeURIComponent(f.path)}`);
        if (!res.ok) throw new Error(String(res.status));
        return res.text();
      };
      let a: Map<string, string>, b: Map<string, string>;
      try {
        [a, b] = [blocks(await get(report.revision.base)), blocks(await get(report.revision.id))];
      } catch {
        out.coverage.fetchFailures++;
        continue;
      }
      out.coverage.filesChecked++;
      const changed = [...new Set([...a.keys(), ...b.keys()])].filter(n => a.get(n) !== b.get(n));
      // How a row names a setting: "[section] key", "[input] action", "[autoload] name", "key:" at the top.
      const names = (n: string) => {
        const i = n.indexOf("/");
        if (i < 0) return [`${n}: `];
        const section = n.slice(0, i), key = n.slice(i + 1);
        return [`[${section}] ${key}:`, `[${section}] ${key} `];
      };
      const named = (n: string) => changes.some(c => names(n).some(s => c.text.startsWith(s)) || (n.startsWith("autoload/") && c.text.startsWith("[autoload] load order")));
      for (const n of changed) {
        out.coverage.settingsChanged++;
        if (named(n)) out.coverage.settingsNamedByARow++;
        else out.coverage.settingsNotNamed++;
      }
      for (const c of changes) if (!changed.some(n => names(n).some(s => c.text.startsWith(s)) || (c.text.startsWith("[autoload] load order") && n.startsWith("autoload/")))) out.coverage.rowsNamingNoChangedSetting++;
    }
  }
}
console.log(JSON.stringify(out, null, 2));
