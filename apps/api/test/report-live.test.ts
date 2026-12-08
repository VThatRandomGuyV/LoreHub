// Live: a report made by the real generator (a child process, as an operator runs it), looked
// up through a running API over a real LoreBrowser. Read only: nothing is pushed. The report
// goes to a temporary store.
//   LOREHUB_LORE_URL  a repository seeded by scripts/seed-lore-test-repo.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReportLookup, RepositorySummary, ResolvedBranch, RevisionDetail } from "@lorehub/api-types";
import { parseConfig } from "../src/config.ts";
import { startApi } from "../src/main.ts";
import { cleanupStack } from "./cleanup.ts";
import { available } from "./report-fixtures.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

const URL_ = process.env.LOREHUB_LORE_URL;
const skip = !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts";
const CLI = fileURLToPath(new URL("../../cli/src/lorehub-lore.ts", import.meta.url));

test("live: generate, look up, replace, look up again", { skip }, async t => {
  const defer = cleanupStack(t);
  const serverUrl = URL_!.replace(/\/[^/]+\/?$/, "");
  const repo = URL_!.replace(/\/$/, "").split("/").pop()!;
  const dir = mkdtempSync(join(tmpdir(), "lorehub-report-live-"));
  defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const port = await new Promise<number>(resolve => {
    const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
  const config = parseConfig({ listen: { port }, dataDir: "data", servers: [{ id: "test", url: serverUrl }], reportsDir: "reports", auth: { mode: "development" } }, dir);
  const api = await startApi(config, "silent"); // before the store exists
  defer(() => api.stop());
  const get = (path: string) => new Promise<{ status: number; headers: Record<string, unknown>; body: string; ms: number }>((resolve, reject) => {
    const started = performance.now();
    request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` }, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("data", c => chunks.push(c as Buffer));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), ms: Math.round(performance.now() - started) }));
    }).on("error", reject).end();
  });
  const base = `/api/repos/test/${encodeURIComponent(repo)}`;
  const listed = JSON.parse((await get("/api/servers/test/repositories")).body) as RepositorySummary[];
  const repositoryId = listed.find(r => r.name === repo)!.id;
  const revision = (JSON.parse((await get(`${base}/resolve?branch=main`)).body) as ResolvedBranch).revision;
  const lookup = () => get(`${base}/revisions/${revision}/report`);
  const generate = (...extra: string[]) => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, "report",
      "--url", URL_!, "--repository-id", repositoryId, "--revision", revision, "--store", config.reportsDir, ...extra], { encoding: "utf8", timeout: 300_000 });
    assert.equal(r.status, 0, r.stderr);
    return /generation ([0-9a-f]{32})/.exec(r.stdout)![1]!;
  };

  const none = await lookup();
  assert.deepEqual([none.status, JSON.parse(none.body)], [200, { state: "missing", repositoryId, revision, otherProcessorVersions: [] }]);
  assert.equal(existsSync(config.reportsDir), false, "a lookup creates nothing");

  const first = generate();
  const cold = await lookup();
  assert.deepEqual([cold.status, cold.headers["cache-control"], cold.headers["content-type"]], [200, "no-store", "application/json; charset=utf-8"]);
  const found = JSON.parse(cold.body) as ReportLookup;
  const report = available(found);
  assert.deepEqual([found.repositoryId, found.revision, report.generation, report.status, report.limited], [repositoryId, revision, first, "partial", false]);
  assert.equal(Object.values(report.coverage).reduce((a, n) => a + n), report.files.length);

  // Against the generator's own file: nothing lost, nothing extra.
  const serverDir = readdirSync(config.reportsDir).find(n => /^[0-9a-f]{16}$/.test(n))!;
  const path = join(config.reportsDir, serverDir, repositoryId, revision, `${PROCESSOR_VERSION}.json`);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(report.files.map(f => [f.path, f.previousPath, f.kind, f.processing, f.code, f.semantic?.eventCount ?? null]),
    stored.report.files.map((f: any) => [f.path, f.previousPath, f.kind, f.processing.status, f.processing.code ?? null, f.processing.output?.result.changes.length ?? null]));
  const codes = report.files.map(f => f.code ?? f.processing);
  for (const code of ["diffed", "handler_error", "handler_unsupported", "no_handler", "added", "removed"]) assert.ok(codes.includes(code as never), code);
  for (const f of report.files) {
    const result = stored.report.files.find((s: any) => s.path === f.path && s.kind === f.kind).processing.output?.result;
    if (result) assert.deepEqual(f.semantic!.events.map(e => e.text), result.changes.map((c: any) => c.text));
  }
  for (const secret of [serverUrl, new URL(serverUrl).host, "\"source\"", "contentId", dir, dir.replace(/\\/g, "\\\\")]) assert.equal(cold.body.includes(secret), false, secret);

  // The same identity and base as the revision page's own data.
  const detail = JSON.parse((await get(`${base}/revisions/${revision}`)).body) as RevisionDetail;
  assert.deepEqual([found.repositoryId, report.base], [detail.repositoryId, detail.base]);
  const keyOf = (c: { kind: string; path: string; previousPath?: string }) => `${c.kind} ${c.path} ${c.previousPath ?? ""}`;
  assert.deepEqual(report.files.map(keyOf).sort(), detail.changes.map(keyOf).sort());

  const warm = await lookup();
  assert.equal(warm.body, cold.body);
  const second = generate("--replace");
  assert.notEqual(second, first);
  assert.equal(available(JSON.parse((await lookup()).body) as ReportLookup).generation, second, "the replacement, not the cached report");
  t.diagnostic(`lookup without a report ${none.ms} ms, first read ${cold.ms} ms, cached ${warm.ms} ms; stored ${statSync(path).size} bytes, sent ${cold.body.length} bytes`);
});
