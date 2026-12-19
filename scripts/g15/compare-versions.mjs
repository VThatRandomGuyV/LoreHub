// Compares the stored reports of two processor versions for every revision of one repository
// that has both (G1.5 replay acceptance, design section 8). It prints counts only: no paths,
// names, values or reason texts, so it can run on a private store and its output can be shared.
// Reasons are counted by kind: the two fixed reasons of processor version 6, or "other".
//
//   node scripts/g15/compare-versions.mjs <report store>/<server id>/<repository id> [old] [new]
//
// [old] and [new] default to 5 and 6. Read-only: it never writes to the store.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const [dir, oldV = "5", newV = "6"] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node scripts/g15/compare-versions.mjs <repository report directory> [old] [new]");
  process.exit(2);
}
const ENGINE = new Set(["unity-diff", "godot-diff", "uasset-diff", "unreal-config-diff"]);
const outcome = p => (p.status === "diffed" ? p.output?.status : p.code) ?? "unknown";
const reasonKind = r => (r.startsWith("field not compared: ") ? "field not compared" : r.startsWith("tile data not decoded: ") ? "tile data not decoded" : "other");
const add = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const read = f => JSON.parse(readFileSync(f, "utf8")).report;

let revisions = 0, sameSummary = 0;
const reports = { old: {}, new: {} }, files = { old: {}, new: {} }, transitions = {}, reasons = {}, summaryDiffers = {};
for (const rev of readdirSync(dir).sort()) {
  const fa = join(dir, rev, `${oldV}.json`), fb = join(dir, rev, `${newV}.json`);
  if (!existsSync(fa) || !existsSync(fb)) continue;
  revisions++;
  const a = read(fa), b = read(fb);
  add(reports.old, a.status); add(reports.new, b.status);
  const before = new Map(a.files.map(f => [`${f.kind}\0${f.path}`, f]));
  if (a.files.length !== b.files.length) add(transitions, "file list length differs");
  for (const f of b.files) {
    const o = before.get(`${f.kind}\0${f.path}`);
    if (!o) { add(transitions, "file only in the new report"); continue; }
    const handler = f.processing.handler ?? o.processing.handler;
    if (!ENGINE.has(handler)) {
      if (JSON.stringify(o.processing) !== JSON.stringify(f.processing)) add(transitions, "non-engine file processed differently");
      continue;
    }
    const s0 = outcome(o.processing), s1 = outcome(f.processing);
    add(files.old, `${handler} ${s0}`); add(files.new, `${handler} ${s1}`);
    add(transitions, `${handler} ${s0} -> ${s1}`);
    for (const r of f.processing.output?.result?.partialReasons ?? []) add(reasons, `${handler} ${s0} -> ${s1}: ${reasonKind(r)}`);
    if (s0 === s1) {
      if (JSON.stringify(o.processing.output?.summary) === JSON.stringify(f.processing.output?.summary)) sameSummary++;
      else {
        const tiles = (f.processing.output?.result?.changes ?? []).some(c => c?.field?.startsWith("tile_map_data"));
        add(summaryDiffers, `${handler} ${s0}${tiles ? ", has tile_map_data changes" : ""}`);
      }
    }
  }
}
console.log(`revisions with versions ${oldV} and ${newV}: ${revisions}`);
console.log(`report status: ${oldV} ${JSON.stringify(reports.old)}, ${newV} ${JSON.stringify(reports.new)}`);
console.log(`engine files: ${oldV} ${JSON.stringify(files.old)}, ${newV} ${JSON.stringify(files.new)}`);
console.log(`transitions: ${JSON.stringify(transitions)}`);
console.log(`same outcome and summary: ${sameSummary}; same outcome, summary differs: ${JSON.stringify(summaryDiffers)}`);
console.log(`partial reasons in version ${newV}, by kind: ${JSON.stringify(reasons)}`);
