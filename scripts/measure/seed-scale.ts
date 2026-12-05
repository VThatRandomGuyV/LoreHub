/**
 * Seeds a synthetic repository for scale measurements (scripts/measure/pipeline.ts).
 * Every file is random bytes or generated text: no real or private assets.
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/seed-scale.ts <lore://127.0.0.1:port/<name>-scale> <empty directory>
 *     [--text 2000] [--assets 300] [--asset-kib 64] [--large 8] [--large-mib 8]
 *     [--change-assets 200] [--change-large 4] [--change-text 500] [--add 100] [--remove 50] [--move 20]
 *
 * Refuses anything but a loopback server and a repository name ending in "-scale", and a
 * repository that already has revisions: it is meant for a throwaway local `loreserver`,
 * never a shared server. Pushes three revisions:
 *   r1  every file
 *   r2  modified .uasset files (small and large), modified, added, removed and moved text
 *   r3  one small text edit (fixed per-job cost on a large repository)
 *
 * The ".uasset" files are random bytes. The differ accepts them by extension, so the
 * generator sizes and downloads both sides, then the differ refuses them quickly.
 */
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { LoreSession } from "@lorehub/lore-client";

const args = process.argv.slice(2);
const [url, dir] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const opt = (name: string, d: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};
if (!url || !dir) {
  console.error("usage: seed-scale.ts <lore://127.0.0.1:port/<name>-scale> <empty directory> [options]");
  process.exit(2);
}
const u = new URL(url.replace(/^lore:/, "http:"));
if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || !u.pathname.endsWith("-scale")) {
  console.error("refused: only a loopback server and a repository whose name ends in -scale");
  process.exit(2);
}
if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
mkdirSync(dir, { recursive: true });

const n = {
  text: opt("text", 2000), assets: opt("assets", 300), assetKiB: opt("asset-kib", 64), large: opt("large", 8), largeMiB: opt("large-mib", 8),
  changeAssets: opt("change-assets", 200), changeLarge: opt("change-large", 4), changeText: opt("change-text", 500),
  add: opt("add", 100), remove: opt("remove", 50), move: opt("move", 20),
};
const put = (path: string, bytes: Uint8Array | string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), bytes);
};
const textPath = (i: number) => `Docs/d${Math.floor(i / 100)}/note-${i}.txt`;
const textBody = (i: number, r: number) => `Synthetic note ${i}, revision ${r}.\n${"lorem ipsum dolor sit amet ".repeat(36)}\n`;
const assetPath = (i: number) => `Content/c${Math.floor(i / 50)}/A_${i}.uasset`;
const largePath = (i: number) => `Content/Large/L_${i}.uasset`;

const lore = await LoreSession.clone(url, dir, false);
const head = await lore.revision("");
if (!/^0+$/.test(head.revision)) throw new Error(`${url} already has revisions; seed an empty repository`);
async function commit(message: string) {
  const t = performance.now();
  await lore.stage(["Content", "Docs"]);
  const rev = await lore.commit(message);
  await lore.push();
  console.log(JSON.stringify({ message, revision: rev, commitAndPushMs: Math.round(performance.now() - t) }));
}

for (let i = 0; i < n.text; i++) put(textPath(i), textBody(i, 1));
for (let i = 0; i < n.assets; i++) put(assetPath(i), randomBytes(n.assetKiB * 1024));
for (let i = 0; i < n.large; i++) put(largePath(i), randomBytes(n.largeMiB * 2 ** 20));
await commit(`scale r1: ${n.text} text, ${n.assets} x ${n.assetKiB} KiB and ${n.large} x ${n.largeMiB} MiB random .uasset`);

for (let i = 0; i < n.changeAssets; i++) put(assetPath(i), randomBytes(n.assetKiB * 1024));
for (let i = 0; i < n.changeLarge; i++) put(largePath(i), randomBytes(n.largeMiB * 2 ** 20));
for (let i = 0; i < n.changeText; i++) put(textPath(i), textBody(i, 2));
for (let i = 0; i < n.add; i++) put(textPath(n.text + i), textBody(n.text + i, 2));
for (let i = 0; i < n.remove; i++) rmSync(join(dir, textPath(n.text - 1 - i)));
for (let i = 0; i < n.move; i++) {
  const from = textPath(n.changeText + i);
  mkdirSync(join(dir, "Docs/moved"), { recursive: true });
  renameSync(join(dir, from), join(dir, `Docs/moved/note-${n.changeText + i}.txt`));
}
await commit(`scale r2: ${n.changeAssets} + ${n.changeLarge} .uasset modified, text ${n.changeText} modified, ${n.add} added, ${n.remove} removed, ${n.move} moved`);

put(textPath(n.text + n.add), "one small edit\n");
await commit("scale r3: one small text file");
