/**
 * lorehub-diff: readable diffs of Unreal .uasset files.
 *
 *   lorehub-diff [--json] <before.uasset> <after.uasset>   one line per change, or a DiffResult as JSON
 *   lorehub-diff snapshot <file.uasset>                    the normalized snapshot as JSON
 *
 * Exit codes: 0 diffed (status ok or partial), 1 a file could not be read or decoded, 2 usage,
 * 3 unsupported asset class (no diff possible; the text says whether the files differ).
 */
import { pathToFileURL } from "node:url";
import { diffFiles, EXIT_CODES, formatText, snapshotFile } from "@lorehub/uasset-diff";

export function main(argv: string[]): number {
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
  return EXIT_CODES[result.status];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
