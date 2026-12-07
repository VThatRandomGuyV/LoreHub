/**
 * Diff two versions of a .uasset, given as files or as bytes. Never throws for
 * a bad input: that is reported as status "error".
 */
import { readFileSync } from "node:fs";
import { loadPackage, UnsupportedPackageError } from "./uasset/package.ts";
import { buildSnapshot, identityIssues, isSupported, type Snapshot } from "./snapshot.ts";
import { diffSnapshots } from "./diff.ts";
import type { Change } from "./events.ts";

export type Status = "ok" | "partial" | "unsupported" | "error";

export interface DiffResult {
  /**
   * ok: `changes` is the diff (empty means no changes).
   * partial: as ok, but something was left out (see `warnings`): objects that could not be
   *   decoded, entities whose id is not unique, or collections not fully decoded (where nothing
   *   is reported as added or removed). Empty `changes` then means none found, not none.
   * unsupported: no diff is possible: the asset class has no snapshot support, or a package is in a
   *   format the decoder does not read (`reason` says which side and why). `identical` says whether
   *   the files differ.
   * error: an input could not be read or decoded; see `error`.
   */
  status: Status;
  before: Snapshot["asset"] | null;
  after: Snapshot["asset"] | null;
  /** Typed change events (see events.ts), each with its `text` rendering. */
  changes: Change[];
  /** What was left out of the diff (status "partial"), then property values compared only as bytes. */
  warnings: string[];
  /** Whether the two inputs are byte-identical. Set whenever both were read. */
  identical?: boolean;
  error?: string;
  /** Status unsupported because of a package format: which side, and why (asset data only, no paths). */
  reason?: string;
}

/** Exit codes of the lorehub-diff CLI by status. */
export const EXIT_CODES: Record<Status, number> = { ok: 0, partial: 0, error: 1, unsupported: 3 };

export function snapshotFile(path: string): Snapshot {
  return buildSnapshot(loadPackage(new Uint8Array(readFileSync(path))));
}

/** Diff two files. */
export function diffFiles(before: string, after: string): DiffResult {
  const read = (path: string, side: "before" | "after") => {
    try {
      return new Uint8Array(readFileSync(path));
    } catch (e) {
      throw new Error(`${side}: cannot read ${path}: ${(e as Error).message}`);
    }
  };
  try {
    return diffBytes(read(before, "before"), read(after, "after"));
  } catch (e) {
    return { status: "error", before: null, after: null, changes: [], warnings: [], error: (e as Error).message };
  }
}

type Decoded = { snapshot: Snapshot } | { unsupported: UnsupportedPackageError } | { error: string };

/**
 * Diff two versions given as bytes, e.g. read from a version control system. An unreadable
 * side makes the result an error. Otherwise a side in a package format the decoder does not
 * read (UE 5.3 or older, newer than verified, cooked) makes it unsupported: a known limit,
 * not a failure, and no changes are claimed.
 */
export function diffBytes(before: Uint8Array, after: Uint8Array): DiffResult {
  const decode = (bytes: Uint8Array, side: "before" | "after"): Decoded => {
    try {
      return { snapshot: buildSnapshot(loadPackage(bytes)) };
    } catch (e) {
      if (e instanceof UnsupportedPackageError) return { unsupported: e };
      return { error: `${side}: not a readable .uasset (${(e as Error).message})` };
    }
  };
  const a = decode(before, "before"), b = decode(after, "after");
  if ("error" in a || "error" in b) {
    const error = "error" in a ? a.error : (b as { error: string }).error;
    return { status: "error", before: null, after: null, changes: [], warnings: [], error };
  }
  const identical = Buffer.from(before).equals(Buffer.from(after));
  if ("unsupported" in a || "unsupported" in b) {
    const side = (d: Decoded) => ("snapshot" in d ? d.snapshot.asset : "unsupported" in d ? d.unsupported.asset : null);
    const reasons = ([["before", a], ["after", b]] as const)
      .flatMap(([name, d]) => ("unsupported" in d ? [`${name}: ${d.unsupported.message}`] : []));
    return { status: "unsupported", before: side(a), after: side(b), changes: [], warnings: [], identical, reason: reasons.join("; ") };
  }
  return compareSnapshots(a.snapshot, b.snapshot, identical);
}

/** Diff two decoded snapshots. `identical` says whether the inputs' bytes are equal. */
export function compareSnapshots(a: Snapshot, b: Snapshot, identical: boolean): DiffResult {
  // Identity is validated here too, so a snapshot not built by buildSnapshot is held to the same rules.
  const leftOut = (s: Snapshot) => [...new Set([...s.errors, ...identityIssues(s)])];
  const la = leftOut(a), lb = leftOut(b);
  const side = (issues: string[], s: Snapshot, name: string) => [...issues, ...s.warnings].map(w => `${name}: ${w}`);
  const result: DiffResult = {
    status: la.length || lb.length ? "partial" : "ok",
    before: a.asset,
    after: b.asset,
    changes: [],
    warnings: [...side(la, a, "before"), ...side(lb, b, "after")],
    identical,
  };
  if (a.asset.class === b.asset.class && !(isSupported(a) && isSupported(b))) {
    return { ...result, status: "unsupported", identical };
  }
  result.changes = diffSnapshots(a, b);
  return result;
}

/** The text form: one line per change, or one line saying why there is no diff. */
export function formatText(r: DiffResult): string[] {
  if (r.status === "error") return [`Error: ${r.error}`];
  if (r.status === "unsupported") {
    const bytes = r.identical ? "files are identical" : "files differ, no readable diff";
    if (r.reason) return [`Unsupported package format (${r.reason}): ${bytes}`];
    return [`Unsupported asset class ${r.after?.class || "(unknown)"}: ${bytes}`];
  }
  const lines = r.changes.map(c => c.text);
  if (r.status === "partial") {
    lines.push(`Partial diff: ${lines.length ? "" : "no changes found, but "}some objects could not be decoded and were left out (see warnings)`);
  }
  return lines.length ? lines : ["No changes"];
}
