// Stage 4b units: the work root (exclusive lock, owner records, each leftover row of section 8.3),
// the runner's configuration, its token file (A36.2), the supervised handshake, the claim parser,
// and that the runner parent never loads the Lore SDK (section 11).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkApiUrl, parseRunnerConfig, RunnerConfigError } from "../src/config.ts";
import { readHandshake, readTokenFile, TokenError } from "../src/main.ts";
import { parseClaim } from "../src/runner.ts";
import { LOCK_FILE, WorkRoot, WorkRootRefusedError, isPid, parseOwnerRecord, processLiveness, type ProcessEnvironment } from "../src/work-root.ts";
import { POSIX, fakeClaim, tempDir } from "./helpers.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

const G1 = "1".repeat(32), G2 = "2".repeat(32), G3 = "3".repeat(32), G4 = "4".repeat(32), G5 = "5".repeat(32), G6 = "6".repeat(32);

function env(alive: number[] = [], host = "this-host", unknown: number[] = []): ProcessEnvironment {
  return { pid: 4242, hostname: host, liveness: pid => (alive.includes(pid) ? "alive" : unknown.includes(pid) ? "unknown" : "gone") };
}
const owner = (workerPid: number | null, hostname = "this-host") => JSON.stringify({ runnerPid: 1, hostname, startedAt: "2026-12-06T00:00:00Z", workerPid, jobId: "1" });

describe("work root", () => {
  test("one runner per work root; never taken over; a graceful release lets the next one in", async t => {
    const root = join(tempDir(t), "work");
    const first = await WorkRoot.open(root, env());
    await assert.rejects(WorkRoot.open(root, env([4242])), (e: Error) => e instanceof WorkRootRefusedError && /in use by process 4242/.test(e.message) && /Stop that runner first/.test(e.message));
    first.release();
    const second = await WorkRoot.open(root, env());
    second.release();
    assert.equal(existsSync(join(root, LOCK_FILE)), false);
  });

  test("a lock left by a dead runner is not taken over; the message says it seems gone", async t => {
    const root = join(tempDir(t), "work");
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(join(root, LOCK_FILE), JSON.stringify({ pid: 999999, hostname: "this-host", startedAt: "x", token: "t" }));
    await assert.rejects(WorkRoot.open(root, env()), /no longer seems to run on this host/);
    writeFileSync(join(root, LOCK_FILE), "{");
    await assert.rejects(WorkRoot.open(root, env()), /lock file is unreadable/);
  });

  test("leftovers at start: removed when the worker is gone, kept (fail closed) otherwise", async t => {
    const root = join(tempDir(t), "work");
    mkdirSync(root, { mode: 0o700 });
    const leftover = (g: string, dir: boolean, record: string | null) => {
      if (dir) {
        mkdirSync(join(root, g));
        writeFileSync(join(root, g, "report.json"), "{}");
      }
      if (record !== null) writeFileSync(join(root, `${g}.owner.json`), record);
    };
    leftover(G1, true, owner(101));          // worker gone → removed
    leftover(G2, true, owner(202));          // worker alive → kept
    leftover(G3, true, owner(null));         // pid never recorded → kept
    leftover(G4, true, null);                // no owner record → kept
    leftover(G5, true, owner(303, "other")); // another host → kept
    leftover(G6, false, owner(null));        // record without a directory → record removed
    writeFileSync(join(root, "notes.txt"), "not ours");
    const work = await WorkRoot.open(root, env([202]));
    t.after(() => work.release());
    assert.deepEqual(work.removed, [join(root, G1)]);
    assert.deepEqual(work.kept.map(k => k.generation), [G2, G3, G4, G5]);
    assert.match(work.kept[0]!.reason, /pid 202\) still runs/);
    assert.match(work.kept[1]!.reason, /pid was not recorded/);
    assert.match(work.kept[2]!.reason, /no owner record/);
    assert.match(work.kept[3]!.reason, /another host/);
    assert.deepEqual(work.unknown, ["notes.txt"]);
    assert.deepEqual(readdirSync(root).sort(), [G2, `${G2}.owner.json`, G3, `${G3}.owner.json`, G4, G5, `${G5}.owner.json`, LOCK_FILE, "notes.txt"].sort());
  });

  test("F062: an owner record that is not complete and valid, or a liveness that can't be checked, keeps its directory; a valid record of a gone worker is removed", async t => {
    const root = join(tempDir(t), "work");
    mkdirSync(root, { mode: 0o700 });
    const valid = { runnerPid: 1, hostname: "this-host", startedAt: "2026-12-06T00:00:00Z", workerPid: 101, jobId: "1" };
    const cases: Array<[string, string]> = [
      ["null", "not a JSON object"],
      ["[]", "not a JSON object"],
      ['"x"', "not a JSON object"],
      ["{}", "fields are not those"],
      [JSON.stringify({ ...valid, extra: 1 }), "fields are not those"],
      [JSON.stringify({ ...valid, workerPid: "101" }), "workerPid is neither null nor a positive integer"],
      [JSON.stringify({ ...valid, workerPid: { pid: 101 } }), "workerPid is neither"],
      [JSON.stringify({ ...valid, workerPid: -101 }), "workerPid is neither"],
      [JSON.stringify({ ...valid, workerPid: 0 }), "workerPid is neither"],
      [JSON.stringify({ ...valid, workerPid: 1.5 }), "workerPid is neither"],
      [JSON.stringify({ ...valid, workerPid: 2 ** 53 }), "workerPid is neither"],
      [JSON.stringify({ ...valid, runnerPid: "1" }), "runnerPid is not"],
      [JSON.stringify({ ...valid, hostname: 7 }), "hostname is not"],
      [JSON.stringify({ ...valid, startedAt: "soon" }), "startedAt is not"],
      [JSON.stringify({ ...valid, jobId: 1 }), "jobId is not"],
      ["{", "unreadable or not JSON"],
    ];
    const generation = (i: number) => (i + 16).toString(16).padStart(32, "a");
    cases.forEach(([record], i) => {
      mkdirSync(join(root, generation(i)));
      writeFileSync(join(root, `${generation(i)}.owner.json`), record);
    });
    // Valid records: the worker gone (removed, with or without its directory), alive without its
    // directory, and one whose liveness can't be checked (kept).
    const G_GONE = "b".repeat(32), G_GONE_NODIR = "c".repeat(32), G_ALIVE_NODIR = "d".repeat(32), G_UNKNOWN = "e".repeat(32), G_FILE = "f".repeat(32), G_RECORD_DIR = "9".repeat(32);
    mkdirSync(join(root, G_GONE));
    writeFileSync(join(root, `${G_GONE}.owner.json`), JSON.stringify(valid));
    writeFileSync(join(root, `${G_GONE_NODIR}.owner.json`), JSON.stringify({ ...valid, workerPid: 102 }));
    writeFileSync(join(root, `${G_ALIVE_NODIR}.owner.json`), JSON.stringify({ ...valid, workerPid: 202 }));
    mkdirSync(join(root, G_UNKNOWN));
    writeFileSync(join(root, `${G_UNKNOWN}.owner.json`), JSON.stringify({ ...valid, workerPid: 303 }));
    writeFileSync(join(root, G_FILE), "a file where a work directory belongs");
    writeFileSync(join(root, `${G_FILE}.owner.json`), JSON.stringify(valid));
    mkdirSync(join(root, G_RECORD_DIR));
    mkdirSync(join(root, `${G_RECORD_DIR}.owner.json`));

    const work = await WorkRoot.open(root, env([202], "this-host", [303]));
    t.after(() => work.release());
    const reasons = new Map(work.kept.map(k => [k.generation, k.reason]));
    cases.forEach(([record, why], i) => {
      assert.ok(reasons.get(generation(i))?.includes(why), `${record}: kept because ${why}; got ${reasons.get(generation(i))}`);
      assert.ok(existsSync(join(root, generation(i))), `${record}: the directory is kept`);
    });
    assert.match(reasons.get(G_ALIVE_NODIR)!, /pid 202\) still runs \(its directory is gone\)/);
    assert.match(reasons.get(G_UNKNOWN)!, /could not be checked/);
    assert.match(reasons.get(G_FILE)!, /is not a directory/);
    assert.match(reasons.get(G_RECORD_DIR)!, /not a regular file/);
    assert.deepEqual(work.removed, [join(root, G_GONE)]);
    assert.equal(existsSync(join(root, `${G_GONE}.owner.json`)), false);
    assert.equal(existsSync(join(root, `${G_GONE_NODIR}.owner.json`)), false);
    assert.ok(existsSync(join(root, `${G_ALIVE_NODIR}.owner.json`)) && existsSync(join(root, G_UNKNOWN)) && existsSync(join(root, G_FILE)));
    assert.equal(work.kept.length, cases.length + 4);
  });

  test("F062: liveness is gone only on ESRCH; EPERM is alive; a value that is not a pid is unknown", () => {
    assert.equal(processLiveness(process.pid), "alive");
    for (const pid of [0, -1, 1.5, Number.NaN, 2 ** 53]) assert.equal(processLiveness(pid), "unknown", String(pid));
    const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
    assert.equal(processLiveness(exited), "gone");
    if (POSIX && typeof process.getuid === "function" && process.getuid() !== 0) assert.equal(processLiveness(1), "alive", "EPERM (pid 1 belongs to root) counts as alive");
    assert.equal(isPid(12), true);
    assert.equal(parseOwnerRecord(null), "it is not a JSON object");
  });

  test("prepare writes the owner record before the directory; recordWorker replaces it whole; remove takes both", async t => {
    const root = join(tempDir(t), "work");
    const work = await WorkRoot.open(root, env());
    t.after(() => work.release());
    const w = work.prepare(G1, "12");
    assert.deepEqual(readdirSync(w.dir), [], "the worker gets an empty directory");
    assert.equal(JSON.parse(readFileSync(w.ownerPath, "utf8")).workerPid, null);
    work.recordWorker(w, 777);
    assert.deepEqual([JSON.parse(readFileSync(w.ownerPath, "utf8")).workerPid, JSON.parse(readFileSync(w.ownerPath, "utf8")).jobId], [777, "12"]);
    assert.throws(() => work.prepare(G1, "12"), /EEXIST/, "never two attempts in one directory");
    assert.deepEqual(await work.remove(w), { ok: true });
    assert.deepEqual(readdirSync(root), [LOCK_FILE]);
  });

  test("POSIX: a work root others can write to, or another user's, is refused", { skip: !POSIX }, async t => {
    const root = join(tempDir(t), "work");
    mkdirSync(root, { mode: 0o700 });
    chmodSync(root, 0o777);
    await assert.rejects(WorkRoot.open(root, env()), /other users can write/);
  });
});

describe("runner configuration", () => {
  const base = { api: "http://127.0.0.1:4301", tokenFile: "t", workRoot: "w", servers: [{ url: "lore://127.0.0.1:41337" }] };
  test("standalone: api and tokenFile required; paths relative to the file; server keys computed", () => {
    const c = parseRunnerConfig(base, "/cfg", false);
    assert.equal(c.api, "http://127.0.0.1:4301");
    assert.match(c.servers[0]!.key, /^[0-9a-f]{16}$/);
    assert.equal(c.limits.maxHandledFiles, 500);
    assert.throws(() => parseRunnerConfig({ ...base, api: undefined }, "/cfg", false), RunnerConfigError);
    assert.throws(() => parseRunnerConfig({ ...base, tokenFile: undefined }, "/cfg", false), RunnerConfigError);
  });
  test("supervised: api and tokenFile are refused (the API gives both)", () => {
    assert.throws(() => parseRunnerConfig(base, "/cfg", true), /supervised runner gets the API's address and its token from the API/);
    const { api: _a, tokenFile: _t, ...rest } = base;
    assert.equal(parseRunnerConfig(rest, "/cfg", true).api, null);
  });
  test("the API's address: http on loopback only, host and port only (TLS is stage 6)", () => {
    for (const ok of ["http://127.0.0.1:4301", "http://localhost:1", "http://[::1]:4301/"]) assert.doesNotThrow(() => checkApiUrl(ok), ok);
    for (const bad of ["https://127.0.0.1:4301", "http://10.0.0.5:4301", "http://127.0.0.1", "http://u:p@127.0.0.1:1", "http://127.0.0.1:1/x", "http://127.0.0.1:1/?a", 7]) {
      assert.throws(() => checkApiUrl(bad), RunnerConfigError, String(bad));
    }
  });
  test("unknown settings, repeated servers and out-of-range limits are refused", () => {
    assert.throws(() => parseRunnerConfig({ ...base, extra: 1 }, "/cfg", false), /unknown setting extra/);
    assert.throws(() => parseRunnerConfig({ ...base, servers: [{ url: "lore://a:1" }, { url: "lore://a:1/" }] }, "/cfg", false), /repeats/);
    assert.throws(() => parseRunnerConfig({ ...base, servers: [] }, "/cfg", false), /servers/);
    assert.throws(() => parseRunnerConfig({ ...base, limits: { heapMiB: 1 } }, "/cfg", false), /heapMiB/);
  });
  test("operational readiness: the PD-10 download budget defaults to 2 GiB; a Lore token file only with loopback servers", () => {
    assert.equal(parseRunnerConfig(base, "/cfg", false).limits.maxDownloadBytes, 2 * 1024 ** 3);
    assert.equal(parseRunnerConfig({ ...base, limits: { maxDownloadMiB: 100 } }, "/cfg", false).limits.maxDownloadBytes, 100 * 1024 ** 2);
    assert.throws(() => parseRunnerConfig({ ...base, limits: { maxDownloadMiB: 0 } }, "/cfg", false), /maxDownloadMiB/);
    assert.equal(parseRunnerConfig(base, "/cfg", false).loreAccessTokenFile, null);
    assert.equal(parseRunnerConfig({ ...base, loreAccessTokenFile: "lore.token" }, "/cfg", false).loreAccessTokenFile, resolve("/cfg", "lore.token"));
    assert.throws(() => parseRunnerConfig({ ...base, loreAccessTokenFile: "lore.token", servers: [{ url: "lore://192.0.2.10:41337" }] }, "/cfg", false), /loopback/);
    assert.doesNotThrow(() => parseRunnerConfig({ ...base, loreAccessTokenFile: "lore.token", servers: [{ url: "lores://192.0.2.10:41337" }] }, "/cfg", false));
  });
});

describe("the runner token (A36.2): a file or the supervising API's stdin, never argv or the environment", () => {
  const TOKEN = "a".repeat(64);
  test("token file: read and trimmed; a link, junk or a big file is refused", t => {
    const dir = tempDir(t);
    const path = join(dir, "runner.token");
    writeFileSync(path, `${TOKEN}\n`, { mode: 0o600 });
    if (POSIX) chmodSync(path, 0o600);
    assert.equal(readTokenFile(path), TOKEN);
    writeFileSync(join(dir, "junk"), "not a token", { mode: 0o600 });
    if (POSIX) chmodSync(join(dir, "junk"), 0o600);
    assert.throws(() => readTokenFile(join(dir, "junk")), TokenError);
    assert.throws(() => readTokenFile(join(dir, "missing")), /cannot read/);
  });
  test("POSIX: a token file readable by group or other is refused", { skip: !POSIX }, t => {
    const path = join(tempDir(t), "runner.token");
    writeFileSync(path, TOKEN);
    chmodSync(path, 0o640);
    assert.throws(() => readTokenFile(path), /readable by other users/);
  });
  test("handshake: one JSON line, then the end of stdin stops the runner", async () => {
    const input = new PassThrough();
    let ended = false;
    const got = readHandshake(input, () => { ended = true; });
    input.write(`${JSON.stringify({ api: "http://127.0.0.1:4301", token: TOKEN })}\n`);
    assert.deepEqual(await got, { api: "http://127.0.0.1:4301", token: TOKEN, forbidden: [] });
    assert.equal(ended, false);
    input.end();
    await new Promise(r => setImmediate(r));
    assert.equal(ended, true);
  });
  test("handshake: the supervising API's forbidden strings are passed on", async () => {
    const input = new PassThrough();
    const got = readHandshake(input, () => {});
    const forbidden = ["/srv/lorehub/data", "lore://127.0.0.1:41337"];
    input.write(`${JSON.stringify({ api: "http://127.0.0.1:4301", token: TOKEN, forbidden })}\n`);
    assert.deepEqual(await got, { api: "http://127.0.0.1:4301", token: TOKEN, forbidden });
    input.end();
  });
  test("handshake: a malformed line, a non-loopback API or a malformed forbidden list is refused", async () => {
    for (const line of [
      "{", JSON.stringify({ api: "http://127.0.0.1:1", token: "short" }), JSON.stringify({ api: "http://10.1.1.1:1", token: TOKEN }),
      JSON.stringify({ api: "http://127.0.0.1:1", token: TOKEN, forbidden: "not a list" }), JSON.stringify({ api: "http://127.0.0.1:1", token: TOKEN, forbidden: [1] }),
      JSON.stringify({ api: "http://127.0.0.1:1", token: TOKEN, forbidden: [""] }),
    ]) {
      const input = new PassThrough();
      const got = readHandshake(input, () => {});
      input.write(`${line}\n`);
      await assert.rejects(got);
    }
  });
});

test("the claim parser: a valid claim; malformed or foreign fields are never acted on", () => {
  const key = "0123456789abcdef";
  const ok = parseClaim(fakeClaim(key));
  assert.equal(ok?.jobId, "7");
  assert.equal(ok?.repositoryName, "game");
  for (const bad of [
    fakeClaim(key, { leaseToken: "short" }), fakeClaim(key, { generation: "G" }), { job: null },
    fakeClaim(key, { job: { ...(fakeClaim(key) as { job: object }).job, repositoryName: "a/b" } }),
    fakeClaim(key, { job: { ...(fakeClaim(key) as { job: object }).job, key: { server: key, repositoryId: "x", revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION } } }),
    fakeClaim(key, { job: { ...(fakeClaim(key) as { job: object }).job, key: { server: key, repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" } } }),
  ]) assert.equal(parseClaim(bad), null, JSON.stringify(bad));
});

test("the runner parent never loads the Lore SDK (section 11)", t => {
  const log = join(tempDir(t), "modules.log");
  writeFileSync(log, "");
  const hook = new URL("../../api/test/fixtures/module-log.mjs", import.meta.url).href;
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", hook, "-e", `await import(${JSON.stringify(pathToFileURL(main).href)}); await import("@lorehub/cli/report/produce");`], {
    env: { ...process.env, MODULE_LOG: log }, cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const loaded = readFileSync(log, "utf8").split("\n").filter(Boolean);
  assert.ok(loaded.some(u => u.includes("/runner/src/runner.ts")), "the runner's modules were loaded");
  assert.ok(loaded.some(u => u.includes("/report/produce.ts")));
  assert.deepEqual(loaded.filter(u => u.includes("@lore-vcs") || u.includes("lore-client/src/sdk") || u.includes("lore-client/src/index")), []);
});
