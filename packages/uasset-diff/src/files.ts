/**
 * Diff two versions of a .uasset, given as files or as bytes. Never throws for
 * a bad input: that is reported as status "error".
 */
import { readFileSync } from "node:fs";
import { loadPackage, UnsupportedPackageError } from "./uasset/package.ts";
import { buildSnapshot, identityIssueList, isSupported, type Snapshot } from "./snapshot.ts";
import { diffProps, diffSnapshots } from "./diff.ts";
import { describe } from "./format.ts";
import { compareGeneric, VERIFIED_GENERIC_CLASSES, type OmittedKind, type SideCoverage } from "./generic.ts";
import type { Change, ChangeEvent } from "./events.ts";
import type { Props } from "./uasset/props.ts";
import type { Limitation, Unreadable } from "@lorehub/core";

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
  /** With `reason`: the same as a typed code for each side that was not read (#77). */
  unreadable?: Unreadable;
  /**
   * Set when the asset class has no dedicated snapshot and the generic comparison ran
   * (generic.ts, docs/format-support.md "Generic comparison").
   */
  comparison?: "generic";
  /** Generic comparison, status partial: short reasons, for the summary line. Details are in `warnings`. */
  partialReasons?: string[];
  /**
   * Status partial: what was left out, as typed codes with counts (core LimitationCode), sorted by
   * code. The handler passes them beside the result (HandlerOutput.limitations), not in it.
   */
  limitations?: Limitation[];
  /** Generic comparison: what each side's bytes are and how they were compared. */
  coverage?: { before: SideCoverage; after: SideCoverage };
  /** Generic comparison: changes found but not listed (MAX_GENERIC_EVENTS). */
  omittedChanges?: number;
  /** What `omittedChanges` counts, by kind, the most first; the counts add up to it. */
  omittedByKind?: OmittedKind[];
}

export interface DiffOptions {
  /** Full class paths whose generic result may be ok. Default VERIFIED_GENERIC_CLASSES (empty). */
  verifiedClasses?: ReadonlySet<string>;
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
export function diffBytes(before: Uint8Array, after: Uint8Array, options: DiffOptions = {}): DiffResult {
  return diffBytesDetailed(before, after, options).result;
}

/** diffBytes, with both decoded snapshots when it compared two of them (the handler's graph views). */
export function diffBytesDetailed(before: Uint8Array, after: Uint8Array, options: DiffOptions = {}): { result: DiffResult; snapshots: [Snapshot, Snapshot] | null } {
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
    return { result: { status: "error", before: null, after: null, changes: [], warnings: [], error }, snapshots: null };
  }
  const identical = Buffer.from(before).equals(Buffer.from(after));
  if ("unsupported" in a || "unsupported" in b) {
    const side = (d: Decoded) => ("snapshot" in d ? d.snapshot.asset : "unsupported" in d ? d.unsupported.asset : null);
    const reasons = ([["before", a], ["after", b]] as const)
      .flatMap(([name, d]) => ("unsupported" in d ? [`${name}: ${d.unsupported.message}`] : []));
    const unreadable: Unreadable = { ...("unsupported" in a && { before: a.unsupported.code }), ...("unsupported" in b && { after: b.unsupported.code }) };
    return { result: { status: "unsupported", before: side(a), after: side(b), changes: [], warnings: [], identical, reason: reasons.join("; "), unreadable }, snapshots: null };
  }
  return { result: compareSnapshots(a.snapshot, b.snapshot, identical, options), snapshots: [a.snapshot, b.snapshot] };
}

/** Diff two decoded snapshots. `identical` says whether the inputs' bytes are equal. */
export function compareSnapshots(a: Snapshot, b: Snapshot, identical: boolean, options: DiffOptions = {}): DiffResult {
  if (a.generic || b.generic) return compareGenericSnapshots(a, b, identical, options);
  // Identity is validated here too, so a snapshot not built by buildSnapshot is held to the same rules.
  const counts = new Map<Limitation["code"], number>();
  const leftOut = (s: Snapshot) => {
    const issues = identityIssueList(s);
    const issueText = new Set(issues.map(i => i.text));
    // s.errors holds the failed objects, then (buildSnapshot) the identity issues again.
    const failed = [...new Set(s.errors.filter(e => !issueText.has(e)))];
    const typed = [...failed.map(text => ({ code: "failed_objects" as const, text })), ...[...new Map(issues.map(i => [i.text, i])).values()]];
    for (const i of typed) counts.set(i.code, (counts.get(i.code) ?? 0) + 1);
    return typed.map(i => i.text);
  };
  const la = leftOut(a), lb = leftOut(b);
  const limitations = [...counts].sort(([x], [y]) => (x < y ? -1 : 1)).map(([code, count]) => ({ code, count: Math.min(count, 1_000_000) }));
  const side = (issues: string[], s: Snapshot, name: string) => [...issues, ...s.warnings].map(w => `${name}: ${w}`);
  const result: DiffResult = {
    status: la.length || lb.length ? "partial" : "ok",
    before: a.asset,
    after: b.asset,
    changes: [],
    warnings: [...side(la, a, "before"), ...side(lb, b, "after")],
    identical,
    ...(limitations.length && { limitations }),
  };
  if (a.asset.class === b.asset.class && !(isSupported(a) && isSupported(b))) {
    const { limitations: _, ...rest } = result;
    return { ...rest, status: "unsupported", identical };
  }
  result.changes = diffSnapshots(a, b);
  return result;
}

/**
 * The generic comparison (generic.ts). An asset class change between a dedicated class and a
 * generic one, or between two generic classes, is reported as that alone: the contents are not
 * compared, so the result is partial.
 */
function compareGenericSnapshots(a: Snapshot, b: Snapshot, identical: boolean, options: DiffOptions): DiffResult {
  const base = { before: a.asset, after: b.asset, identical, comparison: "generic" as const };
  const ga = a.generic, gb = b.generic;
  if (ga?.layoutProblems.length || gb?.layoutProblems.length) {
    const side = ga?.layoutProblems.length ? "before" : "after";
    const problems = (ga?.layoutProblems.length ? ga : gb)!.layoutProblems;
    return { ...base, status: "error", changes: [], warnings: [], error: `${side}: package byte layout is not valid (${problems.join("; ")})` };
  }
  if (!ga || !gb || a.asset.class !== b.asset.class) {
    const changes = diffSnapshots(a, b);
    const reason = "asset class changed: contents not compared";
    return { ...base, status: "partial", changes, warnings: [reason], partialReasons: [reason], limitations: [{ code: "class_changed", count: 1 }] };
  }
  const verified = options.verifiedClasses ?? VERIFIED_GENERIC_CLASSES;
  const property = (out: ChangeEvent[], path: string, x: Props, y: Props) =>
    diffProps(out, { kind: "property", owner: { kind: "object", id: path, name: path }, unknownUnsaved: true }, x, y);
  const c = compareGeneric(ga, gb, verified, property);
  return {
    ...base,
    status: c.partial.length ? "partial" : "ok",
    changes: c.events.map(e => ({ ...e, text: describe(e) })),
    warnings: c.warnings,
    ...(c.partial.length && { partialReasons: c.partial, limitations: c.limitations }),
    ...(c.found > c.events.length && { omittedChanges: c.found - c.events.length, omittedByKind: c.omitted }),
    coverage: { before: ga.coverage, after: gb.coverage },
  };
}

/** The text form: one line per change, or one line saying why there is no diff. */
export function formatText(r: DiffResult): string[] {
  if (r.status === "error") return [`Error: ${r.error}`];
  if (r.comparison === "generic" && r.status !== "unsupported") {
    const lines = r.changes.map(c => c.text);
    // "No changes" only when the bytes are equal: otherwise they differ somewhere not compared.
    if (!lines.length) lines.push(r.identical ? "No changes" : "No semantic changes (bytes differ in data LoreHub does not compare)");
    if (r.status === "partial") lines.push(`Partial comparison: ${(r.partialReasons ?? []).join("; ")} (see warnings)`);
    return lines;
  }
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
