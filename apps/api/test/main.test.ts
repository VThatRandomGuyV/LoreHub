// startApi / stop: a real listen on 127.0.0.1, without a Lore server (health needs no Lore call).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.ts";
import { startApi, type RunningApi } from "../src/main.ts";
import { cleanupStack } from "./cleanup.ts";
import { NO_TERMINAL, POSIX, hasEnded, inTerminal, until } from "./processing/harness.ts";

const freePort = () => new Promise<number>(resolve => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});

const health = (url: string, host: string) => new Promise<number>((resolve, reject) => {
  const u = new URL("/api/health", url);
  const req = request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host }, agent: false }, res => { res.resume(); resolve(res.statusCode!); });
  req.on("error", reject);
  req.end();
});

/**
 * A temporary directory and configuration. Cleanup runs in reverse order whatever the test's
 * outcome: every API started through `started` is stopped (stop() is idempotent), then the
 * directory is removed, so a failed assertion never leaves a listener or a lock behind.
 */
function setup(t: { after(fn: () => unknown): void }, port: number) {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-start-"));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const config = parseConfig({ listen: { host: "127.0.0.1", port }, dataDir: "data", servers: [{ id: "closed", url: "lore://127.0.0.1:9" }], auth: { mode: "development" } }, dir);
  const started = (api: RunningApi) => { defer(() => api.stop()); return api; };
  return { dir, config, lock: join(dir, "data", "lorehub.lock"), defer, started };
}

test("startApi listens on loopback; a second instance on the same data directory is refused; stop releases the lock", async t => {
  const port = await freePort();
  const { config, lock, started } = setup(t, port);
  const api = started(await startApi(config, "silent"));
  assert.equal(api.url, `http://127.0.0.1:${port}`);
  assert.equal(await health(api.url, `127.0.0.1:${port}`), 200);
  assert.equal(await health(api.url, `attacker.example:${port}`), 403);
  assert.equal(existsSync(lock), true);

  await assert.rejects(startApi({ ...config, listen: { host: "127.0.0.1", port: await freePort() } }, "silent").then(started), /data directory is in use/);

  const stopping = api.stop();
  assert.equal(api.stop(), stopping, "idempotent");
  await stopping;
  assert.equal(existsSync(lock), false);
  await assert.rejects(health(api.url, `127.0.0.1:${port}`), /ECONNREFUSED/);

  const again = started(await startApi(config, "silent"));
  await again.stop();
});

test("a port already in use fails startup and releases the data directory", async t => {
  const port = await freePort();
  const { config, lock, defer, started } = setup(t, port);
  const blocker: Server = await new Promise(resolve => { const s = createServer().listen(port, "127.0.0.1", () => resolve(s)); });
  defer(() => new Promise<void>(resolve => blocker.close(() => resolve())));
  await assert.rejects(startApi(config, "silent").then(started), /EADDRINUSE/);
  assert.equal(existsSync(lock), false);
});

test("a failure while building the server releases the data directory, and the next start succeeds", async t => {
  const port = await freePort();
  const { config, lock, started } = setup(t, port);
  // An unknown log level makes Fastify's constructor throw, after LoreBrowser.open took the lock.
  await assert.rejects(startApi(config, "no-such-level").then(started), /no-such-level/);
  assert.equal(existsSync(lock), false, "the lock was released");
  const api = started(await startApi(config, "silent"));
  assert.equal(await health(api.url, `127.0.0.1:${port}`), 200);
  await api.stop();
  assert.equal(existsSync(lock), false);
});

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** Writes the configuration of an API with a supervised runner; the environment to start it with, and both locks. */
async function configured(dir: string, port: number) {
  const servers = [{ id: "closed", url: "lore://127.0.0.1:9" }];
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ workRoot: "work", servers: [{ url: servers[0]!.url }] }));
  writeFileSync(join(dir, "api.json"), JSON.stringify({
    listen: { host: "127.0.0.1", port }, dataDir: "data", reportsDir: "reports", servers, auth: { mode: "development" },
    processing: { runner: { port: await freePort(), supervise: { config: "runner.json" } }, admin: { port: await freePort() } },
  }));
  return { env: { LOREHUB_CONFIG: join(dir, "api.json") }, locks: [join(dir, "data", "lorehub.lock"), join(dir, "work", "runner.lock")] as const };
}

for (const paused of [false, true]) {
  test(`closing the terminal${paused ? " while it is paused (Ctrl+S)" : ""} stops the API and its runner cleanly: both locks are released (#84)`, { skip: NO_TERMINAL, timeout: 60_000 }, async t => {
    const port = await freePort();
    const { dir, defer } = setup(t, port);
    const { env, locks } = await configured(dir, port);
    const terminal = inTerminal({ after: defer }, MAIN, env);
    let shown = "";
    terminal.stdout!.setEncoding("utf8").on("data", (chunk: string) => { shown += chunk; });
    await until(() => existsSync(locks[1]) && shown.includes("web app"), "the API and its runner to start", 30_000);
    const { pid } = JSON.parse(readFileSync(locks[0], "utf8")) as { pid: number };
    defer(() => { if (!hasEnded(pid)) process.kill(pid, "SIGKILL"); });

    if (paused) {
      terminal.stdin!.write("\x13");
      await new Promise(r => setTimeout(r, 300));
      const before = shown.length;
      for (let i = 0; i < 3; i++) assert.equal(await health(`http://127.0.0.1:${port}`, `127.0.0.1:${port}`), 200, "a paused terminal holds back the log, not the answers");
      assert.equal(shown.length, before, "the terminal was paused");
    }
    // While it stops, the API logs its runner's end to a terminal that no longer exists.
    terminal.kill("SIGKILL");
    await until(() => hasEnded(pid), "the API to exit", 30_000);
    assert.deepEqual(locks.map(existsSync), [false, false], "the data directory and the runner's work root are released");
  });
}

test("a signal while the API starts is acted on once it has started: exit 0, the lock released (#84)", { skip: !POSIX && "Windows ends the process on a signal" }, async t => {
  const port = await freePort();
  const { dir, defer } = setup(t, port);
  const { env, locks } = await configured(dir, port);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", MAIN], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"] });
  defer(() => child.kill("SIGKILL"));
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve(code ?? signal)));
  await until(() => existsSync(locks[0]), "the data directory to be locked", 30_000);
  child.kill("SIGTERM");
  assert.equal(await exited, 0, output);
  assert.deepEqual(locks.map(existsSync), [false, false]);
});
