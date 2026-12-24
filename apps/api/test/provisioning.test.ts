// Self-service S2 (docs/repository-provisioning.md; design sections 4.2–4.6, 7): repository
// creation through LoreHub, with a real job store, synthetic Access tokens and a fake Lore whose
// create calls the test settles by hand. No Lore server: the live check is on a disposable one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InjectOptions } from "fastify";
import { FakeClock } from "@lorehub/jobs";
import { DEFAULT_PROVISIONING_LIMITS, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { BrowseError, serverKey, type CreateCall, type CreateOutcome, type RepositorySpec } from "@lorehub/lore-client";
import { Access } from "../src/access.ts";
import { checkCredentialSeparation, Provisioner, type ProvisioningLore, type ProvisioningTiming } from "../src/provisioning.ts";
import { startApi } from "../src/main.ts";
import { makeConfig } from "./processing/harness.ts";
import { buildServer, type RepositoryBrowser } from "../src/server.ts";
import { AUDIENCE, TEAM_DOMAIN, testIssuer } from "./access-fixtures.ts";
import { ID, PORT, SERVERS, setup } from "./report-fixtures.ts";

const SERVER = serverKey(SERVERS[0]!.url);
const ORIGIN = "https://lorehub.example.com";
const ALICE = { issuer: TEAM_DOMAIN, subject: "alice" };
const BOB = { issuer: TEAM_DOMAIN, subject: "bob" };

/** A deferred create call: the test decides when (and whether) Lore creates the repository and how the call ends. */
interface PendingCreate { spec: RepositorySpec; succeed(): void; fail(e?: unknown): void; timeOut(): void; settleLate(createIt: boolean): void }

/**
 * A fake Lore: repositories by name, a listing (`listFails` makes the next listings fail), and
 * create calls held until the test settles them. `autoCreate` settles each call at once.
 */
function fakeLore() {
  const repos = new Map<string, string>([["game", ID]]); // name -> id
  const state = { creates: [] as PendingCreate[], lists: 0, listFails: 0, autoCreate: null as null | ((spec: RepositorySpec) => CreateOutcome | "unknown") };
  const lore: ProvisioningLore = {
    list: async () => {
      state.lists++;
      if (state.listFails > 0) { state.listFails--; throw new BrowseError("lore_unavailable", "could not connect"); }
      return [...repos].map(([name, id]) => ({ id, name }));
    },
    create: (_server, spec): CreateCall => {
      let resolveOutcome!: (o: CreateOutcome) => void, rejectOutcome!: (e: unknown) => void, settle!: () => void;
      const outcome = new Promise<CreateOutcome>((res, rej) => { resolveOutcome = res; rejectOutcome = rej; });
      outcome.catch(() => {});
      const settled = new Promise<void>(res => { settle = res; });
      const make = () => { if (!repos.has(spec.name)) repos.set(spec.name, spec.id); };
      const call: PendingCreate = {
        spec,
        succeed: () => { make(); resolveOutcome({ kind: "created", id: spec.id, name: spec.name }); settle(); },
        fail: (e = new BrowseError("lore_error", "Lore repository create failed (code -1)")) => { rejectOutcome(e); settle(); },
        timeOut: () => rejectOutcome(new BrowseError("timeout", "repository create timed out")), // the native call goes on
        settleLate: createIt => { if (createIt) make(); settle(); },
      };
      state.creates.push(call);
      const auto = state.autoCreate?.(spec);
      if (auto === "unknown") call.fail();
      else if (auto?.kind === "created") call.succeed();
      else if (auto) { resolveOutcome(auto); settle(); }
      return { outcome, settled };
    },
  };
  const browser: RepositoryBrowser = {
    stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
    repositories: async server => [...repos].map(([name, id]) => ({ server, name, id })),
    repository: async (server, name, guard) => { const id = repos.get(name)!; guard?.(id); return { server, name, id, description: "", defaultBranch: "main", createdAt: null }; },
    branches: async () => { throw new Error("unused"); },
    resolveBranch: async () => { throw new Error("unused"); },
    history: async () => { throw new Error("unused"); },
    merges: async () => { throw new Error("unused"); },
    resolveRevision: async () => { throw new Error("unused"); },
    fileHistory: async () => { throw new Error("unused"); },
    download: async () => { throw new Error("unused"); },
    revision: async () => { throw new Error("unused"); },
    tree: async () => { throw new Error("unused"); },
    blob: async () => { throw new Error("unused"); },
  };
  return { lore, browser, repos, state };
}

const until = async (what: string, check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(check(), what);
};

async function world(t: { after(fn: () => unknown): void }, options: { enabled?: boolean; timing?: Partial<ProvisioningTiming> } = {}) {
  const issuer = await testIssuer();
  const fake = fakeLore();
  const holder: { store?: SqliteJobStore } = {};
  const enabled = new Set(options.enabled === false ? [] : ["local"]);
  const access = new Access({ mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: ORIGIN }, {
    serverKeys: new Map([["local", SERVER]]), store: () => holder.store!, keys: issuer.keys, provisioning: enabled,
  });
  const clock = new FakeClock(Date.now());
  const logs: string[] = [];
  const provisioner = new Provisioner({
    store: () => holder.store!, lore: fake.lore, serverKeys: new Map([["local", SERVER]]), enabled, limits: DEFAULT_PROVISIONING_LIMITS,
    log: (level, fields, message) => { logs.push(`${level} ${message} ${JSON.stringify(fields)}`); }, now: () => clock.now(),
    timing: { waitMs: 50, ...options.timing },
  });
  const h = setup(t, { browser: fake.browser, access, processingStatus: () => null });
  // The fixture's server has no provisioner: build one with it, using the fixture's directory.
  const app = buildServer({ access, browser: fake.browser, servers: SERVERS, port: PORT, provisioner });
  h.defer(() => app.close());
  const store = new SqliteJobStore({ path: join(h.dir, "jobs.db"), clock });
  holder.store = store;
  h.defer(() => store.close());
  h.defer(() => provisioner.stop());
  const send = (method: "GET" | "POST", url: string, token: string, body?: unknown, headers: Record<string, string> = {}) => app.inject({
    method, url, headers: {
      host: `127.0.0.1:${PORT}`, "cf-access-jwt-assertion": token,
      ...(method === "POST" && { "content-type": "application/json", origin: ORIGIN, "x-lorehub-request": "1" }), ...headers,
    },
    ...(body !== undefined && { payload: JSON.stringify(body) }),
  } as InjectOptions);
  const create = (token: string, name: string, server = "local") => send("POST", `/api/servers/${server}/repositories`, token, { name });
  const alice = await issuer.token("alice"), bob = await issuer.token("bob");
  for (const token of [alice, bob]) await send("GET", "/api/me", token);
  return { ...fake, store, clock, provisioner, send, create, alice, bob, logs };
}

test("S2: an eligible person with no grant sees the server, creates their first repository and owns it; nobody else sees it", async t => {
  const w = await world(t);
  assert.equal((await w.send("GET", "/api/servers", w.alice)).json().length, 0, "not eligible yet: no server");
  w.store.allowCreator(ALICE, SERVER);
  assert.deepEqual((await w.send("GET", "/api/servers", w.alice)).json(), [{ id: "local", label: "Local Lore", canCreate: true }]);
  assert.deepEqual((await w.send("GET", "/api/me", w.alice)).json().capabilities, { createRepositoryOn: ["local"] });
  assert.deepEqual((await w.send("GET", "/api/servers/local/repositories", w.alice)).json(), [], "eligibility lists nothing");
  assert.equal(w.state.lists, 0, "and reads nothing from Lore");
  assert.equal((await w.send("GET", "/api/repos/local/game", w.alice)).statusCode, 404, "eligibility allows no read");

  w.state.autoCreate = () => ({ kind: "created", id: "", name: "" });
  const r = await w.create(w.alice, "my-game");
  assert.equal(r.statusCode, 201, r.body);
  const id = r.json().repository.id;
  assert.deepEqual(r.json(), { repository: { server: "local", name: "my-game", id, access: "owner" }, automaticReports: "unavailable" });
  assert.deepEqual([w.repos.get("my-game"), w.state.creates.length], [id, 1], "created in Lore under LoreHub's id, once");
  assert.deepEqual((await w.send("GET", "/api/servers/local/repositories", w.alice)).json(), [{ server: "local", name: "my-game", id, access: "owner" }]);
  assert.equal((await w.send("GET", "/api/servers", w.bob)).json().length, 0, "private: another person sees neither the server nor the repository");
  assert.equal((await w.send("GET", `/api/servers/local/repositories/${id}/collaborators`, w.alice)).json().collaborators.length, 1, "exactly one owner");
  assert.deepEqual((await w.send("GET", "/api/provisioning", w.alice)).json().provisioning.map((p: { state: string }) => p.state), ["complete"]);
  assert.equal((await w.send("GET", `/api/provisioning/${id}`, w.bob)).statusCode, 404, "another person's request is not theirs to see");
});

test("S2: refusals write nothing and call no Lore: not eligible, hidden server, bad names, cross-site", async t => {
  const w = await world(t);
  w.store.grantRepository(BOB, { server: SERVER, repositoryId: ID, repositoryName: "game" }); // bob reads the server, may not create
  for (const [who, token, status, code] of [["reader, not a creator", w.bob, 403, "forbidden"], ["nothing on the server", w.alice, 404, "unknown_server"]] as const) {
    const r = await w.create(token, "new-repo");
    assert.deepEqual([r.statusCode, r.json().error.code], [status, code], who);
  }
  w.store.allowCreator(ALICE, SERVER);
  for (const name of ["", "-dash", "a/b", "x".repeat(101), "0123456789abcdef0123456789ABCDEF", "bad name"]) {
    assert.equal((await w.create(w.alice, name)).json().error.code, "invalid_name", JSON.stringify(name));
  }
  const cross = await w.send("POST", "/api/servers/local/repositories", w.alice, { name: "x" }, { origin: "https://evil.example" });
  assert.deepEqual([cross.statusCode, cross.json().error.code], [403, "forbidden_origin"]);
  assert.equal((await w.create(w.alice, "x", "nowhere")).json().error.code, "unknown_server");
  assert.deepEqual([w.store.provisioningIntents().length, w.state.lists, w.state.creates.length], [0, 0, 0]);
});

test("S2: a name taken in Lore, or pending in LoreHub, gets 409 without a second repository; an id Lore lists before any create is never granted", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  w.store.allowCreator(BOB, SERVER);
  const taken = await w.create(w.alice, "game"); // exists in Lore under another id
  assert.deepEqual([taken.statusCode, taken.json().error.code, w.state.creates.length], [409, "name_taken", 0]);
  assert.equal(w.store.readableRepositories(ALICE, false).length, 0, "never a grant on the repository that holds the name");

  const first = await w.create(w.alice, "tools"); // its create call is held: still pending after the wait
  assert.equal(first.statusCode, 202, first.body);
  const second = await w.create(w.bob, "tools");
  assert.deepEqual([second.statusCode, second.json().error.code], [409, "provisioning_pending"]);
  w.state.creates[0]!.succeed();
  await until("the attempt settled", () => w.provisioner.status().active.length === 0);
  assert.equal(w.store.provisioningIntent(first.json().provisioning.id)!.state, "complete");
  assert.equal(w.state.creates.length, 1);

  // ID first: an id Lore lists before LoreHub ever asked to create it (for example after restoring a
  // backup taken before the first create call) is not LoreHub's repository: failed, never granted.
  const early = w.store.reserveProvisioning({ principal: ALICE, server: SERVER, name: "early", description: "", limits: DEFAULT_PROVISIONING_LIMITS });
  w.repos.set("someone-elses", early.repositoryId);
  await w.provisioner.runPass();
  assert.deepEqual([w.store.provisioningIntent(early.repositoryId)!.failure, w.state.creates.length], ["id_taken", 1]);
  assert.equal(w.store.canReadRepository(ALICE, { server: SERVER, repositoryId: early.repositoryId }, false), false);
});

test("S2: an unknown outcome is retried with the same id and name (one repository); the budget ends in retries_exhausted", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  // The call fails with an unknown outcome but Lore created it: the listing after the call completes it.
  w.state.autoCreate = spec => { w.repos.set(spec.name, spec.id); return "unknown"; };
  const r = await w.create(w.alice, "made-anyway");
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(w.state.creates.length, 1);

  // Never created: pending with a backoff, each retry the same id and name, until the budget.
  w.state.autoCreate = () => "unknown";
  const p = await w.create(w.alice, "never");
  assert.equal(p.statusCode, 202);
  const id = p.json().provisioning.id;
  for (let i = 0; i < 4; i++) {
    w.clock.advance(31 * 60_000);
    await w.provisioner.runPass();
  }
  assert.deepEqual(w.state.creates.slice(1).map(c => [c.spec.id, c.spec.name]), Array(5).fill([id, "never"]));
  assert.equal(w.store.provisioningIntent(id)!.state, "pending");
  w.clock.advance(31 * 60_000);
  await w.provisioner.runPass();
  assert.deepEqual([w.store.provisioningIntent(id)!.state, w.store.provisioningIntent(id)!.failure, w.state.creates.length], ["failed", "retries_exhausted", 6]);
  assert.equal(w.store.canReadRepository(ALICE, { server: SERVER, repositoryId: id }, false), false);
});

test("S2: single flight: request, recovery and admin retry make one native call at a time; abandon waits for the call to settle; nothing is granted after abandonment", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  const r = await w.create(w.alice, "solo");
  const id = r.json().provisioning.id;
  const call = w.state.creates[0]!;
  call.timeOut(); // the caller's deadline passed; the native call goes on
  await w.provisioner.runPass();
  const retried = w.provisioner.retry(id); // joins the active attempt
  assert.equal(w.state.creates.length, 1, "no second create while the first is in flight");
  assert.throws(() => w.provisioner.abandon(id), (e: { code?: string }) => e.code === "active");
  call.settleLate(false); // Lore did not create it
  await retried;
  assert.deepEqual([w.state.creates.length, w.store.provisioningIntent(id)!.state], [1, "pending"]);

  assert.equal(w.provisioner.abandon(id).state, "abandoned");
  w.repos.set("solo", id); // a late creation after abandonment
  w.clock.advance(3_600_000);
  await w.provisioner.runPass();
  await assert.rejects(w.provisioner.retry(id), (e: { code?: string }) => e.code === "not_pending");
  assert.equal(w.store.provisioningIntent(id)!.state, "abandoned");
  assert.equal(w.store.canReadRepository(ALICE, { server: SERVER, repositoryId: id }, false), false, "an unassigned repository, never a grant");
});

test("S2: after a restart, a pending intent is completed by id in the background with exactly one owner; startup does not wait for Lore", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  // The state a killed API leaves: the intent pending with its create call counted, and Lore, which
  // finished the call, lists the repository.
  const intent = w.store.reserveProvisioning({ principal: ALICE, server: SERVER, name: "crashed", description: "", limits: DEFAULT_PROVISIONING_LIMITS });
  const id = intent.repositoryId;
  w.store.recordProvisioningCreate(id);
  w.repos.set("crashed", id);
  const restarted = new Provisioner({
    store: () => w.store, lore: w.lore, serverKeys: new Map([["local", SERVER]]), enabled: new Set(["local"]), limits: DEFAULT_PROVISIONING_LIMITS,
    log: () => {}, now: () => w.clock.now(), timing: { waitMs: 50 },
  });
  t.after(() => restarted.stop());
  w.state.listFails = 1; // Lore is still unavailable at the first pass
  restarted.start(); // returns at once
  await until("first pass ran", () => restarted.status().passes === 1 && restarted.status().active.length === 0);
  assert.equal(w.store.provisioningIntent(id)!.state, "pending", "Lore unavailable: still pending, nothing written");
  w.clock.advance(5 * 60_000);
  await restarted.runPass();
  assert.equal(w.store.provisioningIntent(id)!.state, "complete");
  assert.deepEqual(w.store.repositoryGrants({ server: SERVER, repositoryId: id }).map(c => `${c.subject}:${c.role}`), ["alice:owner"]);
  assert.equal(w.state.creates.length, 0, "found by id: no second create");
});

test("S2: a server no longer enabled: its pending intents are left untouched and can't be retried, only abandoned", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  const r = await w.create(w.alice, "later");
  const id = r.json().provisioning.id;
  w.state.creates[0]!.fail();
  await w.provisioner.stop();
  const disabled = new Provisioner({
    store: () => w.store, lore: w.lore, serverKeys: new Map([["local", SERVER]]), enabled: new Set(), limits: DEFAULT_PROVISIONING_LIMITS,
    log: () => {}, now: () => w.clock.now(), timing: { waitMs: 50 },
  });
  t.after(() => disabled.stop());
  const lists = w.state.lists;
  w.clock.advance(3_600_000);
  await disabled.runPass();
  assert.equal(w.state.lists, lists, "no Lore call for a disabled server");
  await assert.rejects(disabled.retry(id), (e: { code?: string }) => e.code === "disabled");
  assert.equal(disabled.status().pendingOnDisabledServers, 1);
  assert.equal(disabled.abandon(id).state, "abandoned");
});

test("S2: the hourly rate is answered 429 with Retry-After; the API shutting down refuses new requests", async t => {
  const w = await world(t);
  w.store.allowCreator(ALICE, SERVER);
  w.state.autoCreate = () => ({ kind: "refused", reason: "unauthorized", loreCode: 17, detail: "" });
  for (let i = 0; i < 10; i++) {
    const r = await w.create(w.alice, `r${i}`);
    assert.deepEqual([r.statusCode, r.json().error.code], [502, "lore_error"], `failed/refused ${i}`);
  }
  const limited = await w.create(w.alice, "r10");
  assert.deepEqual([limited.statusCode, limited.json().error.code, limited.headers["retry-after"]], [429, "quota_exceeded", "3600"]);
  assert.equal(w.store.provisioningIntents({ state: "failed" }).every(i => i.failure === "refused"), true);
  await w.provisioner.stop();
  w.clock.advance(3_600_001);
  const stopping = await w.create(w.alice, "late");
  assert.deepEqual([stopping.statusCode, stopping.json().error.code], [503, "busy"]);
});

// F101: separate credentials by value, not only by file; no token material in the refusal.
test("F101: the provisioning token must differ from the browsing token and between enabled servers, whatever the files", async t => {
  const browsing = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsb3JlaHViIn0.c2lnLWJyb3dzaW5n";
  const other = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwcm92In0.c2lnLXByb3Y";
  assert.doesNotThrow(() => checkCredentialSeparation(browsing, new Map([["a", other]])));
  for (const [what, tokens, pattern] of [
    ["the browsing token", new Map([["a", browsing]]), /provisioning\.servers\.a\.loreAccessTokenFile holds the same token as loreAccessTokenFile/],
    ["one token on two servers", new Map([["a", other], ["b", other]]), /provisioning\.servers\.a and provisioning\.servers\.b hold the same token/],
  ] as const) {
    const e = (() => { try { checkCredentialSeparation(browsing, tokens); } catch (err) { return err as Error; } return null; })();
    assert.match(e?.message ?? "", pattern, what);
    assert.ok(!e!.message.includes(browsing) && !e!.message.includes(other) && !e!.message.includes("c2ln"), `${what}: no token material`);
  }

  // At startup: two different files with the same token stop the API before it listens.
  const dir = mkdtempSync(join(tmpdir(), "lorehub-f101-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await makeConfig(dir);
  const file = (name: string, token: string) => { const p = join(dir, name); writeFileSync(p, `${token}\n`, { mode: 0o600 }); return p; };
  config.loreAccessTokenFile = file("lore.token", browsing);
  config.auth = { mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: ORIGIN };
  config.provisioning = { servers: new Map([["local", { loreAccessTokenFile: file("lore-provisioner.token", browsing) }]]), limits: DEFAULT_PROVISIONING_LIMITS };
  await assert.rejects(startApi(config, "silent"), (e: Error) => /holds the same token as loreAccessTokenFile/.test(e.message) && !e.message.includes(browsing));
});
