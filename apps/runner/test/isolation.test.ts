// A36.1 and A36.2 on the runner's side (sections 13.2, 13.3): with NODE_OPTIONS (a preload) and a
// secret in the runner's own environment, the worker it starts inherits neither, only the
// allow-list; and nothing the supervisor logs, its runner's forwarded output included, holds a
// token. This file sets NODE_OPTIONS in its own process's environment (each test file is its own
// process), after it has started, so only the children it starts could see it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { harness, until } from "../../api/test/processing/harness.ts";
import { SERVERS } from "../../api/test/report-fixtures.ts";
import { RunnerSupervisor } from "../../api/src/processing/supervisor.ts";
import { WINDOWS_SPAWN_ADDS, WORKER_ENVIRONMENT } from "../../cli/src/report/worker-environment.ts";
import { POSIX, runnerFor, tempDir } from "./helpers.ts";

const SECRET = "LOREHUB-RUNNER-SECRET-91af";

test("A36.1: the runner's worker inherits only the allow-list: no NODE_OPTIONS preload, no secret", async t => {
  const preload = pathToFileURL(fileURLToPath(new URL("../../cli/test/fixtures/mark-preloaded.mjs", import.meta.url))).href;
  process.env.NODE_OPTIONS = `--import ${preload}`;
  process.env.LOREHUB_RUNNER_TEST_SECRET = SECRET;
  t.after(() => {
    delete process.env.NODE_OPTIONS;
    delete process.env.LOREHUB_RUNNER_TEST_SECRET;
  });
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const pids = join(tempDir(t), "pids");
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "inherit", LOREHUB_FAKE_PIDS: pids }, heartbeatMs: 200 });
  await h.admin.enqueue();
  assert.equal((await r.event("ended")).outcome, "done");
  const seen = JSON.parse(readFileSync(`${pids}.inherit.json`, "utf8")) as { names: string[]; preloaded: boolean; stdout: string; stderr: string };
  assert.equal(seen.preloaded, false, "NODE_OPTIONS did not reach the worker");
  const fold = (n: string) => (POSIX ? n : n.toUpperCase());
  const allowed = new Set([...WORKER_ENVIRONMENT, "LOREHUB_FAKE_WORKER", "LOREHUB_FAKE_PIDS", ...(POSIX ? [] : WINDOWS_SPAWN_ADDS)].map(fold));
  assert.deepEqual(seen.names.filter(n => !allowed.has(fold(n))), []);
  // Drained pipes (a socketpair on Linux), never the runner's own stdout or stderr (section 11).
  for (const kind of [seen.stdout, seen.stderr]) assert.ok(["pipe", "socket"].includes(kind), kind);
});

test("A36.2: nothing the supervisor logs, its runner's forwarded output included, holds a token", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "watched", servers: ["local"] });
  const token = added.body.token as string;
  const dir = tempDir(t);
  const runnerDir = join(dir, "runner");
  mkdirSync(runnerDir);
  writeFileSync(join(runnerDir, "fixture.json"), JSON.stringify({ mode: "real", worker: "valid" }));
  const config = join(runnerDir, "runner.config.json");
  writeFileSync(config, JSON.stringify({ workRoot: "work", servers: SERVERS.map(s => ({ url: s.url })), limits: { minFreeMiB: 0 } }));
  const lines: string[] = [];
  const supervisor = new RunnerSupervisor({
    name: "watched", config, api: h.api.runnerUrl!, token,
    log: (level, fields, message) => lines.push(`${level} ${JSON.stringify(fields)} ${message}`),
    script: fileURLToPath(new URL("./fixtures/supervised.ts", import.meta.url)), restartBackoffMs: [100],
  });
  supervisor.start();
  t.after(() => supervisor.stop());
  const job = await h.admin.enqueue();
  await until(async () => (await h.admin.job(job.id)).job.state === "succeeded", "the job to succeed", 30_000);
  await supervisor.stop();
  assert.ok(lines.some(l => l.includes("runner: claimed job")), `the runner's output was forwarded:\n${lines.join("\n")}`);
  assert.ok(lines.some(l => l.includes("runner: stopped")));
  for (const l of lines) assert.ok(!l.includes(token), `a token in the log: ${l}`);
  assert.equal(existsSync(join(runnerDir, "work", "runner.lock")), false);
});
