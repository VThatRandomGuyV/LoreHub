// The real engine process (engine-main.ts, with its arguments), but Godot is a stand-in that never
// finishes, and Windows can't do all to end it: PowerShell is missing and, for an entry with
// `"unkillable": true` in the engines file, the engine itself can't be ended either.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { godot } from "../../src/godot.ts";

let unkillable = false;
godot.install = async (version, entry) => {
  unkillable = (entry as { unkillable?: boolean }).unkillable === true;
  return { engineBuild: version } as Awaited<ReturnType<typeof godot.install>>;
};
godot.paths = () => [];
godot.build = async run => {
  // What a real one does, down to killTree, is done by run().
  const ended = run.run(process.execPath, ["-e", "console.log(process.pid); setTimeout(() => {}, 60000)"], line => appendFileSync(join(run.source, "..", "..", "..", "pids"), `${line}\n`));
  process.env.SystemRoot = join(run.home, "no-windows-here");
  if (unkillable) process.kill = () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); };
  run.phase("export");
  await ended;
  return { warnings: 0 };
};
await import("../../src/engine-main.ts");
