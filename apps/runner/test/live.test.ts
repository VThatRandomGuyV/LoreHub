// Live, read only (stage 4 acceptance): the real API (real LoreBrowser, processing on) supervises
// the real runner (profile A), which forks the real worker against a real Lore server. The head of
// main is enqueued through the admin listener; the runner claims it, produces the report and
// publishes it; the existing lookup then finds it available. Nothing is pushed to the repository.
//   LOREHUB_LORE_URL  a repository seeded by scripts/seed-lore-test-repo.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReportLookup, ResolvedBranch } from "@lorehub/api-types";
import { parseConfig } from "../../api/src/config.ts";
import { startApi } from "../../api/src/main.ts";
import { cleanupStack } from "../../api/test/cleanup.ts";
import { call, freePorts, readToken, until } from "../../api/test/processing/harness.ts";

const URL_ = process.env.LOREHUB_LORE_URL;
const skip = !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts";

test("live: enqueue the head of main; the supervised runner claims, produces and publishes; the lookup finds it", { skip, timeout: 600_000 }, async t => {
  const defer = cleanupStack(t);
  const serverUrl = URL_!.replace(/\/[^/]+\/?$/, "");
  const repo = URL_!.replace(/\/$/, "").split("/").pop()!;
  const dir = mkdtempSync(join(tmpdir(), "lorehub-runner-live-"));
  defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  mkdirSync(join(dir, "runner"));
  const runnerConfig = join(dir, "runner", "runner.config.json");
  writeFileSync(runnerConfig, JSON.stringify({ workRoot: "work", servers: [{ url: serverUrl }] }));
  const [browserPort, runnerPort, adminPort] = await freePorts(3);
  const config = parseConfig({
    listen: { port: browserPort }, dataDir: "data", reportsDir: "reports", servers: [{ id: "test", url: serverUrl }], auth: { mode: "development" },
    processing: { runner: { port: runnerPort, supervise: { config: runnerConfig } }, admin: { port: adminPort } },
  }, dir);
  const api = await startApi(config, "silent");
  defer(() => api.stop());
  assert.equal(api.supervisor?.stats().state, "running");
  const admin = (method: string, path: string, body?: object) => call(api.adminUrl!, method, path, { headers: { authorization: `Bearer ${readToken(api)}` }, ...(body && { body }) });

  const base = `/api/repos/test/${encodeURIComponent(repo)}`;
  const head = (await call(api.url, "GET", `${base}/resolve?branch=main`)).body as ResolvedBranch;
  const lookup = async () => (await call(api.url, "GET", `${base}/revisions/${head.revision}/report`)).body as ReportLookup;
  assert.equal((await lookup()).state, "missing");

  const enqueued = await admin("POST", "/admin/v1/jobs", { server: "test", repository: repo, revision: head.revision });
  assert.equal(enqueued.status, 201, enqueued.text);
  const id = enqueued.body.job.id as string;
  const started = performance.now();
  let last = "";
  await until(async () => {
    const job = (await admin("GET", `/admin/v1/jobs/${id}`)).body;
    last = `${job.job.state} ${job.job.code ?? ""}`;
    if (job.job.state === "failed" || job.job.state === "cancelled") throw new Error(`the job ended ${last}`);
    return job.job.state === "succeeded";
  }, "the job to succeed", 300_000);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  t.diagnostic(`enqueue → succeeded in ${seconds} s (${last})`);

  const done = (await admin("GET", `/admin/v1/jobs/${id}`)).body;
  const attempt = done.attempts.at(-1);
  const supervised = (await admin("GET", "/admin/v1/runners")).body.runners.find((r: { name: string }) => r.name === "supervised");
  assert.equal(attempt.runnerId, supervised.id);
  const found = await lookup();
  assert.equal(found.state, "available", JSON.stringify(found));
  if (found.state !== "available") return;
  assert.equal(found.report.generation, attempt.generation);
  // The real worker's report of the seeded revision (as the generator's live test expects it).
  const codes = found.report.files.map(f => f.code ?? f.processing);
  for (const code of ["diffed", "handler_error", "handler_unsupported", "no_handler", "added", "removed"]) assert.ok(codes.includes(code as never), code);
  assert.ok(found.report.files.some(f => (f.semantic?.eventCount ?? 0) > 0), "semantic events from the differ");
  t.diagnostic(`report: ${found.report.status}, ${found.report.files.length} files, generation ${found.report.generation}`);

  // Read only: the branch did not move.
  assert.equal(((await call(api.url, "GET", `${base}/resolve?branch=main`)).body as ResolvedBranch).revision, head.revision);
  await api.stop();
  assert.deepEqual([api.supervisor!.stats().state, api.supervisor!.stats().lastExit?.code], ["stopped", 0]);
});
