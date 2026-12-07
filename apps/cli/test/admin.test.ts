// lorehub-admin (stage 4a): every command goes through the API's admin listener with the admin
// token; it never opens the job store. Loopback http URLs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXIT, main, type Io } from "../src/lorehub-admin.ts";
import { REV, harness } from "../../api/test/processing/harness.ts";

function io(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const value: Io = { out: t => out.push(t), err: t => err.push(t), env, fetch: (...a) => fetch(...a) };
  return { io: value, out, err };
}

test("lorehub-admin: enqueue, job, jobs, status, runner add/list/revoke through the admin listener", async t => {
  const h = await harness(t);
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, json: r.out.length ? JSON.parse(r.out.join("\n")) : null, err: r.err.join("\n") };
  };
  const enqueued = await run("enqueue", "local", "game", REV);
  assert.equal(enqueued.code, EXIT.ok);
  assert.equal(enqueued.json.job.state, "queued");
  const id = enqueued.json.job.id as string;
  assert.equal((await run("job", id)).json.job.id, id);
  assert.equal((await run("jobs", "--state", "queued")).json.total, 1);
  assert.equal((await run("status")).json.jobs.queued, 1);
  const added = await run("runner", "add", "r1", "--servers", "local");
  assert.equal(added.code, EXIT.ok);
  assert.match(added.json.token, /^[0-9a-f]{64}$/);
  assert.match(added.err, /shown only once/);
  assert.equal((await run("runner", "list")).json.runners[0].name, "r1");
  assert.equal((await run("runner", "revoke", "r1")).code, EXIT.ok);
  assert.equal((await run("cancel", id)).json.state, "cancelled");
  assert.equal((await run("retry", id)).json.state, "queued");
  // A refusal: exit 1 with the API's answer printed.
  const refused = await run("replace", id);
  assert.deepEqual([refused.code, refused.json.code], [EXIT.refused, "job_active"]);
  const unknown = await run("enqueue", "nowhere", "game", REV);
  assert.deepEqual([unknown.code, unknown.json.code], [EXIT.refused, "unknown_server"]);
});

test("lorehub-admin: the URL and token file come from LOREHUB_CONFIG; non-loopback URLs, bad tokens and bad usage are refused", async t => {
  const h = await harness(t);
  const configPath = join(h.dir, "lorehub.config.json");
  writeFileSync(configPath, JSON.stringify({ dataDir: "data", servers: [], processing: { admin: { port: h.config.processing!.admin.port } } }));
  const viaConfig = io({ LOREHUB_CONFIG: configPath });
  assert.equal(await main(["status"], viaConfig.io), EXIT.ok, viaConfig.err.join("\n"));
  // An absolute dataDir, as in the operational layout (/etc/lorehub/… with /var/lib/lorehub/data).
  mkdirSync(join(h.dir, "etc"));
  const absolutePath = join(h.dir, "etc", "lorehub.config.json");
  writeFileSync(absolutePath, JSON.stringify({ dataDir: dirname(h.api.processing!.adminTokenPath), servers: [], processing: { admin: { port: h.config.processing!.admin.port } } }));
  const viaAbsolute = io({ LOREHUB_CONFIG: absolutePath });
  assert.equal(await main(["status"], viaAbsolute.io), EXIT.ok, viaAbsolute.err.join("\n"));

  for (const url of ["http://example.test:4302", "https://127.0.0.1:4302", "http://127.0.0.1:4302/admin", "http://192.0.2.1:4302"]) {
    const r = io();
    assert.equal(await main(["--url", url, "--token-file", h.api.processing!.adminTokenPath, "status"], r.io), EXIT.usage, url);
    assert.match(r.err.join("\n"), /loopback/);
  }
  const badToken = join(h.dir, "bad.token");
  writeFileSync(badToken, "nope");
  assert.equal(await main(["--url", h.api.adminUrl!, "--token-file", badToken, "status"], io().io), EXIT.usage);
  const wrong = join(h.dir, "wrong.token");
  writeFileSync(wrong, "a".repeat(64));
  assert.equal(await main(["--url", h.api.adminUrl!, "--token-file", wrong, "status"], io().io), EXIT.refused, "401 from the API");
  for (const argv of [[], ["frobnicate"], ["job"], ["job", "x"], ["status", "extra"], ["runner", "add", "r"], ["jobs", "--servers", "a"]]) {
    assert.equal(await main(["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath, ...argv], io().io), EXIT.usage, argv.join(" "));
  }
  const port = h.config.processing!.admin.port;
  await h.api.stop();
  assert.equal(await main(["--url", `http://127.0.0.1:${port}`, "--token-file", join(h.dataDir, "admin.token"), "status"], io().io), EXIT.unreachable);
});

test("lorehub-admin access: grant, list, revoke by id, community; a principal must be named", async t => {
  const h = await harness(t);
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, json: r.out.length ? JSON.parse(r.out.join("\n")) : null, err: r.err.join("\n") };
  };
  const who = ["--subject", "alice", "--issuer", "https://team.cloudflareaccess.com"];
  const granted = await run("access", "grant", "local", "game", ...who);
  assert.equal(granted.code, EXIT.ok, granted.err);
  const id = granted.json.granted.repositoryId as string;
  assert.deepEqual((await run("access", "list")).json.principals.map((p: any) => [p.subject, p.grants.map((g: any) => g.repositoryName)]), [["alice", ["game"]]]);
  assert.equal((await run("access", "revoke", "local", "--repository-id", id, ...who)).code, EXIT.ok);
  assert.equal((await run("access", "list")).json.principals[0].grants.length, 0);
  const community = await run("access", "community", "local", "game", "on");
  assert.deepEqual([community.code, community.json.changed, community.json.visibilityEnabled], [EXIT.ok, true, false]);
  // Usage: no principal; both a name and an id; an unknown repository is the API's refusal.
  assert.equal((await run("access", "grant", "local", "game")).code, EXIT.usage);
  assert.equal((await run("access", "revoke", "local", "game", "--repository-id", id, ...who)).code, EXIT.usage);
  const missing = await run("access", "grant", "local", "nope", ...who);
  assert.deepEqual([missing.code, missing.json.code], [EXIT.refused, "repository_not_found"]);
  const nobody = await run("access", "grant", "local", "game", "--email", "nobody@example.com");
  assert.deepEqual([nobody.code, nobody.json.code], [EXIT.refused, "principal_not_found"]);
});
