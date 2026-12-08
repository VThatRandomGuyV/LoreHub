/**
 * Restore drill for the Lore server's store (docs/operations.md, "Lore server backup and
 * restore"). Proves that a store snapshot can be served and read, without touching the live
 * server or its store:
 *
 *   1. copies the snapshot into a new private work directory (snapshot-copy.ts: the snapshot
 *      path is resolved, interior links are refused, and the copy is checked to be independent);
 *   2. starts a disposable loreserver on it, on loopback, on other ports, with the same JWT
 *      issuer as the live server (so the existing read token works), and no TLS;
 *   3. with LoreHub's own reader, lists the restored repositories and branches, reads the root
 *      folder and the latest history page of every branch head, and, with --live, compares
 *      them with the live server;
 *   4. stops the disposable server and deletes the work directory.
 *
 *   node --experimental-strip-types --no-warnings scripts/ops/lore-restore-drill.ts \
 *     --snapshot <store snapshot dir> --loreserver <loreserver binary> \
 *     --token-file /etc/lorehub/lore.token [--live lores://127.0.0.1:41337] \
 *     [--issuer http://127.0.0.1:41340] [--port 45337] [--work <parent dir>] [--keep]
 *
 * Without --live (the live server is gone: disaster recovery) it only proves the snapshot is
 * served and readable; there is nothing to compare it with.
 *
 * Run it as a user that can read the snapshot and the token file (the API's user can read its
 * own token). Set SSL_CERT_FILE for a lores:// live server, as the API does. Reads only: it
 * never writes to the live server or the snapshot.
 *
 * Exit 0: every repository and branch of the snapshot is readable and, with --live, every live
 * repository and branch is in the snapshot and each snapshot head equals the live head or is an
 * earlier revision of the same live branch (pushed after the snapshot) whose root folder reads
 * the same on both. Exit 1: anything else, including a repository or branch the snapshot lacks
 * or a failed read. Exit 2: usage.
 *
 * Coverage: root folders and one history page per branch, not every object, so a damaged blob
 * deeper in the tree or in older history is not detected.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { LoreBrowser, readLoreAccessTokenFile, useLoreAccessToken, type Branch } from "../../packages/lore-client/src/index.ts";
import { assertIndependent, copySnapshot } from "./snapshot-copy.ts";

const { values: args } = parseArgs({
  options: {
    snapshot: { type: "string" },
    loreserver: { type: "string" },
    live: { type: "string" },
    "token-file": { type: "string" },
    issuer: { type: "string", default: "http://127.0.0.1:41340" },
    audience: { type: "string", default: "lore" },
    port: { type: "string", default: "45337" },
    work: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});
const port = Number(args.port);
if (!args.snapshot || !args.loreserver || !args["token-file"] || !Number.isInteger(port) || port < 1 || port > 65533) {
  console.error("usage: lore-restore-drill.ts --snapshot <dir> --loreserver <binary> --token-file <file> [--live <url>] [--issuer <url>] [--port <n>] [--work <dir>] [--keep]");
  process.exit(2);
}
const httpPort = port + 2;
const say = (line: string) => console.log(`drill: ${line}`);

const work = mkdtempSync(join(resolve(args.work ?? process.env.TMPDIR ?? "/tmp"), "lore-restore-drill-"));
const store = join(work, "store");
const config = join(work, "config");
let server: ReturnType<typeof spawn> | null = null;
let browser: LoreBrowser | null = null;
let failures = 0;

try {
  const copied = copySnapshot(args.snapshot, store);
  say(`copied ${copied.source} to ${store} (${copied.files} files)`);
  mkdirSync(config, { mode: 0o700 });
  // The same issuer, audience and claim as the live server's [server.auth], on loopback only.
  writeFileSync(join(config, "local.toml"), [
    `[server.quic]\nhost = "127.0.0.1"\nport = ${port}`,
    `[server.grpc]\nhost = "127.0.0.1"\nport = ${port}`,
    `[server.http]\nhost = "127.0.0.1"\nport = ${httpPort}`,
    `[server.auth]\njwt_issuer = "${args.issuer}"\njwt_audience = ["${args.audience}"]\npermission_claim = "lore_actions"\nimplicit_actions = []\nbaseline_access = "reachable"`,
    `[server.auth.oidc]\nclient_id = "lore-cli"`,
    `[server.auth.jwk]\nendpoint = "${args.issuer}/jwks.json"`,
    `[immutable_store.local]\npath = "${store}"`,
    `[mutable_store.local]\npath = "${store}"`,
  ].join("\n\n") + "\n", { mode: 0o600 });

  assertIndependent(copied.source, store); // again, just before a server may write to it
  server = spawn(args.loreserver, ["--config", config], { stdio: ["ignore", "ignore", "pipe"] });
  let serverLog = "";
  server.stderr!.on("data", (chunk: Buffer) => { serverLog = (serverLog + chunk.toString()).slice(-4000); });
  const exited = new Promise<number | null>(done => server!.once("exit", code => done(code)));
  await waitHealthy(`http://127.0.0.1:${httpPort}/health_check`, exited, () => serverLog);
  say(`disposable server up on lore://127.0.0.1:${port}`);

  useLoreAccessToken(readLoreAccessTokenFile(args["token-file"]));
  browser = LoreBrowser.open({
    dataDir: join(work, "reader"),
    servers: [
      { id: "restored", url: `lore://127.0.0.1:${port}` },
      ...(args.live ? [{ id: "live", url: args.live }] : []),
    ],
  });

  const restored = await browser.repositories("restored");
  const live = new Map(args.live ? (await browser.repositories("live")).map(r => [r.name, r]) : []);
  say(args.live ? `${restored.length} repositories in the snapshot, ${live.size} on the live server` : `${restored.length} repositories in the snapshot; no live server to compare with`);
  // Fails closed: a repository made after the snapshot needs a newer snapshot to pass.
  for (const name of live.keys()) if (!restored.some(r => r.name === name)) fail(`${name}: on the live server but not in the snapshot (if it is newer than the snapshot, drill a newer one)`);

  for (const repo of restored) {
    const twin = live.get(repo.name);
    if (!twin) {
      if (args.live) say(`  ${repo.name}: in the snapshot only (deleted or renamed since?)`);
    } else if (twin.id !== repo.id) {
      fail(`${repo.name}: repository id ${repo.id} in the snapshot, ${twin.id} live`);
      continue;
    }
    const branches = (await browser.branches("restored", repo.name)).branches;
    const liveBranches = twin ? new Map((await browser.branches("live", repo.name)).branches.map(b => [b.name, b])) : new Map<string, Branch>();
    for (const name of liveBranches.keys()) if (!branches.some(b => b.name === name)) fail(`${repo.name}@${name}: on the live server but not in the snapshot (if it is newer than the snapshot, drill a newer one)`);
    for (const branch of branches) {
      const root = await browser.tree("restored", repo.name, branch.latestRevision);
      const history = await browser.history("restored", repo.name, branch.latestRevision, { limit: 100 });
      const where = `${repo.name}@${branch.name}`;
      const liveBranch = liveBranches.get(branch.name);
      if (!liveBranch) {
        say(`  ${where}: ${short(branch.latestRevision)} readable (${root.entries.length} root entries, ${history.revisions.length} history entries)${args.live ? "; branch not on the live server" : ""}`);
      } else if (liveBranch.latestRevision === branch.latestRevision) {
        const liveRoot = await browser.tree("live", repo.name, branch.latestRevision);
        const same = JSON.stringify(liveRoot.entries) === JSON.stringify(root.entries);
        if (same) say(`  ${where}: ${short(branch.latestRevision)} same head, root folder identical (${root.entries.length} entries)`);
        else fail(`${where}: same head ${short(branch.latestRevision)} but the root folder differs`);
      } else if (await inHistory(browser, repo.name, liveBranch.latestRevision, branch.latestRevision)) {
        // The live server still has the snapshot's head as an older revision: compare that.
        const liveRoot = await browser.tree("live", repo.name, branch.latestRevision);
        if (JSON.stringify(liveRoot.entries) === JSON.stringify(root.entries)) say(`  ${where}: ${short(branch.latestRevision)} root folder identical to the same revision live; live is ahead at ${short(liveBranch.latestRevision)} (pushed after the snapshot)`);
        else fail(`${where}: ${short(branch.latestRevision)} is in the live history but its root folder differs`);
      } else {
        fail(`${where}: snapshot head ${short(branch.latestRevision)} is not in the live branch's history (live ${short(liveBranch.latestRevision)})`);
      }
    }
  }
} catch (e) {
  fail(`drill aborted: ${(e as Error).message}`);
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    const stopped = await Promise.race([new Promise(done => server!.once("exit", () => done(true))), delay(15_000).then(() => false)]);
    if (!stopped) server.kill("SIGKILL");
  }
  if (args.keep) say(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
say(failures > 0 ? `FAIL: ${failures} problem(s)` : args.live ? "PASS: the snapshot restores and matches the live server" : "PASS: the snapshot restores and is readable (no live comparison)");
process.exit(failures === 0 ? 0 : 1);

function fail(message: string): void {
  failures++;
  console.log(`drill: FAIL ${message}`);
}

function short(hash: string): string {
  return hash.slice(0, 12);
}

function delay(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms).unref());
}

async function waitHealthy(url: string, exited: Promise<number | null>, log: () => string): Promise<void> {
  let gone = false;
  void exited.then(() => { gone = true; });
  for (let i = 0; i < 60; i++) {
    if (gone) throw new Error(`the disposable loreserver exited at start:\n${log()}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not listening yet */ }
    await delay(500);
  }
  throw new Error(`the disposable loreserver did not become healthy in 30 s:\n${log()}`);
}

/** Whether `wanted` is in the live branch history anchored at `head` (first 2,000 revisions). */
async function inHistory(reader: LoreBrowser, repo: string, head: string, wanted: string): Promise<boolean> {
  let cursor: string | null = null;
  for (let seen = 0; seen < 2000;) {
    const page = await reader.history("live", repo, head, { cursor, limit: 100 });
    if (page.revisions.some(r => r.revision === wanted)) return true;
    seen += page.revisions.length;
    cursor = page.nextCursor;
    if (!cursor) return false;
  }
  return false;
}
