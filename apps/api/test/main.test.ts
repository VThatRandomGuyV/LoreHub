// startApi / stop: a real listen on 127.0.0.1, without a Lore server (health needs no Lore call).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.ts";
import { startApi, type RunningApi } from "../src/main.ts";
import { cleanupStack } from "./cleanup.ts";
import { until } from "./processing/harness.ts";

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

/** util-linux's `script` runs a command in a terminal of its own, which closes when `script` is killed. */
const TERMINAL = process.platform === "linux" && /util-linux/.test(spawnSync("script", ["--version"], { encoding: "utf8" }).stdout ?? "");

test("closing the terminal stops the API and its runner cleanly: both locks are released (#84)", { skip: !TERMINAL && "needs a real terminal: Linux and util-linux's script" }, async t => {
  const port = await freePort();
  const { dir, lock, defer } = setup(t, port);
  const servers = [{ id: "closed", url: "lore://127.0.0.1:9" }];
  // With a supervised runner the API logs while it stops, to a terminal that no longer exists.
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ workRoot: "work", servers: [{ url: servers[0]!.url }] }));
  writeFileSync(join(dir, "api.json"), JSON.stringify({
    listen: { host: "127.0.0.1", port }, dataDir: "data", reportsDir: "reports", servers, auth: { mode: "development" },
    processing: { runner: { port: await freePort(), supervise: { config: "runner.json" } }, admin: { port: await freePort() } },
  }));
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const terminal = spawn("script", ["-qec", `exec "${process.execPath}" --experimental-strip-types --no-warnings "${main}"`, "/dev/null"], {
    env: { ...process.env, LOREHUB_CONFIG: join(dir, "api.json") }, stdio: ["pipe", "ignore", "ignore"],
  });
  defer(() => terminal.kill("SIGKILL"));
  const runnerLock = join(dir, "work", "runner.lock");
  await until(() => existsSync(runnerLock), "the supervised runner to start", 30_000);
  const { pid } = JSON.parse(readFileSync(lock, "utf8")) as { pid: number };
  const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  defer(() => { if (running()) process.kill(pid, "SIGKILL"); });

  terminal.kill("SIGKILL");
  await until(() => !running(), "the API to exit", 30_000);
  assert.equal(existsSync(lock), false, "the data directory is released");
  assert.equal(existsSync(runnerLock), false, "the runner's work root is released");
});
