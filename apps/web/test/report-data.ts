// Made-up semantic reports for the web tests, in the shape the API sends
// (packages/api-types). No server, no Unreal asset and no generated file is involved.
import type { ChangedPath, ProcessingCode, ReportFile, ReportLookup, RevisionReport, SemanticDiff, SemanticEvent } from "@lorehub/api-types";

export const gen = (n: number) => n.toString(16).padStart(32, "0");

export const event = (n: number, extra: Partial<SemanticEvent> = {}): SemanticEvent =>
  ({ op: "added", kind: "variable", name: `V${n}`, graph: null, text: `Variable added: V${n}`, ...extra });

export function semantic(extra: Partial<SemanticDiff> = {}): SemanticDiff {
  const events = extra.events ?? [];
  return {
    status: "ok", assetClass: "Blueprint", summary: [], warnings: [], events, eventCount: events.length, eventsShown: events.length, eventsNotStored: 0,
    graphIds: [...new Set(events.flatMap(e => (e.graph ? [e.graph.id] : [])))], identical: false, ...extra,
  };
}

/** A compared file. */
export const diffed = (path: string, s: Partial<SemanticDiff> = {}, change: Partial<ChangedPath> = {}): ReportFile =>
  ({ path, kind: "modified", contentChanged: true, processing: "diffed", code: null, handler: "uasset-diff", semantic: semantic(s), ...change });

/** A file that was not compared. */
export function coded(path: string, code: ProcessingCode, extra: Partial<ReportFile> = {}): ReportFile {
  const skipped = code === "added" || code === "removed" || code === "unchanged";
  const unsupported = code === "no_handler" || code === "handler_unsupported";
  return {
    path, kind: code === "added" || code === "removed" ? code : "modified", contentChanged: code !== "unchanged",
    processing: skipped ? "skipped" : unsupported ? "unsupported" : "error", code,
    handler: skipped || code === "no_handler" ? null : "uasset-diff",
    semantic: code === "handler_unsupported" ? semantic({ status: "unsupported", assetClass: "Material" })
      : code === "handler_error" ? semantic({ status: "error", assetClass: null, summary: ["fixed message"], identical: null }) : null,
    ...extra,
  };
}

export const changeOf = ({ path, previousPath, kind, contentChanged }: ReportFile): ChangedPath =>
  ({ path, ...(previousPath !== undefined && { previousPath }), kind, contentChanged });

export function report(base: string | null, files: ReportFile[], extra: Partial<RevisionReport> = {}): RevisionReport {
  const coverage = { diffed: 0, partial: 0, skipped: 0, unsupported: 0, error: 0, limited: 0 };
  for (const f of files) {
    if (f.processing === "diffed") coverage[f.semantic?.status === "partial" ? "partial" : "diffed"]++;
    else if (f.code === "file_limit" || f.code === "size_limit" || f.code === "download_limit") coverage.limited++;
    else coverage[f.processing]++;
  }
  return {
    generation: gen(1), base, processor: { version: "1", handlers: ["uasset-diff"], generatedAt: 1_700_000_000_000, durationMs: 10 },
    limits: { maxHandledFiles: 500, maxFileBytes: 64 * 1024 * 1024 },
    status: coverage.partial + coverage.error + coverage.limited > 0 ? "partial" : "ok",
    warnings: [], coverage, files: [...files].sort((a, b) => (a.path < b.path ? -1 : 1)), limited: false, ...extra,
  };
}

export const available = (repositoryId: string, revision: string, r: RevisionReport): ReportLookup => ({ state: "available", repositoryId, revision, report: r });
