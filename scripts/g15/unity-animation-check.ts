// G1.5 PR 4c replay acceptance (docs/design/replay-findings-bulk-plan.md, section 8, PR 4c): for every
// stored report of one processor version in one repository's report directory, counts the `.anim` and
// `.controller` files by handler and outcome, the rows unity-diff stored by kind and operation, notes
// and cut texts, and checks that their stored records validate. With --api, it also runs the coverage
// oracle of unity-animation-oracle.ts, which does not use LoreHub's reader: both versions of each
// file are fetched through the API, split into documents, curves and events by plain lines, and the
// stored records are matched to the changed units by exact identity. That is coverage. The direct
// value check (checkValues) then compares each exact changed value with the value written at the
// same place in each raw version. Both run on the stored records and, apart, on the records the
// current unity-diff computes from the same two versions (`current`), so a report stored by an
// earlier build is not taken for this one's output.
//
// It prints aggregate counts only: no paths, names, values or messages, so it can run against a
// private replay and its output can be shared. Read-only: it only reads the store and sends GETs.
//
//   node --experimental-strip-types --no-warnings scripts/g15/unity-animation-check.ts \
//     --store <report store>/<server id>/<repository id> [--version 10] [--api http://127.0.0.1:4300 --server local --repo <name>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UNITY_ANIMATION_PATH, validateRecords } from "../../packages/report-store/src/index.ts";
import { unityHandler } from "../../packages/unity-diff/src/index.ts";
import { checkFile, checkValues, emptyCoverage, emptyValueCheck, type Coverage } from "./unity-animation-oracle.ts";

const opt = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const store = opt("--store"), version = opt("--version") ?? "10", api = opt("--api"), server = opt("--server"), repo = opt("--repo");
if (!store) {
  console.error("usage: unity-animation-check.ts --store <repository report directory> [--version 10] [--api <url> --server <id> --repo <name>]");
  process.exit(2);
}
const add = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };

const out = {
  revisions: 0,
  /** Every `.anim` / `.controller` file in the reports, by extension, kind, handler and outcome. */
  animationFiles: {} as Record<string, number>,
  files: 0, outcomes: {} as Record<string, number>, rows: 0, rowsByKind: {} as Record<string, number>,
  filesWithNoRows: 0, warnings: 0, partialReasons: 0, limitations: {} as Record<string, number>, recordsTextCut: 0,
  records: {} as Record<string, number>,
  coverage: api ? { filesChecked: 0, filesWithoutValidRecords: 0, fetchFailures: 0, omittedChanges: 0, ...emptyCoverage() } as Coverage & { filesChecked: number; filesWithoutValidRecords: number; fetchFailures: number; omittedChanges: number } : null,
  values: api ? emptyValueCheck() : null,
  current: api ? { statuses: {} as Record<string, number>, rows: 0, coverage: emptyCoverage(), values: emptyValueCheck() } : null,
};

for (const rev of readdirSync(store).sort()) {
  const file = join(store, rev, `${version}.json`);
  if (!existsSync(file)) continue;
  out.revisions++;
  const report = JSON.parse(readFileSync(file, "utf8")).report;
  for (const f of report.files) {
    if (!UNITY_ANIMATION_PATH.test(f.path)) continue;
    const p = f.processing;
    add(out.animationFiles, `${f.path.slice(f.path.lastIndexOf(".")).toLowerCase()} ${f.kind} ${p.handler ?? "-"} ${p.status === "diffed" ? p.output.status : p.code}`);
    if (p.handler !== "unity-diff") continue;
    out.files++;
    const o = p.output;
    add(out.outcomes, p.status === "diffed" ? o.status : p.code);
    if (p.status !== "diffed") continue;
    const changes = o.result.changes as { op: string; kind: string }[];
    out.rows += changes.length;
    if (!changes.length) out.filesWithNoRows++;
    for (const c of changes) add(out.rowsByKind, `${c.kind} ${c.op}`);
    out.warnings += o.warnings.length;
    out.partialReasons += o.result.partialReasons?.length ?? 0;
    for (const l of o.limitations ?? []) add(out.limitations, l.code, l.count);
    const records = f.records;
    const valid = records !== undefined && validateRecords(records, p);
    add(out.records, records === undefined ? "absent" : valid ? "valid" : "invalid");
    if (valid) out.recordsTextCut += records.filter((r: { textCut?: boolean }) => r.textCut).length;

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
      checkFile(a, b, records, out.coverage, !o.result.omittedChanges);
      out.coverage.omittedChanges += o.result.omittedChanges ?? 0;
      checkValues(a, b, records, out.values!);
      const now = unityHandler.diff(new TextEncoder().encode(a), new TextEncoder().encode(b), f.path);
      const result = now.result as { changes: unknown[]; omittedChanges?: number };
      add(out.current!.statuses, now.status);
      out.current!.rows += result.changes.length;
      checkFile(a, b, now.records ?? [], out.current!.coverage, !result.omittedChanges);
      checkValues(a, b, now.records ?? [], out.current!.values);
    }
  }
}
console.log(JSON.stringify(out, null, 2));
