/**
 * The Unity differ's entry points: bytes (or files) in, a deterministic UnityDiffResult out.
 * Never throws for bad input: malformed text is status "error", binary and non-Unity files and
 * the legacy prefab format are "unsupported".
 *
 * Status precedence (9.5.1): error > unsupported > partial > ok. Each side's reading decides
 * its own outcome in the gate order of `decodeUnityText`; the file takes the stronger of the two.
 */
import { readFileSync } from "node:fs";
import type { ChangeRecord, Limitation, Unreadable, UnreadableCode } from "@lorehub/core";
import { compareFiles, type Coverage, type UnityChange } from "./diff.ts";
import { DEFAULT_LIMITS, MAX_CHANGES, type Limits } from "./limits.ts";
import { isLegacy, SideModel } from "./model.ts";
import { Budget, ReadError, readUnityBytes, type ReadResult } from "./read.ts";

export type UnityDiffStatus = "ok" | "partial" | "unsupported" | "error";

export interface SideInfo {
  /** The asset label: "Scene", "Prefab", "Prefab variant", "Material", or the main object's class. */
  class: string;
  documents: number;
}

export interface UnityDiffResult {
  status: UnityDiffStatus;
  /** Whether the two inputs are byte-identical. Nothing else sets it (9.4.2). */
  identical: boolean;
  before: SideInfo | null;
  after: SideInfo | null;
  /** At most MAX_CHANGES, in a fixed order (9.7). */
  changes: UnityChange[];
  /** Changes found beyond MAX_CHANGES, not kept (the result is then partial). */
  omittedChanges?: number;
  warnings: string[];
  /** For partial: why, one reason per cause, with counts. */
  partialReasons?: string[];
  /** For partial: the reasons as typed codes (processor version 7), at most one per code. */
  limitations?: Limitation[];
  /**
   * One record per change, in order (processor version 7). Display data for the stored report:
   * the handler passes it on as candidate records, never inside the stored result.
   */
  records?: ChangeRecord[];
  /** For unsupported and error: why (side and a fixed reason, never input text). */
  reason?: string;
  /** For unsupported: why, as a typed code for each side that was not read (#77). */
  unreadable?: Unreadable;
  coverage?: Coverage;
}

export interface DiffOptions {
  /** The file's path, for the asset label (`.unity`, `.prefab`, `.mat`, `.asset`). */
  path?: string;
  maxChanges?: number;
  /** Lower limits (tests); missing ones are the defaults. */
  limits?: Partial<Limits>;
}

export { MAX_CHANGES };

/** Exit codes for a command-line diff, as the other differs': 0 diffed, 1 error, 3 unsupported. */
export const EXIT_CODES: Readonly<Record<UnityDiffStatus, number>> = { ok: 0, partial: 0, error: 1, unsupported: 3 };

/** Whether a path is a Unity file this differ takes: scenes, prefabs, assets, materials, and (processor version 10) animation clips and animator controllers. */
export const acceptsPath = (path: string): boolean => /\.(unity|prefab|asset|mat|anim|controller)$/i.test(path);

type Side = { read: ReadResult } | { fail: "unsupported" | "error"; reason: string; code?: UnreadableCode };

function readSide(bytes: Uint8Array, name: string, budget: Budget): Side {
  try {
    const read = readUnityBytes(bytes, budget);
    if (isLegacy(read.docs)) return { fail: "unsupported", reason: `${name}: legacy prefab format, before Unity 2018.3`, code: "unity_old_prefab" };
    return { read };
  } catch (e) {
    if (e instanceof ReadError) return { fail: e.kind, reason: `${name}: ${e.message}`, code: e.code };
    if (e instanceof RangeError) return { fail: "error", reason: `${name}: too large to read` };
    return { fail: "error", reason: `${name}: could not be read` };
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(a, b) === 0;

/** Diff two versions of a Unity text-serialized file. */
export function diffBytes(before: Uint8Array, after: Uint8Array, options: DiffOptions = {}): UnityDiffResult {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const identical = sameBytes(before, after);
  const budget = new Budget(limits);
  const a = readSide(before, "previous version", budget);
  // Identical bytes read the same: read once and model once.
  const b = identical ? a : readSide(after, "current version", budget);
  const info = (s: Side, m: SideModel | undefined): SideInfo | null => ("read" in s && m ? { class: m.assetClass(options.path), documents: s.read.docs.length } : null);
  const ma = "read" in a ? new SideModel(a.read) : undefined;
  const mb = "read" in b ? (identical ? ma : new SideModel(b.read)) : undefined;
  if (!ma || !mb) {
    const fails = [a, b].filter((s): s is Extract<Side, { fail: string }> => "fail" in s);
    const status = fails.some(f => f.fail === "error") ? "error" : "unsupported";
    return {
      status,
      identical,
      before: info(a, ma), after: info(b, mb),
      changes: [], warnings: [],
      reason: [...new Set(fails.map(f => (identical ? f.reason.replace(/^previous version: /, "") : f.reason)))].join("; "),
      ...(status === "unsupported" && { unreadable: { ...("fail" in a && { before: a.code ?? "other" }), ...("fail" in b && { after: b.code ?? "other" }) } }),
    };
  }
  let comparison;
  try {
    // Identical bytes are compared as one model (mb === ma): no pairing, so no changes, but the
    // file's own problems, structure checks and notes are still reported once (F134).
    comparison = compareFiles(ma, mb, options.maxChanges ?? MAX_CHANGES);
  } catch {
    // Not expected: the comparison is bounded and total. A defect must not take the report down.
    return { status: "error", identical, before: info(a, ma), after: info(b, mb), changes: [], warnings: [], reason: "the comparison failed" };
  }
  // Byte-identical inputs never report a change (9.4.2).
  if (identical && comparison.changes.length) return { status: "error", identical, before: info(a, ma), after: info(b, mb), changes: [], warnings: [], reason: "the comparison failed" };
  const { partialReasons, warnings, changes, omitted, limitations, records } = comparison;
  return {
    status: partialReasons.length ? "partial" : "ok",
    identical,
    before: info(a, ma),
    after: info(b, mb),
    changes,
    ...(omitted > 0 && { omittedChanges: omitted }),
    warnings,
    ...(partialReasons.length > 0 && { partialReasons, limitations }),
    coverage: comparison.coverage,
    records,
  };
}

/** Diff two files on disk. A file that cannot be read is status "error". */
export function diffFiles(beforePath: string, afterPath: string): UnityDiffResult {
  let before: Uint8Array, after: Uint8Array;
  try {
    before = readFileSync(beforePath);
    after = readFileSync(afterPath);
  } catch {
    return { status: "error", identical: false, before: null, after: null, changes: [], warnings: [], reason: "could not read a file" };
  }
  return diffBytes(before, after, { path: afterPath });
}

/**
 * The summary: one line per change, in order, then notes (partial, no changes). Every line
 * after the change lines is a note, never a change (the shared report contract).
 */
export function formatText(r: UnityDiffResult): string[] {
  if (r.status === "error") return [`Error: ${r.reason ?? "could not compare"}`];
  if (r.status === "unsupported") return [`Unsupported (${r.reason ?? "unknown"}): ${r.identical ? "files are identical" : "files differ, no readable diff"}`];
  const lines = r.changes.map(c => c.text);
  if (!lines.length) {
    // A partial file did not compare everything: never claim the difference is only formatting.
    lines.push(r.identical ? "No changes" : r.status === "partial" ? "No semantic changes in what was compared (the comparison is partial)"
      : "No semantic changes (the bytes differ only in what LoreHub does not compare, such as key order, quoting or the sign of zero in Transform rotations)");
  }
  if (r.status === "partial") lines.push(`Partial comparison: ${(r.partialReasons ?? []).join("; ")} (see warnings)`);
  return lines;
}
