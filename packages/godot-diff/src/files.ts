/**
 * The Godot differ's entry points: bytes (or files) in, a deterministic GodotDiffResult out.
 * Never throws for bad input: malformed text is status "error", binary or Godot 3 files are
 * "unsupported".
 */
import type { ChangeRecord, Limitation } from "@lorehub/core";
import { readFileSync } from "node:fs";
import { compareDocuments, MAX_CHANGES, type Coverage, type GodotChange } from "./diff.ts";
import { ModelError, readDocument, type GodotDocument } from "./model.ts";
import { ParseError } from "./parse.ts";

export type GodotDiffStatus = "ok" | "partial" | "unsupported" | "error";

export interface SideInfo {
  kind: "scene" | "resource";
  /** The asset label: "PackedScene" for a scene, the resource type (or script class) for a resource. */
  class: string;
  format: string;
  uid?: string;
}

export interface GodotDiffResult {
  status: GodotDiffStatus;
  /** Whether the two inputs are byte-identical. */
  identical: boolean;
  before: SideInfo | null;
  after: SideInfo | null;
  /** At most MAX_CHANGES, in a fixed order: file, external resources, resource, nodes, sub-resources, connections, editable paths. */
  changes: GodotChange[];
  /** Changes found beyond MAX_CHANGES, not kept (the result is then partial). */
  omittedChanges?: number;
  warnings: string[];
  /** For partial: why. */
  partialReasons?: string[];
  /** For partial: the reasons as typed codes (processor version 7), at most one per code. */
  limitations?: Limitation[];
  /**
   * One record per change, in order (processor version 7). Display data for the stored report:
   * the handler passes it on as candidate records, never inside the stored result.
   */
  records?: ChangeRecord[];
  /** For unsupported and error: why (side and reason). */
  reason?: string;
  coverage?: Coverage;
}

export { MAX_CHANGES };

/** Exit codes for a command-line diff, as the Unreal differ's: 0 diffed, 1 error, 3 unsupported. */
export const EXIT_CODES: Readonly<Record<GodotDiffStatus, number>> = { ok: 0, partial: 0, error: 1, unsupported: 3 };

/** Whether a path is a Godot text scene or resource this differ takes. */
export const acceptsPath = (path: string): boolean => /\.(tscn|tres)$/i.test(path);

type Read = { doc: GodotDocument } | { fail: "unsupported" | "error"; reason: string };

function read(bytes: Uint8Array, side: string): Read {
  try {
    return { doc: readDocument(bytes) };
  } catch (e) {
    if (e instanceof ModelError) return { fail: e.kind === "unsupported" ? "unsupported" : "error", reason: `${side}: ${e.message}` };
    if (e instanceof ParseError) return { fail: "error", reason: `${side}: malformed text: ${e.message}` };
    if (e instanceof RangeError) return { fail: "error", reason: `${side}: too large or too deeply nested to read` };
    return { fail: "error", reason: `${side}: could not be read` };
  }
}

const info = (d: GodotDocument): SideInfo => ({
  kind: d.kind,
  class: d.kind === "scene" ? "PackedScene" : d.scriptClass || d.type || "Resource",
  format: d.format,
  ...(d.uid !== undefined && { uid: d.uid }),
});

/** Diff two versions of a `.tscn` / `.tres` file. */
export function diffBytes(before: Uint8Array, after: Uint8Array, maxChanges = MAX_CHANGES): GodotDiffResult {
  const identical = before.length === after.length && before.every((b, i) => b === after[i]);
  const a = read(before, "previous version");
  const b = read(after, "current version");
  if (!("doc" in a) || !("doc" in b)) {
    const fails = [a, b].filter((r): r is Extract<Read, { fail: string }> => "fail" in r);
    const status = fails.some(f => f.fail === "unsupported") ? "unsupported" : "error";
    return {
      status, identical,
      before: "doc" in a ? info(a.doc) : null,
      after: "doc" in b ? info(b.doc) : null,
      changes: [], warnings: [],
      reason: fails.map(f => f.reason).join("; "),
    };
  }
  let comparison;
  try {
    comparison = compareDocuments(a.doc, b.doc, maxChanges);
  } catch {
    // Not expected: the comparison is bounded and total. A defect must not take the report down.
    return { status: "error", identical, before: info(a.doc), after: info(b.doc), changes: [], warnings: [], reason: "the comparison failed" };
  }
  const partialReasons = comparison.partialReasons;
  const warnings = comparison.warnings;
  // Byte-identical input has no changes (the comparison is deterministic, so this only guards the contract).
  // The limit is applied while the changes are collected (F124): no more than it are ever held.
  const changes = identical ? [] : comparison.changes;
  const records = identical ? [] : comparison.records;
  const omitted = identical ? 0 : comparison.omitted;
  return {
    status: partialReasons.length ? "partial" : "ok",
    identical,
    before: info(a.doc),
    after: info(b.doc),
    changes,
    ...(omitted > 0 && { omittedChanges: omitted }),
    warnings,
    ...(partialReasons.length > 0 && { partialReasons, limitations: comparison.limitations }),
    coverage: comparison.coverage,
    records,
  };
}

/** Diff two files on disk. A file that cannot be read is status "error". */
export function diffFiles(beforePath: string, afterPath: string): GodotDiffResult {
  let before: Uint8Array, after: Uint8Array;
  try {
    before = readFileSync(beforePath);
    after = readFileSync(afterPath);
  } catch (e) {
    return { status: "error", identical: false, before: null, after: null, changes: [], warnings: [], reason: `could not read a file: ${(e as Error).message}` };
  }
  return diffBytes(before, after);
}

/**
 * The summary: one line per change, in order, then notes (partial, no changes). Every line
 * after the change lines is a note, never a change (the shared report contract).
 */
export function formatText(r: GodotDiffResult): string[] {
  if (r.status === "error") return [`Error: ${r.reason ?? "could not compare"}`];
  if (r.status === "unsupported") return [`Unsupported (${r.reason ?? "unknown"}): ${r.identical ? "files are identical" : "files differ, no readable diff"}`];
  const lines = r.changes.map(c => c.text);
  if (!lines.length) lines.push(r.identical ? "No changes" : "No semantic changes (the bytes differ only in data LoreHub does not compare, such as load_steps)");
  if (r.status === "partial") lines.push(`Partial comparison: ${(r.partialReasons ?? []).join("; ")} (see warnings)`);
  return lines;
}
