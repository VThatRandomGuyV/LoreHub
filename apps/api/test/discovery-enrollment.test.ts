// Self-service S3 (docs/discovery.md, "Enrolled repositories"): through the real API, a repository
// created through LoreHub is enrolled when it completes and its pushes are reported without a
// configuration change or a restart; configured and enrolled repositories share the real limit
// of 100; at the limit a creation still succeeds and its owner is told; the administrator's
// enroll and unenroll work and persist across a restart. Fake Lore, synthetic Access tokens; the
// live check is on a disposable Lore server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryPage, ResolvedBranch } from "@lorehub/api-types";
import { DEFAULT_PROVISIONING_LIMITS } from "@lorehub/jobs-sqlite";
import { BrowseError } from "@lorehub/lore-client";
import { main as adminMain } from "../../cli/src/lorehub-admin.ts";
import { MAX_DISCOVERY_TARGETS } from "../src/config.ts";
import { startApi, type RunningApi } from "../src/main.ts";
import type { ProvisioningLore } from "../src/provisioning.ts";
import type { RepositoryBrowser } from "../src/server.ts";
import { AUDIENCE, TEAM_DOMAIN, testIssuer } from "./access-fixtures.ts";
import { cleanupStack } from "./cleanup.ts";
import { makeConfig } from "./processing/harness.ts";

const ORIGIN = "https://lorehub.example.com";

/** A fake Lore server: repositories by name, each with a linear history on `main` (its default branch, empty when created). */
class FakeLore {
  readonly repos = new Map<string, { id: string; head: string | null; parents: Map<string, string | null> }>();
  #n = 0;

  push(name: string, count = 1): string[] {
    const r = this.repos.get(name)!;
    return Array.from({ length: count }, () => {
      const rev = (++this.#n).toString(16).padStart(64, "0");
      r.parents.set(rev, r.head);
      r.head = rev;
      return rev;
    });
  }

  #named(name: string) {
    const r = this.repos.get(name);
    if (!r) throw new BrowseError("repository_not_found", "repository not found");
    return r;
  }

  browser(): RepositoryBrowser {
    const unused = async () => { throw new Error("unused in this test"); };
    return {
      stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
      repositories: async server => [...this.repos].map(([name, r]) => ({ server, name, id: r.id })),
      repository: async (server, name) => ({ server, name, id: this.#named(name).id, description: "", defaultBranch: "main", createdAt: null }),
      resolveBranch: async (_s, name, branch): Promise<ResolvedBranch> => {
        const r = this.#named(name);
        if (branch !== "main") throw new BrowseError("branch_not_found", "branch not found");
        if (r.head === null) throw new BrowseError("branch_empty", "the branch has no revisions yet");
        return { repositoryId: r.id, branch, revision: r.head };
      },
      history: async (_s, name, anchor, page): Promise<HistoryPage> => {
        const r = this.#named(name);
        const limit = page.limit ?? 30;
        const revs: string[] = [];
        for (let rev: string | null = page.cursor ?? anchor; rev && revs.length < limit + 1; rev = r.parents.get(rev) ?? null) revs.push(rev);
        return {
          repositoryId: r.id, anchor, nextCursor: revs[limit] ?? null,
          revisions: revs.slice(0, limit).map(rev => ({ revision: rev, number: 0, parents: r.parents.get(rev) ? [r.parents.get(rev)!] : [], message: null, timestamp: null, author: null })),
        };
      },
      branches: unused, merges: unused, resolveRevision: unused, fileHistory: unused, revision: unused, tree: unused, blob: unused, download: unused,
    } as RepositoryBrowser;
  }

  provisioning(): ProvisioningLore {
    return {
      list: async () => [...this.repos].map(([name, r]) => ({ id: r.id, name })),
      create: (_server, spec) => {
        if (!this.repos.has(spec.name)) this.repos.set(spec.name, { id: spec.id, head: null, parents: new Map() });
        return { outcome: Promise.resolve({ kind: "created" as const, id: spec.id, name: spec.name }), settled: Promise.resolve() };
      },
    };
  }
}

test("S3 through the API: enrolled on creation and reported on push without a restart; the shared limit of 100 with configured targets; at the limit the owner is told; admin enroll/unenroll persist", async t => {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-s3-"));
  defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const issuer = await testIssuer();
  const lore = new FakeLore();
  const config = await makeConfig(dir);
  config.auth = { mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: ORIGIN };
  config.provisioning = { servers: new Map([["local", { loreAccessTokenFile: join(dir, "unused.token") }]]), limits: DEFAULT_PROVISIONING_LIMITS };
  // 99 configured targets (not listed: they fail each pass, and still take their slots): room for one enrollment.
  const configured = MAX_DISCOVERY_TARGETS - 1;
  config.processing!.discovery = {
    intervalMs: 3_600_000, revisionsPerPass: 20, historyLimit: 1000,
    targets: Array.from({ length: configured }, (_, i) => ({ server: "local", repository: `configured-${i}`, branches: ["main"] })),
  };
  let api!: RunningApi;
  const start = async () => {
    api = await startApi(config, "silent", { accessKeys: issuer.keys, browser: () => lore.browser(), provisioning: { lore: () => lore.provisioning() } });
    defer(() => api.stop());
  };
  await start();

  const alice = { "cf-access-jwt-assertion": await issuer.token("alice") };
  const browser = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, api.url), {
      method, headers: { ...alice, ...(body !== undefined && { "content-type": "application/json", origin: ORIGIN, "x-lorehub-request": "1" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  const admin = async (...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await adminMain(["--url", api.adminUrl!, "--token-file", api.processing!.adminTokenPath, ...args], { env: {}, out: l => out.push(l), err: l => err.push(l), fetch });
    return { code, json: out.length ? JSON.parse(out.join("\n")) : null, err: err.join("\n") };
  };
  const jobsOf = (id: string) => api.processing!.jobs.list().filter(j => j.key.repositoryId === id).map(j => j.key.revision);
  const collaborators = async (id: string) => (await browser("GET", `/api/servers/local/repositories/${id}/collaborators`)).body;

  await browser("GET", "/api/me"); // signs in once
  assert.equal((await admin("access", "creators", "allow", "local", "--subject", "alice", "--issuer", TEAM_DOMAIN)).code, 0);

  // 1. Created with room: enrolled; its first push (two revisions) is reported without a configuration change or restart.
  const first = await browser("POST", "/api/servers/local/repositories", { name: "first" });
  assert.equal(first.status, 201);
  assert.equal(first.body.automaticReports, "on");
  const firstId = first.body.repository.id as string;
  await api.discovery!.runPass();
  const [f1, f2] = lore.push("first", 2);
  await api.discovery!.runPass();
  assert.deepEqual(jobsOf(firstId), [f1, f2]);

  // 2. At the limit (99 configured + 1 enrolled): created and owned, not enrolled, and its owner is told.
  const second = await browser("POST", "/api/servers/local/repositories", { name: "second" });
  assert.equal(second.status, 201, "creation is not refused for lack of discovery capacity");
  assert.equal(second.body.automaticReports, "at_limit");
  const secondId = second.body.repository.id as string;
  assert.equal((await collaborators(secondId)).automaticReports, "at_limit");
  const listed = (await browser("GET", "/api/provisioning")).body.provisioning as Array<{ id: string; automaticReports?: string }>;
  assert.deepEqual(listed.map(p => [p.id, p.automaticReports]), [[secondId, "at_limit"], [firstId, "on"]]);
  const status = await admin("status");
  assert.deepEqual(status.json.discovery.capacity, { limit: 100, configured, enrolled: 1, coveredByConfiguration: 0, free: 0, notEnrolled: 1, unenrolled: 0, undecided: 0, overLimit: 0, resolved: true });
  assert.match(status.err, /1 repository created through LoreHub is not enrolled in automatic discovery/);
  const [s1] = lore.push("second");
  await api.discovery!.runPass();
  assert.deepEqual(jobsOf(secondId), [], "not enrolled: no job");

  // 3. The administrator: enrolling at the limit is refused with nothing written; unenroll frees the slot.
  const refused = await admin("discovery", "enroll", "local", "--repository-id", secondId);
  assert.deepEqual([refused.code, refused.json.code], [1, "discovery_full"]);
  assert.equal((await admin("discovery", "unenroll", "local", "--repository-id", firstId)).json.enrollment.state, "unenrolled");
  assert.equal((await collaborators(firstId)).automaticReports, "turned_off");

  // 4. One free slot, two decisions at once (the administrator's enrollment and a creation completing): exactly one gets it.
  const [enrolled, third] = await Promise.all([admin("discovery", "enroll", "local", "--repository-id", secondId), browser("POST", "/api/servers/local/repositories", { name: "third" })]);
  assert.equal(third.status, 201);
  const winners = [enrolled.code === 0, third.body.automaticReports === "on"];
  assert.deepEqual(winners.filter(Boolean).length, 1, `exactly one enrollment: ${JSON.stringify([enrolled.json, third.body])}`);
  const after = (await admin("status")).json.discovery.capacity;
  assert.equal(after.configured + after.enrolled, 100, "never more than the shared limit");

  // 5. A restart keeps every decision; pushes follow them.
  const expectSecond = enrolled.code === 0;
  await api.stop();
  await start();
  await api.discovery!.runPass(); // the start's own first pass (first sight of an administrator's enrollment: its head then, s1)
  const list = (await admin("discovery", "list")).json.enrollments as Array<{ repositoryId: string; state: string; decidedBy: string }>;
  assert.deepEqual(list.find(e => e.repositoryId === firstId)!.state, "unenrolled");
  assert.deepEqual(list.find(e => e.repositoryId === secondId)!.state, expectSecond ? "enrolled" : "not_enrolled");
  const [f3] = lore.push("first");
  const [s2] = lore.push("second");
  await api.discovery!.runPass();
  assert.deepEqual(jobsOf(firstId), [f1, f2], "unenrolled stays unenrolled after the restart");
  assert.deepEqual(jobsOf(secondId), expectSecond ? [s1, s2] : [], "head only on first sight for an administrator's enrollment, then every push");
  assert.ok(!jobsOf(firstId).includes(f3));
});

test("F105/F106: a restored store's decisions are reconciled with discovery off (unenroll by exact id, tombstones kept when it resumes); an enrollment on a removed server is unenrolled by its server key", async t => {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-s3-restore-"));
  defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const issuer = await testIssuer();
  const lore = new FakeLore();
  const config = await makeConfig(dir);
  config.auth = { mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: ORIGIN };
  config.provisioning = { servers: new Map([["local", { loreAccessTokenFile: join(dir, "unused.token") }]]), limits: DEFAULT_PROVISIONING_LIMITS };
  config.processing!.discovery = null; // step 1 of the restore: discovery off
  let api!: RunningApi;
  const start = async () => {
    api = await startApi(config, "silent", { accessKeys: issuer.keys, browser: () => lore.browser(), provisioning: { lore: () => lore.provisioning() } });
    defer(() => api.stop());
  };
  await start();
  const alice = { "cf-access-jwt-assertion": await issuer.token("alice") };
  const browser = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, api.url), {
      method, headers: { ...alice, ...(body !== undefined && { "content-type": "application/json", origin: ORIGIN, "x-lorehub-request": "1" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  const admin = async (...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await adminMain(["--url", api.adminUrl!, "--token-file", api.processing!.adminTokenPath, ...args], { env: {}, out: l => out.push(l), err: l => err.push(l), fetch });
    return { code, json: out.length ? JSON.parse(out.join("\n")) : null, err: err.join("\n") };
  };
  const jobsOf = (id: string) => api.processing!.jobs.list().filter(j => j.key.repositoryId === id).map(j => j.key.revision);
  const stateOf = async (id: string) => ((await admin("discovery", "list")).json.enrollments as Array<{ repositoryId: string; state: string }>).find(e => e.repositoryId === id)?.state ?? null;

  await browser("GET", "/api/me");
  assert.equal((await admin("access", "creators", "allow", "local", "--subject", "alice", "--issuer", TEAM_DOMAIN)).code, 0);
  const deleted = await browser("POST", "/api/servers/local/repositories", { name: "deleted-since" });
  const kept = await browser("POST", "/api/servers/local/repositories", { name: "kept" });
  assert.deepEqual([deleted.status, deleted.body.automaticReports, kept.body.automaticReports], [201, "unavailable", "unavailable"], "discovery off: no decision");
  const deletedId = deleted.body.repository.id as string, keptId = kept.body.repository.id as string;

  // Step 2 with discovery off: unenroll every repository deleted since the backup, by exact id (no
  // Lore call: it is gone). Enrolling waits for discovery (step 4).
  lore.repos.delete("deleted-since");
  assert.equal((await admin("discovery", "unenroll", "local", "--repository-id", deletedId)).json.enrollment.state, "unenrolled");
  const off = await admin("discovery", "enroll", "local", "--repository-id", keptId);
  assert.deepEqual([off.code, off.json.code], [1, "discovery_off"]);
  // A restored enrollment on a server since removed from the configuration (its key only).
  const GONE_KEY = "0123456789abcdef", GONE_ID = "e".repeat(32);
  api.processing!.jobs.enrollDiscovery({ server: GONE_KEY, repositoryId: GONE_ID, repositoryName: "gone" }, { limit: 100, configured: 0, covered: new Set(), resolved: true });

  // Step 3: discovery back on. The tombstone holds against the backlog; the other repository is decided.
  await api.stop();
  config.processing!.discovery = { intervalMs: 3_600_000, revisionsPerPass: 20, historyLimit: 1000, targets: [] };
  await start();
  lore.repos.set("deleted-since", { id: deletedId, head: null, parents: new Map() }); // the id reused under its old name
  lore.push("deleted-since");
  const [k1] = lore.push("kept");
  await api.discovery!.runPass();
  assert.deepEqual([await stateOf(deletedId), await stateOf(keptId)], ["unenrolled", "enrolled"]);
  assert.deepEqual([jobsOf(deletedId), jobsOf(keptId)], [[], [k1]], "the unenrolled id is never followed");

  // F106: the removed server's enrollment takes a slot and is named on stderr with the command that frees it.
  const status = await admin("status");
  assert.equal(status.json.discovery.capacity.enrolled, 2);
  assert.ok(status.err.includes(`server no longer configured (server key ${GONE_KEY})`) && status.err.includes(`lorehub-admin discovery unenroll ${GONE_KEY} --repository-id ${GONE_ID}`), status.err);
  const unknown = await admin("discovery", "unenroll", "fedcba9876543210", "--repository-id", GONE_ID);
  assert.deepEqual([unknown.code, unknown.json.code], [1, "unknown_server"], "a key with no enrollment of that id is not accepted");
  const freed = await admin("discovery", "unenroll", GONE_KEY, "--repository-id", GONE_ID);
  assert.deepEqual([freed.code, freed.json.enrollment.state, freed.json.enrollment.serverKey, freed.json.capacity.enrolled], [0, "unenrolled", GONE_KEY, 1]);
  // Step 4: replay the enrollments made after the backup (here: already enrolled).
  assert.equal((await admin("discovery", "enroll", "local", "--repository-id", keptId)).json.changed, false);

  await api.stop();
  await start();
  await api.discovery!.runPass();
  assert.deepEqual([await stateOf(GONE_ID), await stateOf(deletedId), await stateOf(keptId)], ["unenrolled", "unenrolled", "enrolled"], "decisions survive a restart");
  assert.equal((await admin("status")).json.discovery.capacity.enrolled, 1);
});
