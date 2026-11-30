/**
 * lorehub-diff: readable diffs of Unreal .uasset files.
 *
 *   lorehub-diff [--json] <before.uasset> <after.uasset>   one line per change, or a DiffResult as JSON
 *   lorehub-diff snapshot <file.uasset>                    the normalized snapshot as JSON
 *
 * Exit codes: 0 diffed (status ok or partial), 1 a file could not be read or decoded, 2 usage,
 * 3 unsupported asset class (no diff possible; the text says whether the files differ).
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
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
   * error: a file could not be read or decoded; see `error`.
   */
  status: Status;
  before: Snapshot["asset"] | null;
  after: Snapshot["asset"] | null;
  /** Typed change events (see events.ts), each with its `text` rendering. */
  changes: Change[];
  /** What was left out of the diff (status "partial"), then property values compared only as bytes. */
  warnings: string[];
  /** Whether the two files are byte-identical. Set whenever both files were read. */
  identical?: boolean;
  error?: string;
}

export function snapshotFile(path: string): Snapshot {
  return buildSnapshot(loadPackage(new Uint8Array(readFileSync(path))));
}

/** Diff two files. Never throws for a bad file: that is reported as status "error". */
export function diffFiles(before: string, after: string): DiffResult {
  const result: DiffResult = { status: "ok", before: null, after: null, changes: [], warnings: [] };
  const load = (path: string, side: "before" | "after") => {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch (e) {
      throw new Error(`${side}: cannot read ${path}: ${(e as Error).message}`);
    }
    try {
      return { bytes, snap: buildSnapshot(loadPackage(bytes)) };
    } catch (e) {
      throw new Error(`${side}: not a readable .uasset (${(e as Error).message})`);
    }
  };
  let a, b;
  try {
    a = load(before, "before");
    b = load(after, "after");
  } catch (e) {
    return { ...result, status: "error", error: (e as Error).message };
  }
  return compareSnapshots(a.snap, b.snap, Buffer.from(a.bytes).equals(Buffer.from(b.bytes)));
}

/** Diff two decoded snapshots. `identical` says whether the files' bytes are equal. */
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

const EXIT: Record<Status, number> = { ok: 0, partial: 0, error: 1, unsupported: 3 };

function main(argv: string[]): number {
  const usage = "usage: lorehub-diff [--json] <before.uasset> <after.uasset>\n       lorehub-diff snapshot <file.uasset>";
  if (argv[0] === "snapshot" && argv.length === 2) {
    try {
      console.log(JSON.stringify(snapshotFile(argv[1]), null, 2));
      return 0;
    } catch (e) {
      console.error(`Error: ${(e as Error).message}`);
      return 1;
    }
  }
  const json = argv[0] === "--json";
  const files = json ? argv.slice(1) : argv;
  if (files.length !== 2 || files.some(f => f.startsWith("-"))) {
    console.error(usage);
    return 2;
  }
  const result = diffFiles(files[0], files[1]);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const w of result.warnings) console.error(`warning: ${w}`);
    const lines = formatText(result);
    (result.status === "error" ? console.error : console.log)(lines.join("\n"));
  }
  return EXIT[result.status];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
