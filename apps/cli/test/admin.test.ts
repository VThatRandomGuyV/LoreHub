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

test("lorehub-admin enqueue-revisions (G1 backfill): bounded batches, reruns skip existing jobs, bad files refused", async t => {
  const h = await harness(t);
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, json: r.out.length ? JSON.parse(r.out.join("\n")) : null, err: r.err.join("\n") };
  };
  const file = join(h.dir, "revisions.txt");
  writeFileSync(file, ["a", "b", "c"].map(c => c.repeat(64)).join("\r\n") + "\r\n\r\n");
  const first = await run("enqueue-revisions", "local", "game", "--file", file, "--limit", "2");
  assert.equal(first.code, EXIT.ok);
  assert.deepEqual(first.json, { listed: 3, created: 2, existing: 0, notRequested: 1 });
  assert.match(first.err, /run the same command again/);
  const second = await run("enqueue-revisions", "local", "game", "--file", file, "--limit", "2");
  assert.deepEqual(second.json, { listed: 3, created: 1, existing: 2, notRequested: 0 });
  assert.equal(second.err, "");
  assert.equal((await run("jobs")).json.total, 3, "no duplicate jobs");
  const refused = await run("enqueue-revisions", "nowhere", "game", "--file", file);
  assert.equal(refused.code, EXIT.refused);
  assert.equal(refused.json.refusedAt, "a".repeat(64));
  assert.equal(refused.json.answer.code, "unknown_server");
  writeFileSync(file, `${"a".repeat(64)}\nnot-a-revision\n`);
  assert.equal((await run("enqueue-revisions", "local", "game", "--file", file)).code, EXIT.usage);
  assert.equal((await run("enqueue-revisions", "local", "game", "--file", file.replace(".txt", ".none"))).code, EXIT.usage);
  assert.equal((await run("enqueue-revisions", "local", "game")).code, EXIT.usage);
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

test("lorehub-admin access (S1): --role owner, a grant without a role keeps the owner, the last owner is protected, transfer, orphan, unassigned", async t => {
  const h = await harness(t);
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, json: r.out.length ? JSON.parse(r.out.join("\n")) : null, err: r.err.join("\n") };
  };
  const issuer = ["--issuer", "https://team.cloudflareaccess.com"];
  const alice = ["--subject", "alice", ...issuer], bob = ["--subject", "bob", ...issuer];
  const owner = await run("access", "grant", "local", "game", ...alice, "--role", "owner");
  assert.deepEqual([owner.code, owner.json.role], [EXIT.ok, "owner"], owner.err);
  const id = owner.json.granted.repositoryId as string;
  assert.deepEqual((await run("access", "unassigned", "local")).json.repositories.map((r: any) => r.repositoryId).includes(id), false);
  assert.equal((await run("access", "grant", "local", "game", ...alice)).json.role, "owner", "the existing command never lowers an owner");
  assert.equal((await run("access", "grant", "local", "game", ...bob)).json.role, "read");

  for (const args of [["demote", "local", "game", ...alice], ["revoke", "local", "game", ...alice]]) {
    const r = await run("access", ...args);
    assert.deepEqual([r.code, r.json.code], [EXIT.refused, "last_owner"], args[0]);
  }
  const transferred = await run("access", "transfer", "local", "game", "--to-subject", "bob", "--from-subject", "alice", "--keep-read", ...issuer);
  assert.deepEqual([transferred.code, transferred.json.changed], [EXIT.ok, true], transferred.err);
  const roles = async () => (await run("access", "list")).json.principals.map((p: any) => [p.subject, p.grants.map((g: any) => g.role)]);
  assert.deepEqual(await roles(), [["alice", ["read"]], ["bob", ["owner"]]]);

  const orphaned = await run("access", "revoke", "local", "--repository-id", id, ...bob, "--orphan");
  assert.deepEqual([orphaned.code, orphaned.json.orphaned], [EXIT.ok, true], orphaned.err);
  const unassigned = (await run("access", "unassigned", "local")).json.repositories.find((r: any) => r.repositoryId === id);
  assert.deepEqual(unassigned.grants.map((g: any) => [g.subject, g.role]), [["alice", "read"]], "unassigned, with its remaining grants");

  // Usage: transfer needs a target; --keep-read needs --from; --role is read or owner; switches only where they apply.
  assert.equal((await run("access", "transfer", "local", "game", "--from-subject", "alice")).code, EXIT.usage);
  assert.equal((await run("access", "transfer", "local", "game", "--to-subject", "bob", "--keep-read")).code, EXIT.usage);
  assert.equal((await run("access", "grant", "local", "game", ...alice, "--role", "admin")).code, EXIT.usage);
  assert.equal((await run("access", "grant", "local", "game", ...alice, "--orphan")).code, EXIT.usage);
});

test("lorehub-admin (S2): creators allow/list/deny, provisioning list/retry/abandon, stale", async t => {
  const h = await harness(t);
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, json: r.out.length ? JSON.parse(r.out.join("\n")) : null, err: r.err.join("\n") };
  };
  const alice = ["--subject", "alice", "--issuer", "https://team.cloudflareaccess.com"];
  const allowed = await run("access", "creators", "allow", "local", ...alice);
  assert.deepEqual([allowed.code, allowed.json.created, allowed.json.provisioningEnabled], [EXIT.ok, true, false], allowed.err);
  assert.deepEqual((await run("access", "creators", "list", "local")).json.creators.map((c: any) => [c.subject, c.serverId]), [["alice", "local"]]);

  // An intent admitted earlier (as if provisioning had been enabled): listed, not retried on a disabled server, abandoned.
  const key = allowed.json.creator.serverKey as string;
  const intent = h.api.processing!.jobs.reserveProvisioning({
    principal: { issuer: "https://team.cloudflareaccess.com", subject: "alice" }, server: key, name: "new-game", description: "",
    limits: { ownedPerPrincipal: 10, pendingPerPrincipal: 2, admissionsPerHour: 10, perServer: 200, pendingPerServer: 20 },
  });
  assert.deepEqual((await run("provisioning", "list", "--state", "pending")).json.intents.map((i: any) => [i.id, i.name, i.serverEnabled]), [[intent.repositoryId, "new-game", false]]);
  const retried = await run("provisioning", "retry", intent.repositoryId);
  assert.deepEqual([retried.code, retried.json.code], [EXIT.refused, "provisioning_disabled"]);
  const abandoned = await run("provisioning", "abandon", intent.repositoryId);
  assert.deepEqual([abandoned.code, abandoned.json.intent.state], [EXIT.ok, "abandoned"], abandoned.err);

  const denied = await run("access", "creators", "deny", "local", ...alice);
  assert.deepEqual([denied.code, denied.json.pendingIntents], [EXIT.ok, []]);
  assert.equal((await run("access", "creators", "deny", "local", ...alice)).json.code, "creator_not_found");

  // A grant of a repository the server still lists is not stale.
  await run("access", "grant", "local", "game", ...alice);
  assert.deepEqual((await run("access", "stale", "local")).json.grants, []);

  // Usage: a principal is needed; an intent id is 32 hex.
  assert.equal((await run("access", "creators", "allow", "local")).code, EXIT.usage);
  assert.equal((await run("provisioning", "retry", "42")).code, EXIT.usage);
});

test("lorehub-admin build: opting a repository in, a build and its log, a builder's token, and bad usage", async t => {
  const h = await harness(t, { builds: {} });
  const flags = ["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath];
  const run = async (...args: string[]) => {
    const r = io();
    const code = await main([...flags, ...args], r.io);
    return { code, out: r.out.join("\n"), json: () => JSON.parse(r.out.join("\n")), err: r.err.join("\n") };
  };
  const configure = ["build", "configure", "local", "game", "--engine", "godot", "--engine-version", "4.8"];
  const { configuration } = (await run(...configure, "--name", "steam", "--platform", "linux-x86_64", "--project-dir", "client", "--preset", "Steam Deck", "--timeout-minutes", "30")).json();
  assert.deepEqual([configuration.name, configuration.branch, configuration.timeoutMs, configuration.recipe], [
    "steam", "main", 1_800_000, { engine: "godot", engineVersion: "4.8", projectDir: "client", platform: "linux-x86_64", options: { preset: "Steam Deck" } },
  ]);
  const unity = ["build", "configure", "local", "game", "--engine", "unity", "--engine-version", "6000.3.19f1", "--name", "unity"], profile = "Assets/Settings/Build Profiles/Windows.asset";
  const web = await run(...unity, "--platform", "web"), outside = await run(...unity, "--profile", "../Windows.asset");
  assert.deepEqual([web, outside].map(r => [r.code, r.json().code]), [[EXIT.refused, "bad_request"], [EXIT.refused, "bad_request"]], "before any build");
  const accepted = await run(...unity, "--profile", profile);
  assert.deepEqual([accepted.code, accepted.json().configuration.recipe.options], [EXIT.ok, { profile }]);
  assert.match(accepted.err, /Unity builds are experimental\. Only a builder in development mode runs them/);
  assert.equal((await run("build", "remove", accepted.json().configuration.id)).code, EXIT.ok);
  assert.equal((await run("build", "configurations")).json().configurations.length, 1);

  const { build } = (await run("build", "run", configuration.id)).json();
  assert.deepEqual([build.id, build.revision, build.state], ["1", REV, "queued"]);
  assert.equal((await run("build", "run", configuration.id, "--revision", "c".repeat(64))).json().build.id, "2");
  assert.deepEqual((await run("build", "list", "--state", "queued", "--limit", "1")).json().builds.map((b: { id: string }) => b.id), ["2"]);
  assert.equal((await run("build", "list", "--configuration", "99")).json().builds.length, 0);
  const early = await run("build", "log", "1");
  assert.deepEqual([early.code, early.json().code], [EXIT.refused, "log_not_found"], "it has not started");
  assert.equal((await run("build", "cancel", "1")).json().build.state, "cancelled");
  assert.equal((await run("build", "retry", "1")).json().build.retryOf, "1");
  assert.equal((await run("build", "show", "2")).json().packagePath, null);
  assert.equal(configuration.automatic, false);
  const on = (await run("build", "automatic", configuration.id, "on")).json().configuration;
  assert.deepEqual([on.automatic, on.head.revision, on.head.buildId], [true, REV, "3"], "the build that waits for this revision already");
  h.lore.down = true;
  await h.api.buildDiscovery!.check();
  assert.match((await run("status")).err, /Automatic builds could not check game\/main for build configuration 1 \(lore_unavailable\)/);
  h.lore.down = false;
  assert.equal((await run("build", "automatic", configuration.id, "off")).json().configuration.automatic, false);
  assert.equal((await run("build", "remove", configuration.id)).code, EXIT.ok);
  assert.deepEqual((await run("build", "list", "--state", "queued")).json().builds, [], "removing the opt-in cancels what waits");

  const allow = ["build", "allow", "local", "game"];
  const allowed = (await run(...allow, "--platforms", "web,linux-x86_64", "--timeout-minutes", "30", "--automatic")).json().permission;
  assert.deepEqual([allowed.server, allowed.repositoryName, allowed.branch, allowed.platforms, allowed.timeoutMs, allowed.automatic], ["local", "game", "main", ["linux-x86_64", "web"], 1_800_000, true]);
  await run(...configure, "--name", "steam", "--platform", "linux-x86_64", "--timeout-minutes", "30");
  await run(...configure, "--name", "other", "--platform", "web");
  const listed = (await run("build", "configurations")).json();
  assert.deepEqual([listed.configurations.map((c: { name: string; ownersCanChange: boolean }) => [c.name, c.ownersCanChange]), listed.permissions], [[["other", false], ["steam", true]], [allowed]]);
  const again = (await run(...allow)).json();
  assert.deepEqual([again.permission.platforms.length, again.permission.automatic, again.configurations.map((c: { ownersCanChange: boolean }) => c.ownersCanChange)], [3, false, [true, false]], "it replaces the first one");
  h.lore.down = true;
  const ended = (await run("build", "disallow", "local", again.permission.repositoryId)).json();
  assert.deepEqual([ended.removed.repositoryName, ended.configurations.length], ["game", 2], "without asking Lore; what is set up stays");
  h.lore.down = false;
  assert.deepEqual([(await run("build", "disallow", "local", "game")).json().code, (await run(...allow, "--platforms", "amiga")).code], ["permission_not_found", EXIT.refused]);
  for (const args of [["build", "allow", "local"], [...allow, "--engine", "godot"], ["build", "disallow", "local", "game", "--automatic"]]) assert.equal((await run(...args)).code, EXIT.usage, args.join(" "));

  const builder = await run("runner", "add", "builder", "--servers", "local", "--kind", "builds");
  assert.deepEqual([builder.json().runner.kind, /shown only once/.test(builder.err)], ["builds", true]);
  for (const args of [configure.slice(0, 6), [...configure, "--command", "make"], ["build", "run", "main"], ["build", "show"], ["build", "deploy", "1"], ["build", "automatic", "1"], ["build", "automatic", "1", "yes"], [...configure, "--timeout-minutes", "soon"]]) assert.equal((await run(...args)).code, EXIT.usage, args.join(" "));
});
