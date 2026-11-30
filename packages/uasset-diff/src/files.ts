/**
 * Diff two versions of a .uasset, given as files or as bytes. Never throws for
 * a bad input: that is reported as status "error".
 */
import { readFileSync } from "node:fs";
import { loadPackage } from "./uasset/package.ts";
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
   * unsupported: the asset class has no snapshot support; `identical` says whether the files differ at all.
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

/** Diff two versions given as bytes, e.g. read from a version control system. */
export function diffBytes(before: Uint8Array, after: Uint8Array): DiffResult {
  const decode = (bytes: Uint8Array, side: "before" | "after") => {
    try {
      return buildSnapshot(loadPackage(bytes));
    } catch (e) {
      throw new Error(`${side}: not a readable .uasset (${(e as Error).message})`);
    }
  };
  let a: Snapshot, b: Snapshot;
  try {
    a = decode(before, "before");
    b = decode(after, "after");
  } catch (e) {
    return { status: "error", before: null, after: null, changes: [], warnings: [], error: (e as Error).message };
  }
  return compareSnapshots(a, b, Buffer.from(before).equals(Buffer.from(after)));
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
    return [`Unsupported asset class ${r.after?.class || "(unknown)"}: ${r.identical ? "files are identical" : "files differ, no readable diff"}`];
  }
  const lines = r.changes.map(c => c.text);
  if (r.status === "partial") {
    lines.push(`Partial diff: ${lines.length ? "" : "no changes found, but "}some objects could not be decoded and were left out (see warnings)`);
  }
  return lines.length ? lines : ["No changes"];
}
