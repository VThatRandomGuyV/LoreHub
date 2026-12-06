// A36.6, profile B (section 13.2) on Linux: the API runs as one OS user (here root, the test's own),
// the runner as another (uid 65534, "nobody") with its own configuration, 0600 token file and work
// root, connecting over loopback. The runner's user gets EACCES on the API's data and report
// directories, and the runner still claims, produces and publishes. It needs root to start a
// process as another user, so it runs only as root on Linux (the WSL root run; see docs/runner.md).
// The directories above the API's are opened to everyone, so only the data and report directories'
// own modes (0700, the API's start-up check) stand between the runner's user and their contents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, harness, until, REV } from "../../api/test/processing/harness.ts";
import { SERVERS } from "../../api/test/report-fixtures.ts";
import { ADMIN_TOKEN_FILE, JOB_STORE_FILE } from "../../api/src/processing/processing.ts";

const NOBODY = 65534;
const root = process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0;
const FIXTURE = fileURLToPath(new URL("./fixtures/supervised.ts", import.meta.url));

/** What `path` gives uid 65534: "ok" or the error code. */
function asNobody(operation: "readdir" | "read" | "write", path: string): string {
  const script = `const fs = require("node:fs"); try { ${operation === "readdir" ? "fs.readdirSync(p)" : operation === "read" ? "fs.readFileSync(p)" : "fs.writeFileSync(p, 'x', { flag: 'wx' })"}; console.log("ok"); } catch (e) { console.log(e.code); }`;
  const out = spawnSync(process.execPath, ["-e", `const p = ${JSON.stringify(path)}; ${script}`], { uid: NOBODY, gid: NOBODY, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, encoding: "utf8" });
  return out.stdout.trim() || `status ${out.status}: ${out.stderr}`;
}

test("A36.6: profile B: a runner under its own OS user gets EACCES on the API's data and report directories, and still publishes", { skip: !root && "needs root on Linux (it starts the runner as uid 65534)", timeout: 90_000 }, async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  // Open their parent (mkdtemp made it 0700), so their own modes are what is tested.
  chmodSync(h.dir, 0o755);
  for (const [path, what] of [[h.dataDir, "data"], [h.reportsDir, "report"]] as const) {
    const st = statSync(path);
    assert.deepEqual([st.uid, st.mode & 0o777], [0, 0o700], `the ${what} directory is the API user's, 0700`);
  }

  // The runner's user: a home, its configuration, its token file (0600) and its work root, all its own.
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "profile-b", servers: ["local"] });
  const token = added.body.token as string;
  const home = mkdtempSync(join(tmpdir(), "lorehub-profile-b-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  chmodSync(home, 0o700);
  mkdirSync(join(home, "tmp"), { mode: 0o700 });
  writeFileSync(join(home, "fixture.json"), JSON.stringify({ mode: "service" }));
  writeFileSync(join(home, "runner.token"), `${token}\n`, { mode: 0o600 });
  const config = join(home, "runner.config.json");
  writeFileSync(config, JSON.stringify({ api: h.api.runnerUrl, tokenFile: "runner.token", workRoot: "work", servers: SERVERS.map(s => ({ url: s.url })), limits: { minFreeMiB: 0 } }));
  for (const path of [home, join(home, "tmp"), join(home, "fixture.json"), join(home, "runner.token"), config]) chownSync(path, NOBODY, NOBODY);

  // EACCES for the runner's user, wherever it looks in the API's directories.
  assert.equal(asNobody("readdir", h.dir), "ok", "the parent is open: the directories' own modes decide");
  for (const path of [h.dataDir, h.reportsDir]) {
    assert.equal(asNobody("readdir", path), "EACCES", path);
    assert.equal(asNobody("write", join(path, "planted")), "EACCES", path);
  }
  for (const name of [ADMIN_TOKEN_FILE, JOB_STORE_FILE]) assert.equal(asNobody("read", join(h.dataDir, name)), "EACCES", name);
  assert.equal(asNobody("read", join(home, "runner.token")), "ok", "its own token file it reads");

  // The runner as that user, over loopback, publishes.
  const lines: string[] = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", FIXTURE], {
    uid: NOBODY, gid: NOBODY, cwd: home, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: join(home, "tmp"), LOREHUB_RUNNER_CONFIG: config },
  });
  const exited = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c: Buffer) => lines.push(...c.toString("utf8").split("\n").filter(Boolean)));

  const job = await h.admin.enqueue();
  await until(async () => (await h.admin.job(job.id)).job.state === "succeeded", "the job to succeed", 60_000);
  const done = await h.admin.job(job.id);
  const runners = (await h.admin.call("GET", "/admin/v1/runners")).body.runners;
  assert.equal(done.attempts.at(-1).runnerId, runners.find((r: { name: string }) => r.name === "profile-b").id);
  assert.equal((await call(h.api.url, "GET", `/api/repos/local/game/revisions/${REV}/report`)).body.state, "available");
  assert.equal(statSync(join(home, "work")).uid, NOBODY, "its work root is its own");

  child.kill("SIGTERM");
  assert.equal(await exited, 0, lines.join("\n"));
  for (const l of lines) assert.ok(!l.includes(token), `a token in the runner's output: ${l}`);
});
