// G1.5 PR 4a replay acceptance (docs/design/replay-findings-bulk-plan.md, section 8, PR 4a): for every
// stored report of one processor version in one repository's report directory, counts the
// project.godot files godot-diff compared, their rows by kind and operation, notes and cut texts,
// and checks that their stored records validate. With --api, it also runs the coverage oracle of
// project-godot-oracle.ts, which does not use LoreHub's parser: both versions of each file are
// fetched through the API and split into settings by lines, and the stored records are matched to
// the changed settings by exact identity (F180). Changed settings and records are counted
// separately, and a setting no record names is told apart as formatting-only, uncheckable or
// missing; the autoload load order is checked on its own.
//
// It prints aggregate counts only: no paths, names, values or messages, so it can run against a
// private replay and its output can be shared. Read-only: it only reads the store and sends GETs.
//
//   node --experimental-strip-types --no-warnings scripts/g15/project-godot-check.ts \
//     --store <report store>/<server id>/<repository id> [--version 8] [--api http://127.0.0.1:4300 --server local --repo <name>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateRecords } from "../../packages/report-store/src/index.ts";
import { checkFile, emptyCoverage, type Coverage } from "./project-godot-oracle.ts";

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

const out = {
  revisions: 0, files: 0, outcomes: {} as Record<string, number>, rows: 0, rowsByKind: {} as Record<string, number>,
  filesWithNoRows: 0, warnings: 0, partialReasons: 0, recordsTextCut: 0, sameDescriptionNotes: 0, numberedLabelNotes: 0, unnamedKeys: 0,
  records: {} as Record<string, number>,
  coverage: api ? { filesChecked: 0, filesWithoutValidRecords: 0, fetchFailures: 0, ...emptyCoverage() } as Coverage & { filesChecked: number; filesWithoutValidRecords: number; fetchFailures: number } : null,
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
      if (c.text.includes("has the same description")) out.sameDescriptionNotes++;
      if (c.text.includes("numbered to tell them apart")) out.numberedLabelNotes++;
      if (/\bkey [0-9]+\b/.test(c.text)) out.unnamedKeys++;
    }
    out.warnings += o.warnings.length;
    out.partialReasons += o.result.partialReasons?.length ?? 0;
    const records = f.records;
    const valid = records !== undefined && validateRecords(records, p);
    add(out.records, records === undefined ? "absent" : valid ? "valid" : "invalid");
    if (valid) out.recordsTextCut += records.filter(r => r.textCut).length;

    if (out.coverage && f.kind === "modified" && report.revision.base) {
      if (!valid) {
        out.coverage.filesWithoutValidRecords++;
        continue;
      }
      const get = async (r: string) => {
        const res = await fetch(`${api}/api/repos/${encodeURIComponent(server!)}/${encodeURIComponent(repo!)}/blob/${r}?path=${encodeURIComponent(f.path)}`);
        if (!res.ok) throw new Error(String(res.status));
        return res.text();
      };
      let a: string, b: string;
      try {
        [a, b] = [await get(report.revision.base), await get(report.revision.id)];
      } catch {
        out.coverage.fetchFailures++;
        continue;
      }
      out.coverage.filesChecked++;
      checkFile(a, b, records, out.coverage, o.status === "ok");
    }
  }
}
console.log(JSON.stringify(out, null, 2));
