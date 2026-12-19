/**
 * lorehub-diff: readable diffs of Unreal .uasset files and config .ini files, Godot .tscn / .tres /
 * project.godot files and Unity .unity / .prefab / .asset / .mat / .anim / .controller files (text serialization).
 *
 *   lorehub-diff [--json] <before> <after>   one line per change, or the differ's result as JSON
 *   lorehub-diff snapshot <file.uasset>      the normalized snapshot as JSON (Unreal only)
 *
 * The differ is chosen by the second file's name: .tscn / .tres / project.godot go to godot-diff,
 * .unity / .prefab / .asset / .mat / .anim / .controller to unity-diff, .ini to unreal-config-diff (read as an Unreal config file
 * wherever it is), everything else to uasset-diff.
 *
 * Exit codes: 0 diffed (status ok or partial), 1 a file could not be read or decoded, 2 usage,
 * 3 unsupported asset class or format (no diff possible; the text says whether the files differ).
 */
import { pathToFileURL } from "node:url";
import * as godot from "@lorehub/godot-diff";
import * as unity from "@lorehub/unity-diff";
import * as config from "@lorehub/unreal-config-diff";
import { diffFiles, EXIT_CODES, formatText, snapshotFile } from "@lorehub/uasset-diff";

export function main(argv: string[]): number {
  const usage = "usage: lorehub-diff [--json] <before> <after>\n       lorehub-diff snapshot <file.uasset>";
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
  if (godot.acceptsPath(files[1])) {
    const result = godot.diffFiles(files[0], files[1]);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const w of result.warnings) console.error(`warning: ${w}`);
      (result.status === "error" ? console.error : console.log)(godot.formatText(result).join("\n"));
    }
    return godot.EXIT_CODES[result.status];
  }
  if (unity.acceptsPath(files[1])) {
    const result = unity.diffFiles(files[0], files[1]);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const w of result.warnings) console.error(`warning: ${w}`);
      (result.status === "error" ? console.error : console.log)(unity.formatText(result).join("\n"));
    }
    return unity.EXIT_CODES[result.status];
  }
  if (/\.ini$/i.test(files[1])) {
    const result = config.diffFiles(files[0], files[1]);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const w of result.warnings) console.error(`warning: ${w}`);
      (result.status === "error" ? console.error : console.log)(config.formatText(result).join("\n"));
    }
    return config.EXIT_CODES[result.status];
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
