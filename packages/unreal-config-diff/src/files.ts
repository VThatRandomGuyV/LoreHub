/**
 * The Unreal config differ's entry points: bytes (or files) in, a deterministic result out.
 * Never throws for bad input: unreadable text is status "error", binary content "unsupported".
 */
import type { ChangeRecord, Limitation } from "@lorehub/core";
import { readFileSync } from "node:fs";
import { compareConfigs, MAX_CHANGES, type ConfigChange, type ConfigCoverage } from "./diff.ts";
import { ConfigError, readConfig, type ConfigDocument } from "./parse.ts";

export type ConfigDiffStatus = "ok" | "partial" | "unsupported" | "error";

export interface SideInfo {
  /** The asset label. */
  class: "ConfigFile";
  sections: number;
}

export interface ConfigDiffResult {
  status: ConfigDiffStatus;
  /** Whether the two inputs are byte-identical. */
  identical: boolean;
  before: SideInfo | null;
  after: SideInfo | null;
  /** At most MAX_CHANGES: sections in the current version's order, then removed ones; keys likewise. */
  changes: ConfigChange[];
  /** Changes found beyond MAX_CHANGES, not kept (the result is then partial). */
  omittedChanges?: number;
  warnings: string[];
  partialReasons?: string[];
  /** For partial: the typed reasons (only `changes_truncated`). */
  limitations?: Limitation[];
  /** One record per change, in order: passed on beside the stored result, never in it. */
  records?: ChangeRecord[];
  /** For unsupported and error: why (side and reason). */
  reason?: string;
  coverage?: ConfigCoverage;
}

export { MAX_CHANGES };

/** Exit codes for a command-line diff, as the other differs': 0 diffed, 1 error, 3 unsupported. */
export const EXIT_CODES: Readonly<Record<ConfigDiffStatus, number>> = { ok: 0, partial: 0, error: 1, unsupported: 3 };

/**
 * Whether a path is an Unreal config file: a `.ini` file under a directory named `Config`, at
 * any depth (Config/DefaultEngine.ini, Config/Windows/WindowsEngine.ini, Plugins/X/Config/…,
 * Saved/Config/…). Unreal's directory is `Config` exactly; a lower-case `config/` is left alone.
 */
export const acceptsPath = (path: string): boolean => CONFIG_INI_PATH.test(path);
export const CONFIG_INI_PATH = /(?:^|\/)Config\/(?:[^/]+\/)*[^/]+\.[iI][nN][iI]$/;

type Read = { doc: ConfigDocument } | { fail: "unsupported" | "error"; reason: string };

function read(bytes: Uint8Array, side: string): Read {
  try {
    return { doc: readConfig(bytes) };
  } catch (e) {
    if (e instanceof ConfigError) return { fail: e.kind === "unsupported" ? "unsupported" : "error", reason: `${side}: ${e.message}` };
    if (e instanceof RangeError) return { fail: "error", reason: `${side}: too large to read` };
    return { fail: "error", reason: `${side}: could not be read` };
  }
}

const info = (d: ConfigDocument): SideInfo => ({ class: "ConfigFile", sections: d.sections.size });

/** Diff two versions of a config file. */
export function diffBytes(before: Uint8Array, after: Uint8Array, maxChanges = MAX_CHANGES): ConfigDiffResult {
  const identical = before.length === after.length && before.every((b, i) => b === after[i]);
  const a = read(before, "previous version");
  const b = read(after, "current version");
  if (!("doc" in a) || !("doc" in b)) {
    const fails = [a, b].filter((r): r is Extract<Read, { fail: string }> => "fail" in r);
    return {
      status: fails.some(f => f.fail === "unsupported") ? "unsupported" : "error", identical,
      before: "doc" in a ? info(a.doc) : null,
      after: "doc" in b ? info(b.doc) : null,
      changes: [], warnings: [],
      reason: fails.map(f => f.reason).join("; "),
    };
  }
  let comparison;
  try {
    comparison = compareConfigs(a.doc, b.doc, maxChanges);
  } catch {
    // Not expected: the comparison is bounded and total. A defect must not take the report down.
    return { status: "error", identical, before: info(a.doc), after: info(b.doc), changes: [], warnings: [], reason: "the comparison failed" };
  }
  const partial = !identical && comparison.partialReasons.length > 0;
  return {
    status: partial ? "partial" : "ok",
    identical,
    before: info(a.doc),
    after: info(b.doc),
    changes: identical ? [] : comparison.changes,
    ...(!identical && comparison.omitted > 0 && { omittedChanges: comparison.omitted }),
    warnings: comparison.warnings,
    ...(partial && { partialReasons: comparison.partialReasons, limitations: comparison.limitations }),
    coverage: comparison.coverage,
    records: identical ? [] : comparison.records,
  };
}

/** Diff two files on disk. A file that cannot be read is status "error". */
export function diffFiles(beforePath: string, afterPath: string): ConfigDiffResult {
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
 * The summary: one line per change, in order, then notes. Every line after the change lines is
 * a note, never a change (the shared report contract).
 */
export function formatText(r: ConfigDiffResult): string[] {
  if (r.status === "error") return [`Error: ${r.reason ?? "could not compare"}`];
  if (r.status === "unsupported") return [`Unsupported (${r.reason ?? "unknown"}): ${r.identical ? "files are identical" : "files differ, no readable diff"}`];
  const lines = r.changes.map(c => c.text);
  if (!lines.length) {
    lines.push(r.identical ? "No changes" : "No setting changes (the bytes differ only in comments, spacing, quoting, the case of names, or the order of sections and keys)");
  }
  if (r.status === "partial") lines.push(`Partial comparison: ${(r.partialReasons ?? []).join("; ")} (see warnings)`);
  return lines;
}
