/**
 * Seeds an empty Lore repository with two revisions built from the local
 * samples/ files, for the integration test (apps/cli/test/lore.integration.test.ts).
 *
 *   node --experimental-strip-types scripts/seed-lore-test-repo.ts <lore://host:port/repo> <empty directory>
 *
 * Clones the repository into the directory (a working tree), then commits and
 * pushes revision 1 (initial files) and revision 2 (one change of every kind).
 * Refuses to run against a repository that already has revisions.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoreSession } from "../packages/lore-client/src/sdk.ts";

const [url, dir] = process.argv.slice(2);
if (!url || !dir) {
  console.error("usage: seed-lore-test-repo.ts <lore://host:port/repo> <empty directory>");
  process.exit(2);
}
const samples = fileURLToPath(new URL("../samples/", import.meta.url));
if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
mkdirSync(dir, { recursive: true });

const lore = await LoreSession.clone(url, dir, false);
const head = await lore.revision("");
if (!/^0+$/.test(head.revision)) throw new Error(`${url} already has revisions (at ${head.revisionNumber}); seed an empty repository`);

const put = (path: string, sample: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  copyFileSync(join(samples, `${sample}.uasset`), join(dir, path));
};
const text = (path: string, body: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
};
async function commit(message: string) {
  await lore.stage(["Content", "Docs"]);
  const rev = await lore.commit(message);
  await lore.push();
  console.log(`pushed: ${message} ${rev}`);
}

// Revision 1: initial files.
put("Content/Blueprints/BP_Exp.uasset", "BP_Exp-RenameVar-Before");
put("Content/AI/BB_Exp.uasset", "BB_Exp-ReplaceLast-Before");
put("Content/Materials/M_Exp.uasset", "M_Exp-AddExpression-Before");
put("Content/AI/BP_AIBaseController.uasset", "BP_AIBaseController-Before");
put("Content/AI/BB_AI_Base.uasset", "BB_AI_Base-Before");
put("Content/Broken.uasset", "BP_Exp-MoveNode-Before");
text("Docs/notes.txt", "LoreHub integration test repository.\nRevision 1.\n");
await commit("LoreHub test: initial files");

// Revision 2: one change of every kind.
put("Content/Blueprints/BP_Exp.uasset", "BP_Exp-RenameVar-After");          // modified: variable renamed
put("Content/AI/BB_Exp.uasset", "BB_Exp-ReplaceLast-After");                 // modified: key removed + added
put("Content/Materials/M_Exp.uasset", "M_Exp-AddExpression-After");          // modified: unsupported class
rmSync(join(dir, "Content/AI/BP_AIBaseController.uasset"));                  // removed
mkdirSync(join(dir, "Content/AI/Blackboards"), { recursive: true });
renameSync(join(dir, "Content/AI/BB_AI_Base.uasset"), join(dir, "Content/AI/Blackboards/BB_AI_Base.uasset")); // moved, same content
put("Content/Blueprints/BP_New.uasset", "BP_Exp-Multi-After");               // added
writeFileSync(join(dir, "Content/Broken.uasset"), "this is not an Unreal package\n"); // modified: unreadable
text("Docs/notes.txt", "LoreHub integration test repository.\nRevision 2.\n"); // modified: no handler
await commit("LoreHub test: one change of every kind");
