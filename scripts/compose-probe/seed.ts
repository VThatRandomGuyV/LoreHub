// Probe: creates repository `probe` and pushes Godot fixture revisions (synthetic, committed in
// packages/godot-diff/test/fixtures). Usage: seed.ts <create|push> <workdir> <fixture name>
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRepository, LoreSession, useLoreAccessToken } from "/opt/lorehub/app/packages/lore-client/src/sdk.ts";

const [mode, dir, fixture] = process.argv.slice(2);
const url = "lores://127.0.0.1:41337";
const token = readFileSync("/run/seed/writer.token", "utf8").trim();
const fixtures = "/opt/lorehub/app/packages/godot-diff/test/fixtures/godot-4.6.3";
if (mode === "create") {
  mkdirSync(dir!, { recursive: true });
  const r = await createRepository(url, dir!, { id: "0123456789abcdef0123456789abcdef", name: "probe", description: "compose probe" }, token);
  console.log("created", r);
} else {
  useLoreAccessToken(token);
  const lore = mode === "clone" ? await LoreSession.clone(`${url}/probe`, dir!, false) : new LoreSession(dir!);
  mkdirSync(join(dir!, "scenes"), { recursive: true });
  copyFileSync(join(fixtures, fixture!), join(dir!, "scenes", "main.tscn"));
  await lore.stage(["scenes"]);
  const rev = await lore.commit(`probe: ${fixture}`);
  await lore.push();
  console.log("pushed", rev);
}
