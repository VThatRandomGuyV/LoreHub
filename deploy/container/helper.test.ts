/**
 * The in-image half of the `lorehub` helper (helper.ts; design §§9, 10, 12.3; C2 acceptance 2, 4
 * and 5): the provisioning conditions (OD-12), the rendered API configuration as the API's own
 * loader sees it, lock-record checks, the runner records, the exclusive token store and the
 * non-mutating job store check of `unlock api` (F145).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../apps/api/src/config.ts";
import {
  HelperError, PROVISIONER_TOKEN_FILE, checkJobStoreCopy, copyJobStore, parseLockRecord, provisioningDecision, renderApiConfig, runnerState, runnerToken, storeToken,
  stripConfig, summarizeJobStore,
  type AuthSettings,
} from "./helper.ts";

const POSIX = process.platform !== "win32";
const access: AuthSettings = {
  mode: "cloudflare-access",
  teamDomain: "https://example.cloudflareaccess.com",
  audience: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  publicOrigin: "https://lorehub.example.com",
};
const dev: AuthSettings = { mode: "development" };

test("provisioning: only cloudflare-access with the team domain, audience and an https origin, and not turned off", () => {
  assert.deepEqual(provisioningDecision(access, "auto"), { enable: true });
  const off = (s: AuthSettings, want = "auto") => {
    const d = provisioningDecision(s, want);
    assert.equal(d.enable, false);
    return d.enable ? "" : d.reason;
  };
  assert.match(off(dev), /development mode/);
  assert.match(off(dev, "off"), /development mode/);
  assert.match(off(access, "off"), /LOREHUB_PROVISIONING=off/);
  assert.match(off({ ...access, publicOrigin: undefined }), /PUBLIC_ORIGIN is not set/);
  assert.match(off({ ...access, publicOrigin: "http://lorehub.example.com" }), /https origin/);
  assert.match(off({ ...access, publicOrigin: "https://lorehub.example.com/app" }), /no path/);
  assert.match(off({ ...access, publicOrigin: "https://lorehub.example.com/" }), /trailing slash/);
  assert.match(off({ ...access, teamDomain: undefined }), /CF_TEAM_DOMAIN/);
  assert.match(off({ ...access, audience: "" }), /CF_AUDIENCE/);
  assert.throws(() => provisioningDecision({ mode: "none" }, "auto"), /AUTH_MODE/);
  assert.throws(() => provisioningDecision(access, "yes"), /auto or off/);
});

test("render: development mode never gets provisioning, and the API's loader accepts the result", () => {
  const c = renderApiConfig(dev, false);
  assert.deepEqual(c.auth, { mode: "development" });
  assert.equal(c.provisioning, undefined);
  assert.equal(parseConfig(c, "/").auth.mode, "development");
  assert.throws(() => renderApiConfig(dev, true), (e: unknown) => e instanceof HelperError && /never enabled in development mode/.test(e.message));
});

test("render: cloudflare-access carries the Access settings, with provisioning only when asked and allowed", () => {
  const plain = renderApiConfig(access, false);
  assert.deepEqual(plain.auth, { mode: "cloudflare-access", teamDomain: access.teamDomain, audience: access.audience, publicOrigin: access.publicOrigin });
  assert.equal(plain.provisioning, undefined);
  const parsed = parseConfig(plain, "/");
  assert.ok(!parsed.provisioning, "no provisioning section");

  const withCreation = renderApiConfig(access, true);
  assert.deepEqual(withCreation.provisioning, { servers: { main: { loreAccessTokenFile: PROVISIONER_TOKEN_FILE } } });
  const p = parseConfig(withCreation, "/");
  assert.ok(p.provisioning, "the API's loader accepts it");
  assert.notEqual(PROVISIONER_TOKEN_FILE, p.loreAccessTokenFile, "a separate file from the browsing token");

  assert.throws(() => renderApiConfig({ ...access, publicOrigin: undefined }, true), /PUBLIC_ORIGIN is not set/);
  assert.throws(() => renderApiConfig({ ...access, teamDomain: "https://x.example.com/path" }, false), /CF_TEAM_DOMAIN/);
});

test("lock records: only a complete, well-formed record is accepted", () => {
  const good = { pid: 7, hostname: "lorehub", startedAt: "2026-12-12T10:00:00.000Z", token: "0123456789abcdef0123456789abcdef" };
  assert.deepEqual(parseLockRecord(JSON.stringify(good)), good);
  const bad = (text: string, why: RegExp) => {
    const r = parseLockRecord(text);
    assert.equal(typeof r, "string", text);
    assert.match(r as string, why);
  };
  bad("", /empty/);
  bad(JSON.stringify(good).slice(0, 30), /not a complete JSON record/);
  bad("[]", /not a record/);
  bad(JSON.stringify({ ...good, token: undefined }), /fields hostname,pid,startedAt/);
  bad(JSON.stringify({ ...good, extra: 1 }), /fields extra,hostname/);
  bad(JSON.stringify({ ...good, pid: 0 }), /pid/);
  bad(JSON.stringify({ ...good, pid: "7" }), /pid/);
  bad(JSON.stringify({ ...good, hostname: "" }), /hostname/);
  bad(JSON.stringify({ ...good, hostname: "a b" }), /hostname/);
  bad(JSON.stringify({ ...good, startedAt: "yesterday" }), /startedAt/);
  bad(JSON.stringify({ ...good, token: "x" }), /token/);
  bad("x".repeat(5000), /larger/);
});

test("runner records: absent, active or revoked by name", () => {
  const list = JSON.stringify({ runners: [
    { name: "runner-1", revokedAt: "2026-12-12T10:00:00.000Z" },
    { name: "runner-2", revokedAt: null },
  ] });
  assert.equal(runnerState(list, "runner-1"), "revoked");
  assert.equal(runnerState(list, "runner-2"), "active");
  assert.equal(runnerState(list, "runner-3"), "absent");
  assert.throws(() => runnerState("{}", "runner-1"), /runner list/);
  const token = "ab".repeat(32);
  assert.equal(runnerToken(JSON.stringify({ runner: { name: "runner-1" }, token })), token);
  assert.throws(() => runnerToken(JSON.stringify({ runner: {} })), /did not return a runner token/);
  assert.throws(() => runnerToken("not json"), /did not return JSON/);
});

test("store-token: one token, exclusively, private from creation, never replacing a file", () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-helper-"));
  try {
    const file = join(dir, "runner.token");
    const token = "cd".repeat(32);
    assert.throws(() => storeToken(file, ""), /not one runner token/);
    assert.throws(() => storeToken(file, `${token}\n${token}\n`), /not one runner token/);
    assert.throws(() => storeToken(file, "zz".repeat(32)), /not one runner token/);
    assert.deepEqual(readdirSync(dir), [], "a refused input writes nothing");

    storeToken(file, `${token}\n`);
    assert.equal(readFileSync(file, "utf8"), `${token}\n`);
    if (POSIX) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ["runner.token"], "no temporary file is left");

    assert.throws(() => storeToken(file, "ef".repeat(32)), /exists; not replacing it/);
    assert.equal(readFileSync(file, "utf8"), `${token}\n`, "the stored token is unchanged");

    const other = join(dir, "other.token");
    writeFileSync(other, "keep\n");
    assert.throws(() => storeToken(other, token), /exists/);
    assert.equal(readFileSync(other, "utf8"), "keep\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-job-store: an uncheckpointed WAL left by a killed writer is checked on a copy; the source bytes stay as they were", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-helper-jobs-"));
  try {
    const source = join(dir, "data"), scratch = join(dir, "scratch");
    mkdirSync(source); mkdirSync(scratch);
    // A writer that commits three jobs into the WAL without checkpointing and is then killed: no
    // close, no checkpoint (SIGKILL on POSIX, TerminateProcess on Windows), as in V13.
    const child = [
      `const { SqliteJobStore } = await import(${JSON.stringify(new URL("../../packages/jobs-sqlite/src/index.ts", import.meta.url).href)});`,
      `const path = ${JSON.stringify(join(source, "jobs.db"))};`,
      "const s = new SqliteJobStore({ path, clock: { now: () => Date.UTC(2026, 0, 1) } });",
      "for (let i = 0; i < 3; i++) s.enqueue({ server: '0123456789abcdef', repositoryId: 'a'.repeat(32), revision: String(i + 1).padStart(64, '0'), baseline: 'first-parent:' + 'c'.repeat(64), processorVersion: '1' });",
      "process.kill(process.pid, 'SIGKILL');",
    ].join("\n");
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", child], { stdio: "inherit" });
    const hashes = () => readdirSync(source).sort().map(f => `${f}:${createHash("sha256").update(readFileSync(join(source, f))).digest("hex")}`);
    assert.ok(statSync(join(source, "jobs.db-wal")).size > 0, "the killed writer left WAL frames");
    const before = hashes();

    const out = await checkJobStoreCopy(source, scratch);
    assert.match(out, /^schema=\d+ jobs=3 attempts=0 events=\d+ wal=[1-9]\d*$/, "the copy includes the WAL's jobs");
    assert.deepEqual(hashes(), before, "no source file changed, appeared or disappeared");
    assert.ok(existsSync(join(scratch, "check.db")));

    // A second copy into the same scratch directory is refused (nothing is overwritten), and a
    // rollback journal is refused before anything is read.
    await assert.rejects(checkJobStoreCopy(source, scratch));
    writeFileSync(join(source, "jobs.db-journal"), "");
    await assert.rejects(checkJobStoreCopy(source, join(dir, "unused")), /rollback journal/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("strip-config: the reconciliation configuration has no discovery or provisioning, and nothing else changes", () => {
  const config = { listen: { port: 4300 }, dataDir: "/var/lib/lorehub/data", discovery: { servers: {} }, provisioning: { servers: {} }, auth: { mode: "development" } };
  assert.deepEqual(stripConfig(JSON.stringify(config)), { listen: { port: 4300 }, dataDir: "/var/lib/lorehub/data", auth: { mode: "development" } });
  assert.throws(() => stripConfig("[]"), /not an object/);
  assert.throws(() => stripConfig("{"), /not JSON/);
});

test("summary: equal rows give equal summaries, whatever the file; one more row differs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-helper-summary-"));
  try {
    const source = join(dir, "data");
    mkdirSync(source);
    const { SqliteJobStore, backupJobStore } = await import("../../packages/jobs-sqlite/src/index.ts");
    const enqueue = (s: InstanceType<typeof SqliteJobStore>, i: number) => s.enqueue({ server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: String(i).padStart(64, "0"), baseline: "root", processorVersion: "1" });
    const store = new SqliteJobStore({ path: join(source, "jobs.db"), clock: { now: () => Date.UTC(2026, 0, 1) } });
    enqueue(store, 1); enqueue(store, 2);
    store.close();
    const backup = join(dir, "backup");
    mkdirSync(backup);
    backupJobStore(join(source, "jobs.db"), join(backup, "jobs.db"));
    const summary = async (from: string) => {
      const scratch = mkdtempSync(join(dir, "scratch-"));
      copyJobStore(from, scratch);
      return summarizeJobStore(join(scratch, "jobs.db"));
    };
    const a = await summary(source), b = await summary(backup);
    assert.deepEqual(a, b, "a VACUUM INTO copy holds the same rows");
    assert.ok(a.some(l => /^table jobs rows=2 sha256=[0-9a-f]{64}$/.test(l)), a.join("\n"));
    assert.ok(a.includes("jobs queued=2"));
    const again = new SqliteJobStore({ path: join(source, "jobs.db"), clock: { now: () => Date.UTC(2026, 0, 1) } });
    enqueue(again, 3);
    again.close();
    assert.notDeepEqual(await summary(source), b);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
