// G1.5 PR 3 replay acceptance (docs/design/replay-findings-bulk-plan.md, section 8, PR 3): runs the
// web app's own change-view model (apps/web/src/lib) over every report the API serves for a list of
// revisions, and checks that each engine-format file renders sectioned, with the Blueprint
// grouping, or explicitly flat with a reason, and that no change row is lost: every row sent is
// placed exactly once, and rows sent + rows not sent = eventCount.
//
// It prints aggregate counts only: no paths, names, values or messages, so it can run against a
// private replay and its output can be shared. Read-only: it only sends GET requests.
//
//   node --experimental-strip-types --no-warnings scripts/g15/change-view-check.ts \
//     --api http://127.0.0.1:4300 --server local --repo <name> --revisions <file of hashes>
import { readFileSync } from "node:fs";
import type { ReportLookup, RevisionDetail } from "../../packages/api-types/src/index.ts";
import { accountsForEveryRow, buildFileView, editorOnlyLines, isEngineHandler, planIndexes, planOf } from "../../apps/web/src/lib/changeview.ts";
import { commitIncomplete, commitSignals, coverageIncomplete, fileSignals, reconcile } from "../../apps/web/src/lib/report.ts";
import { sidecarOwners } from "../../apps/web/src/lib/sidecars.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${name}`);
  return process.argv[i + 1]!;
};
const api = arg("--api"), server = arg("--server"), repo = arg("--repo");
const revisions = readFileSync(arg("--revisions"), "utf8").split(/\r?\n/).map(s => s.trim()).filter(s => /^[0-9a-f]{64}$/.test(s));

const add = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const get = async <T>(path: string): Promise<T> => {
  const res = await fetch(`${api}${path}`);
  if (!res.ok) throw new Error(`GET ${res.status}`);
  return res.json() as Promise<T>;
};
const base = `/api/repos/${encodeURIComponent(server)}/${encodeURIComponent(repo)}/revisions`;

const out = {
  revisions: 0, reportStates: {} as Record<string, number>, processorVersions: {} as Record<string, number>, responsesLimited: 0,
  commits: { incompleteBefore: 0, incompleteAfter: 0, withGeneric: 0 },
  files: {} as Record<string, Record<string, number>>,
  rows: { eventCount: 0, sent: 0, notSent: 0, notStoredByHandler: 0, placed: 0, accountingFailures: 0, folded: 0, folds: 0, sectionFolded: 0, sectionFolds: 0, inSections: 0, blueprint: 0, other: 0, editorOnly: 0, withoutRecord: 0, reworded: 0, original: 0 },
  signals: { complete: 0, generic: 0, incompleteTyped: 0, incompleteUnknown: 0 },
  sidecars: { nested: 0, standalone: 0 },
};

for (const rev of revisions) {
  const [detail, lookup] = await Promise.all([get<RevisionDetail>(`${base}/${rev}`), get<ReportLookup>(`${base}/${rev}/report`)]);
  out.revisions++;
  add(out.reportStates, lookup.state);
  const owners = sidecarOwners(detail.changes);
  detail.changes.forEach((c, i) => { if (/\.(meta|import|uid)$/.test(c.path)) add(out.sidecars, owners[i]! >= 0 ? "nested" : "standalone"); });
  if (lookup.state !== "available") continue;
  const r = lookup.report;
  add(out.processorVersions, r.processor.version);
  if (r.limited) out.responsesLimited++;
  const rec = reconcile(detail, lookup);
  if (rec.state !== "available") continue;
  const mismatched = rec.unmatched.length + rec.disagreeing.length + rec.absent.length > 0;
  const sig = commitSignals(rec, detail.changes);
  if (coverageIncomplete(r) || detail.incomplete || mismatched) out.commits.incompleteBefore++;
  if (commitIncomplete(sig) || detail.incomplete || mismatched) out.commits.incompleteAfter++;
  if (sig.generic > 0) out.commits.withGeneric++;
  for (const f of r.files) {
    if (!f.semantic || !isEngineHandler(f.handler) || f.processing !== "diffed") continue;
    const s = f.semantic;
    const counts = (out.files[f.handler] ??= {});
    add(counts, "files");
    const v = buildFileView(f);
    add(counts, `records:${v.records}`);
    add(counts, v.mode === "flat" ? `flat:${v.reason ?? "no rows"}` : v.mode);
    if (v.mode === "flat" && v.reason === null && v.rows.length > 0) add(counts, "FLAT WITHOUT REASON");
    const fs = fileSignals(f);
    if (fs.generic) out.signals.generic++;
    else if (fs.completeness?.state === "complete") out.signals.complete++;
    else if (fs.completeness?.state === "incomplete") out.signals[fs.completeness.codes ? "incompleteTyped" : "incompleteUnknown"]++;

    const rows = out.rows;
    rows.eventCount += s.eventCount;
    rows.sent += v.rows.length;
    rows.notSent += s.eventCount - s.eventsShown;
    rows.notStoredByHandler += s.eventsNotStored;
    // What is drawn (F175): every row sent exactly once, in the table or the editor-only block.
    const plan = planOf(v, s);
    const drawn = [...planIndexes(plan), ...planIndexes(editorOnlyLines(v))].sort((a, b) => a - b);
    const drawnOnce = drawn.length === v.rows.length && drawn.every((n, i) => n === v.rows[i]!.index);
    if (v.rows.length !== s.eventsShown || s.eventsShown > s.eventCount || !accountsForEveryRow(v) || !drawnOnce) rows.accountingFailures++;
    for (const fold of v.folds) { rows.folds++; rows.folded += fold.rows.length; }
    type G = typeof v.categories[number]["groups"][number];
    const sectionFolds = (fs: typeof v.folds) => { for (const fold of fs) { rows.sectionFolds++; rows.sectionFolded += fold.rows.length; } };
    const walkFolds = (g: G) => { sectionFolds(g.folds); g.children.forEach(walkFolds); };
    for (const c of v.categories) { sectionFolds(c.folds); c.groups.forEach(walkFolds); }
    const inGroups = (gs: G[]): number => gs.reduce((n, g) => n + g.rows.length + inGroups(g.children), 0);
    rows.inSections += v.categories.reduce((n, c) => n + inGroups(c.groups), 0);
    rows.blueprint += v.blueprint.length;
    rows.other += v.other.length;
    rows.editorOnly += v.editorOnly.length;
    rows.withoutRecord += v.withoutRecord;
    rows.placed += v.folds.reduce((n, fold) => n + fold.rows.length, 0) + v.categories.reduce((n, c) => n + c.total, 0) + v.blueprint.length + v.other.length + v.editorOnly.length;
    // Rows drawn on their own: worded only where drawn in a section (F174), else original text.
    // Folded rows are counted under folded and sectionFolded, so the four add up to sent.
    for (const l of plan) if (l.t === "row" || l.t === "event") rows[l.t === "row" && l.words ? "reworded" : "original"]++;
    rows.original += v.editorOnly.length;
  }
}
console.log(JSON.stringify(out, null, 2));
