/**
 * lorehub-diff: readable diffs of Unreal .uasset files.
 *
 *   lorehub-diff <before.uasset> <after.uasset>   one line per change
 *   lorehub-diff snapshot <file.uasset>           the normalized snapshot as JSON
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadPackage } from "./uasset/package.ts";
import { buildSnapshot, type Snapshot } from "./snapshot.ts";
import { diffSnapshots } from "./diff.ts";

export function snapshotFile(path: string): Snapshot {
  return buildSnapshot(loadPackage(new Uint8Array(readFileSync(path))));
}

/** Diff two files. Returns the change lines and any decoder warnings. */
export function diffFiles(before: string, after: string): { changes: string[]; warnings: string[] } {
  const a = snapshotFile(before);
  const b = snapshotFile(after);
  return {
    changes: diffSnapshots(a, b),
    warnings: [...a.warnings.map(w => `before: ${w}`), ...b.warnings.map(w => `after: ${w}`)],
  };
}

function main(argv: string[]): number {
  if (argv[0] === "snapshot" && argv.length === 2) {
    console.log(JSON.stringify(snapshotFile(argv[1]), null, 2));
    return 0;
  }
  if (argv.length !== 2 || argv[0].startsWith("-")) {
    console.error("usage: lorehub-diff <before.uasset> <after.uasset>\n       lorehub-diff snapshot <file.uasset>");
    return 2;
  }
  const { changes, warnings } = diffFiles(argv[0], argv[1]);
  for (const w of warnings) console.error(`warning: ${w}`);
  if (changes.length === 0) console.log("No changes");
  for (const line of changes) console.log(line);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
