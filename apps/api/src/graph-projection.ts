/**
 * What the API sends of stored Blueprint graph views (docs/design/blueprint-graph-visualization.md,
 * sections 5.5 and 5.8; docs/report-api.md, "Graph views"). Built from one validated stored report:
 * never a parse of an asset, never raw events or snapshots.
 *
 * - The index lists one entry's stored views (headers, event counts, coverage) and its omissions.
 * - A view answer carries the stored view's two sides (validated with exact keys at every level),
 *   the highlight projection computed from the entry's stored events (report-store), and those
 *   events as display text with how far each is located. The views and marks are sized first; the
 *   events then fill what is left of `maxResponseBytes`, as the summary projection fills its text.
 *
 * The caps make two sides and their largest marks fit the default 4 MiB response (a test checks
 * the worst case). A lower configured `maxResponseBytes` can make a view too large to show:
 * `too_large`, never a cut view.
 */
import type { GraphEvent, GraphHeader, GraphIndex, GraphViewAnswer, GraphViewMissingReason } from "@lorehub/api-types";
import type { FileReport } from "@lorehub/core";
import {
  graphEventCounts, graphHighlights, mayCarryGraphViews, validateGraphViewSection,
  type StoredGraphView, type StoredGraphViewSection, type StoredReport,
} from "@lorehub/report-store";
import { cutDisplay, type ProjectionLimits } from "./report-projection.ts";

export type GraphAnswer =
  | { kind: "body"; body: Buffer }
  | { kind: "graph_missing"; reason: GraphViewMissingReason }
  | { kind: "too_large" };

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const sectionOf = (file: FileReport): unknown => (file as FileReport & { graphViews?: unknown }).graphViews;

/** The entry's validated section, or why there is none to serve. `malformed`: paths validation listed. */
export function entrySection(stored: StoredReport, malformed: ReadonlySet<string>, entry: number): { file: FileReport; section: StoredGraphViewSection } | { reason: GraphViewMissingReason } {
  const files = stored.report.files;
  if (!Number.isSafeInteger(entry) || entry < 0 || entry >= files.length) return { reason: "no_such_entry" };
  const file = files[entry]!;
  if (file.processing.output !== undefined && malformed.has(file.path)) return { reason: "malformed_output" };
  if (!mayCarryGraphViews(file.processing)) return { reason: "not_eligible" };
  const section = sectionOf(file);
  if (section === undefined) return { reason: files.some(f => sectionOf(f) !== undefined) ? "not_stored" : "no_views_in_report" };
  return validateGraphViewSection(section).ok ? { file, section: section as StoredGraphViewSection } : { reason: "graph_views_invalid" };
}

const identity = (stored: StoredReport, entry: number, file: FileReport) => ({
  repositoryId: stored.key.repositoryId, revision: stored.key.revision, generation: stored.generation,
  processorVersion: stored.key.processorVersion, entry, path: file.path,
});

const header = (v: StoredGraphView): GraphHeader => ({
  id: v.id, name: v.name, label: v.label ?? null, kind: v.kind, parent: v.parent ?? null, complete: v.complete, eligibility: v.eligibility,
});

/** The stored events of a file: uasset-diff's `changes`, as report validation checked them. */
const changesOf = (file: FileReport): unknown[] => {
  const result = file.processing.output?.result as { changes?: unknown } | undefined;
  return Array.isArray(result?.changes) ? result.changes : [];
};

export function projectGraphIndex(stored: StoredReport, malformed: ReadonlySet<string>, entry: number, limits: ProjectionLimits): GraphAnswer {
  const found = entrySection(stored, malformed, entry);
  if ("reason" in found) return { kind: "graph_missing", reason: found.reason };
  const { file, section } = found;
  const counts = graphEventCounts(changesOf(file), new Set(section.views.map(v => v.id)));
  const index: GraphIndex = {
    ...identity(stored, entry, file),
    eligible: { semantic: section.eligible.semantic, layout: section.eligible.layout },
    views: section.views.map(v => ({
      ...header(v),
      eventCount: counts.get(v.id) ?? 0,
      layout: { moved: v.layout.moved.length, resized: v.layout.resized.length },
      coverage: { before: v.before?.coverage ?? null, after: v.after?.coverage ?? null },
    })),
    omitted: section.omitted.map(o => ({ reason: o.reason, count: o.count })),
  };
  const body = Buffer.from(JSON.stringify(index), "utf8");
  return body.length > limits.maxResponseBytes ? { kind: "too_large" } : { kind: "body", body };
}

export function projectGraphView(stored: StoredReport, malformed: ReadonlySet<string>, entry: number, graphId: string, limits: ProjectionLimits): GraphAnswer {
  const found = entrySection(stored, malformed, entry);
  if ("reason" in found) return { kind: "graph_missing", reason: found.reason };
  const { file, section } = found;
  const view = section.views.find(v => v.id === graphId);
  if (!view) return { kind: "graph_missing", reason: "not_stored" };
  const changes = changesOf(file);
  const highlights = graphHighlights(changes, view);
  const result = file.processing.output!.result as { omittedChanges?: number };
  const answer: GraphViewAnswer = {
    ...identity(stored, entry, file),
    graph: { ...header(view), layout: { moved: view.layout.moved, resized: view.layout.resized } },
    before: view.before,
    after: view.after,
    marks: highlights.marks,
    events: [],
    eventsInGraph: highlights.events.length,
    eventsShown: 0,
    eventsNotStored: result.omittedChanges ?? 0,
    limited: false,
  };
  // The fixed part: views, marks and counts (the count's final digits are paid for now).
  answer.eventsShown = highlights.events.length;
  let left = limits.maxResponseBytes - jsonBytes(answer);
  if (left < 0) return { kind: "too_large" };
  const count = Math.min(highlights.events.length, limits.maxEventsPerFile);
  const cut = (v: unknown) => {
    const t = typeof v === "string" ? v : "";
    const shown = cutDisplay(t, limits.maxDisplayChars);
    if (shown !== t) answer.limited = true;
    return shown;
  };
  for (let i = 0; i < count; i++) {
    const { index, located, target } = highlights.events[i]!;
    const e = changes[index] as Record<string, unknown>;
    const event: GraphEvent = { index, op: cut(e.op), kind: cut(e.kind), name: cut(e.name), text: cut(e.text), located, target };
    const bytes = jsonBytes(event) + (answer.events.length ? 1 : 0);
    if (bytes > left) break;
    left -= bytes;
    answer.events.push(event);
  }
  answer.eventsShown = answer.events.length;
  if (answer.events.length < highlights.events.length) answer.limited = true;
  const body = Buffer.from(JSON.stringify(answer), "utf8");
  if (body.length > limits.maxResponseBytes) throw new Error("the graph view projection exceeded its byte budget"); // the accounting above is wrong
  return { kind: "body", body };
}
