// Stage 7a: automatic revision discovery (docs/discovery.md) against a fake Lore history, with the
// real SQLite job store on disk. Synthetic: no Lore server; live evidence is reported separately.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryPage, ResolvedBranch } from "@lorehub/api-types";
import { FakeClock, type Job } from "@lorehub/jobs";
import { DEFAULT_PROVISIONING_LIMITS, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { BrowseError } from "@lorehub/lore-client";
import { PROCESSOR_VERSION } from "@lorehub/report-store";
import type { DiscoveryConfig } from "../../src/config.ts";
import { Discovery, type DiscoveryOptions } from "../../src/processing/discovery.ts";
import { SERVER_KEYS, harness, until } from "./harness.ts";

const SERVER = SERVER_KEYS.local;
const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);

/** One repository on a fake Lore server: linear first-parent history per branch. */
class FakeRepo {
  id = ID_A;
  name = "game";
  defaultBranch = "main";
  /** Created through LoreHub and not pushed to yet: its default branch exists, with no revision. */
  isNew = false;
  readonly parents = new Map<string, string | null>();
  readonly heads = new Map<string, string>();
  /** Thrown by every call while set (a temporarily unavailable server). */
  down: BrowseError | null = null;
  /** resolveBranch answers this repository id instead (the name moved during a pass). */
  resolveAs: string | null = null;
  calls = 0;
  #n = 0;

  push(branch = "main", count = 1): string[] {
    const made: string[] = [];
    for (let i = 0; i < count; i++) {
      const rev = (++this.#n).toString(16).padStart(64, "0");
      this.parents.set(rev, this.heads.get(branch) ?? null);
      this.heads.set(branch, rev);
      made.push(rev);
    }
    return made;
  }

  /** The repository is deleted and a new one is created under the same name. */
  replace(id: string): void {
    this.id = id;
    this.parents.clear();
    this.heads.clear();
  }

  gate(): void {
    this.calls++;
    if (this.down) throw this.down;
  }

  browser(): DiscoveryOptions["browser"] {
    return fakeLore([this]);
  }
}

/** A fake Lore server holding `repos` (looked up by name, as the browser does). */
function fakeLore(repos: FakeRepo[]): DiscoveryOptions["browser"] {
  const named = (name: string) => {
    const r = repos.find(x => x.name === name);
    if (!r) throw new BrowseError("repository_not_found", "repository not found");
    r.gate();
    return r;
  };
  return {
    repositories: async server => { for (const r of repos) r.gate(); return repos.map(r => ({ server, id: r.id, name: r.name })); },
    repository: async (server, name) => {
      const r = named(name);
      return { server, id: r.id, name: r.name, description: "", defaultBranch: r.defaultBranch, createdAt: null };
    },
    resolveBranch: async (_s, name, branch): Promise<ResolvedBranch> => {
      const r = named(name);
      const head = r.heads.get(branch);
      if (!head && r.isNew && branch === r.defaultBranch) throw new BrowseError("branch_empty", "the branch has no revisions yet");
      if (!head) throw new BrowseError("branch_not_found", "branch not found");
      return { repositoryId: r.resolveAs ?? r.id, branch, revision: head };
    },
    history: async (_s, name, anchor, page): Promise<HistoryPage> => {
      const r = named(name);
      const limit = page.limit ?? 30;
      const entries: string[] = [];
      for (let rev: string | null = page.cursor ?? anchor; rev && entries.length < limit + 1; rev = r.parents.get(rev) ?? null) entries.push(rev);
      return {
        repositoryId: r.id, anchor, nextCursor: entries[limit] ?? null,
        revisions: entries.slice(0, limit).map(rev => {
          const p = r.parents.get(rev);
          return { revision: rev, number: 0, parents: p ? [p] : [], message: null, timestamp: null, author: null };
        }),
      };
    },
  };
}

const config = (over: Partial<DiscoveryConfig> = {}): DiscoveryConfig => ({
  intervalMs: 60_000, revisionsPerPass: 20, historyLimit: 1000, targets: [{ server: "local", repository: "game", branches: ["main"] }], ...over,
});

interface Setup {
  repo: FakeRepo;
  /** Every repository on the fake server (`repo` first). */
  repos: FakeRepo[];
  store: SqliteJobStore;
  discovery: (over?: Partial<DiscoveryConfig>, limit?: number) => Discovery;
  /** S3: a repository created through LoreHub (empty, owned by ALICE), its creation completed with `d`'s capacity (null: discovery off). */
  created(name: string, d: Discovery | null): FakeRepo;
  reopen(): void;
  warnings: string[];
  notified: number;
}

const ALICE = { issuer: "https://team.cloudflareaccess.com", subject: "alice" };

function setup(t: { after(fn: () => void): void }): Setup {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-discovery-"));
  const path = join(dir, "jobs.db");
  const repo = new FakeRepo();
  const clock = new FakeClock(Date.UTC(2026, 0, 1));
  const s: Setup = {
    repo, repos: [repo], store: new SqliteJobStore({ path, clock }), warnings: [], notified: 0,
    discovery: (over, limit) => new Discovery({
      config: config(over), browser: fakeLore(s.repos), store: s.store, ...(limit !== undefined && { limit }), now: () => clock.now(),
      serverKeyOf: id => (id === "local" ? SERVER : undefined), serverIdOf: key => (key === SERVER ? "local" : undefined), notifyClaimable: () => { s.notified++; },
      log: (level, _fields, message) => { if (level !== "info") s.warnings.push(message); },
    }),
    created: (name, d) => {
      s.store.seePrincipal({ ...ALICE, email: null });
      s.store.allowCreator(ALICE, SERVER);
      const intent = s.store.reserveProvisioning({ principal: ALICE, server: SERVER, name, description: "", limits: { ...DEFAULT_PROVISIONING_LIMITS, ownedPerPrincipal: 100, admissionsPerHour: 100 } });
      s.store.recordProvisioningCreate(intent.repositoryId);
      assert.ok(s.store.completeProvisioning(intent.repositoryId, name, d?.capacity() ?? null));
      clock.advance(1000); // each decision later than the one before
      const r = new FakeRepo();
      Object.assign(r, { id: intent.repositoryId, name, isNew: true });
      s.repos.push(r);
      return r;
    },
    reopen: () => { s.store.close(); clock.advance(86_400_000); s.store = new SqliteJobStore({ path, clock }); },
  };
  t.after(() => { s.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return s;
}

const revisions = (store: SqliteJobStore) => store.list().map(j => j.key.revision);
const baselineOf = (job: Job) => job.key.baseline;
const branch = (d: Discovery) => d.status().targets[0]!.branches[0]!;

describe("discovery passes", () => {
  test("first sight enqueues the head only; later pushes are enqueued oldest first with first-parent baselines; a repeat pass creates nothing", async t => {
    const s = setup(t);
    const [r1, r2] = s.repo.push("main", 2);
    const d = s.discovery();
    await d.runPass();
    assert.deepEqual(revisions(s.store), [r2], "no historical backfill: only the head");
    assert.equal(s.store.list()[0]!.key.processorVersion, PROCESSOR_VERSION);
    assert.equal(baselineOf(s.store.list()[0]!), `first-parent:${r1}`);
    assert.equal(s.notified, 1);

    // Three pushes between passes.
    const [r3, r4, r5] = s.repo.push("main", 3);
    await d.runPass();
    assert.deepEqual(revisions(s.store), [r2, r3, r4, r5]);
    assert.deepEqual(s.store.list().slice(1).map(baselineOf), [`first-parent:${r2}`, `first-parent:${r3}`, `first-parent:${r4}`]);
    assert.ok(s.store.list().every(j => j.state === "queued" && j.key.repositoryId === ID_A && j.key.server === SERVER));
    assert.equal(s.store.repositoryNameOf(s.store.list()[3]!.id), "game");
    assert.deepEqual({ ...branch(d), checkedAt: null }, {
      branch: "main", state: "current", code: null, repositoryId: ID_A, head: r5, checkpoint: r5, waiting: 0, enqueued: 4, checkedAt: null,
    });

    // Nothing new: no job, no store write beyond reading.
    await d.runPass();
    await d.runPass();
    assert.equal(s.store.list().length, 4);
    assert.equal(s.notified, 2);
    assert.deepEqual(s.warnings, []);
  });

  test("revisionsPerPass bounds a pass; the rest follow in later passes, none lost or repeated", async t => {
    const s = setup(t);
    s.repo.push();
    const d = s.discovery({ revisionsPerPass: 2 });
    await d.runPass();
    const fresh = s.repo.push("main", 5);
    await d.runPass();
    assert.deepEqual(revisions(s.store).slice(1), fresh.slice(0, 2));
    assert.deepEqual([branch(d).state, branch(d).waiting], ["behind", 3]);
    await d.runPass();
    await d.runPass();
    assert.deepEqual(revisions(s.store).slice(1), fresh);
    assert.deepEqual([branch(d).state, branch(d).waiting], ["current", 0]);
  });

  test("a revision already enqueued (by hand, or on another monitored branch) keeps its single job", async t => {
    const s = setup(t);
    const [r1] = s.repo.push();
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main", "feature"] }] });
    await d.runPass(); // main: r1; feature: not found yet
    assert.equal(d.status().targets[0]!.branches[1]!.code, "branch_not_found");
    // feature branches from main's r1; one more revision on it.
    s.repo.heads.set("feature", r1!);
    const [f1] = s.repo.push("feature");
    const manual = s.store.enqueue({ server: SERVER, repositoryId: ID_A, revision: f1!, baseline: `first-parent:${r1}`, processorVersion: PROCESSOR_VERSION });
    await d.runPass();
    assert.deepEqual(revisions(s.store), [r1, f1]);
    assert.equal(s.store.getByKey(manual.job.key)!.id, manual.job.id);
  });

  test("a temporary failure changes nothing; the next pass catches up", async t => {
    const s = setup(t);
    s.repo.push();
    const d = s.discovery();
    await d.runPass();
    const fresh = s.repo.push("main", 2);
    s.repo.down = new BrowseError("lore_unavailable", "could not connect to the Lore server");
    await d.runPass();
    assert.equal(s.store.list().length, 1);
    assert.deepEqual([branch(d).state, branch(d).code], ["failed", "lore_unavailable"]);
    s.repo.down = null;
    await d.runPass();
    assert.deepEqual(revisions(s.store).slice(1), fresh);
    assert.equal(branch(d).state, "current");
  });

  test("an API restart continues from the stored checkpoint: revisions pushed while it was down are enqueued once", async t => {
    const s = setup(t);
    s.repo.push();
    await s.discovery().runPass();
    const fresh = s.repo.push("main", 3);
    s.reopen(); // a new process: the checkpoint comes from the database
    const d = s.discovery();
    await d.runPass();
    await d.runPass();
    assert.deepEqual(revisions(s.store).slice(1), fresh);
  });

  test("a repository replaced under the same name starts over (head only); a name moving mid-pass enqueues nothing", async t => {
    const s = setup(t);
    s.repo.push("main", 2);
    const d = s.discovery();
    await d.runPass();
    s.repo.resolveAs = ID_B; // the listing said A, the branch lookup answers for B
    s.repo.push();
    await d.runPass();
    assert.equal(s.store.list().length, 1);
    assert.deepEqual([branch(d).state, branch(d).code], ["failed", "identity_changed"]);

    s.repo.resolveAs = null;
    s.repo.replace(ID_B);
    const [, b2] = s.repo.push("main", 2);
    await d.runPass();
    const jobs = s.store.list();
    assert.deepEqual(jobs.map(j => j.key.repositoryId), [ID_A, ID_B]);
    assert.equal(jobs[1]!.key.revision, b2);
    assert.equal(s.store.discoveryCheckpoint({ server: SERVER, repositoryId: ID_A, branch: "main" })!.revision, jobs[0]!.key.revision, "the old repository's checkpoint is not reused");
  });

  test("a checkpoint beyond historyLimit stalls the branch (nothing enqueued, a warning); a recreated branch continues from its head", async t => {
    const s = setup(t);
    s.repo.push();
    await s.discovery().runPass();
    s.repo.push("main", 15);
    const d = s.discovery({ historyLimit: 10 });
    await d.runPass();
    assert.equal(s.store.list().length, 1);
    assert.equal(branch(d).state, "stalled");
    assert.match(s.warnings.join("\n"), /historyLimit/);
    // With a higher limit it continues, oldest first.
    await s.discovery({ historyLimit: 100 }).runPass();
    assert.equal(s.store.list().length, 16);

    // The branch is deleted and created again with an unrelated history.
    s.repo.heads.delete("main");
    const [, n2] = s.repo.push("main", 2);
    s.warnings.length = 0;
    await d.runPass();
    assert.equal(s.store.list().at(-1)!.key.revision, n2);
    assert.equal(s.store.list().length, 17, "head only, no backfill of the new line");
    assert.match(s.warnings.join("\n"), /no longer contains its checkpoint/);
  });
});

describe("enrolled repositories (self-service S3)", () => {
  const jobsOf = (store: SqliteJobStore, id: string) => store.list().filter(j => j.key.repositoryId === id);
  const enrolledTarget = (d: Discovery, id: string) => d.status().targets.find(t => t.source === "enrollment" && t.repositoryId === id);

  test("a repository created through LoreHub is enrolled when it completes and followed from its first push, every revision, without a configuration change or restart", async t => {
    const s = setup(t);
    s.repo.push();
    const d = s.discovery();
    await d.runPass();
    const created = s.created("new-game", d); // after discovery started: the next pass reads it from the store
    assert.equal(d.automaticReports(SERVER, created.id), "on");
    await d.runPass();
    assert.equal(enrolledTarget(d, created.id)!.branches[0]!.state, "empty", "not pushed to yet: nothing to do, no warning");
    const [n1, n2, n3] = created.push("main", 3); // the first push carries three revisions
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, created.id).map(j => [j.key.revision, j.key.baseline]), [[n1, "root"], [n2, `first-parent:${n1}`], [n3, `first-parent:${n2}`]]);
    assert.equal(s.store.repositoryNameOf(jobsOf(s.store, created.id)[0]!.id), "new-game");
    const [n4] = created.push();
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, created.id).map(j => j.key.revision), [n1, n2, n3, n4]);
    assert.deepEqual(enrolledTarget(d, created.id), {
      source: "enrollment", server: "local", repository: "new-game", repositoryId: created.id, skipped: null,
      branches: [{ ...enrolledTarget(d, created.id)!.branches[0]!, branch: "main", state: "current", checkpoint: n4, enqueued: 4 }],
    });
    assert.deepEqual(d.status().capacity, { limit: 100, configured: 1, enrolled: 1, coveredByConfiguration: 0, free: 98, notEnrolled: 0, unenrolled: 0, undecided: 0, overLimit: 0, resolved: true });
    assert.deepEqual(s.warnings, []);
  });

  test("an enrollment follows the id: a renamed repository stays followed; another repository made under its name inherits nothing", async t => {
    const s = setup(t);
    const d = s.discovery({ targets: [] });
    const art = s.created("art", d);
    art.push();
    await d.runPass();
    art.name = "art-renamed";
    const [r2] = art.push();
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, art.id).map(j => j.key.revision).at(-1), r2);
    assert.equal(s.store.repositoryNameOf(jobsOf(s.store, art.id)[1]!.id), "art-renamed");

    // Deleted outside LoreHub, and another repository made under the same name.
    s.repos.splice(s.repos.indexOf(art), 1);
    const other = new FakeRepo();
    Object.assign(other, { id: ID_B, name: "art-renamed" });
    s.repos.push(other);
    other.push();
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, ID_B), [], "the new repository under the name gets no job");
    assert.deepEqual([enrolledTarget(d, art.id)!.branches[0]!.state, enrolledTarget(d, art.id)!.branches[0]!.code], ["failed", "repository_not_found"]);
    assert.equal(d.automaticReports(SERVER, ID_B), "unavailable");
  });

  test("F103: a configured name that no longer lists its repository stops covering it: the renamed repository is counted and followed as its enrollment, by id, within the limit", async t => {
    const s = setup(t);
    s.repo.push("main");
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    await d.runPass(); // the configured name resolves to ID_A
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: ID_A, repositoryName: "game" }, d.capacity()).outcome, "enrolled");
    await d.runPass();
    assert.equal(enrolledTarget(d, ID_A)!.skipped, "configured");

    s.repo.name = "game-renamed"; // nothing is listed as "game" any more
    const [r2] = s.repo.push("main");
    await d.runPass();
    const configured = d.status().targets.find(x => x.source === "configuration")!;
    assert.deepEqual([configured.repositoryId, configured.branches[0]!.code], [null, "repository_not_found"], "no coverage left");
    assert.deepEqual([enrolledTarget(d, ID_A)!.skipped, enrolledTarget(d, ID_A)!.repository], [null, "game-renamed"]);
    assert.equal(jobsOf(s.store, ID_A).at(-1)!.key.revision, r2, "followed by its enrollment, from the configured target's checkpoint");
    assert.equal(d.automaticReports(SERVER, ID_A), "on");
    const { configured: n, enrolled, coveredByConfiguration, free, overLimit } = d.status().capacity;
    assert.deepEqual({ n, enrolled, coveredByConfiguration, free, overLimit }, { n: 1, enrolled: 1, coveredByConfiguration: 0, free: 0, overLimit: 0 });

    // Another repository made under the configured name: the configured target covers it, not ID_A.
    const other = new FakeRepo();
    Object.assign(other, { id: ID_B, name: "game" });
    s.repos.push(other);
    other.push("main");
    await d.runPass();
    assert.deepEqual([d.followedByConfiguration(SERVER, ID_B), d.followedByConfiguration(SERVER, ID_A), enrolledTarget(d, ID_A)!.skipped], [true, false, null]);
  });

  test("F104: at a restart, an undecided repository waits for the configured targets' coverage instead of being refused for a slot it would not take", async t => {
    const s = setup(t);
    s.repo.push("main");
    const first = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    await first.runPass();
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: ID_A, repositoryName: "game" }, first.capacity()).outcome, "enrolled", "a duplicate of the configured target");
    const b = s.created("b", null); // created while discovery was off: no decision
    const [, b2] = b.push("main", 2);

    s.reopen();
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    assert.equal(d.capacity().resolved, false, "the configured target is not listed yet");
    // A creation completing now, before the first pass: no room unless ID_A is credited, so it waits.
    const c = s.created("c", d);
    assert.equal(s.store.discoveryEnrollment({ server: SERVER, repositoryId: c.id }), null, "deferred, not not_enrolled");
    assert.equal(d.automaticReports(SERVER, c.id), "pending");
    const [c1, c2] = c.push("main", 2);
    t.after(() => d.stop());
    d.start(); // decides nothing itself
    assert.equal(s.store.discoveryEnrollment({ server: SERVER, repositoryId: b.id }), null);
    await d.runPass();

    // Coverage known: ID_A takes no slot, so b (older) gets the free one; c is then truly at the limit.
    const state = (id: string) => { const e = s.store.discoveryEnrollment({ server: SERVER, repositoryId: id })!; return [e.state, e.decidedBy, e.firstSight]; };
    assert.deepEqual([state(b.id), state(c.id)], [["enrolled", "backlog", "head"], ["not_enrolled", "backlog", "all"]]);
    assert.deepEqual(jobsOf(s.store, b.id).map(j => j.key.revision), [b2]);
    assert.deepEqual(d.status().capacity.resolved, true);
    // Room again (the administrator unenrolls b): c is enrolled by the administrator, never automatically.
    s.store.unenrollDiscovery({ server: SERVER, repositoryId: b.id });
    await d.runPass();
    assert.equal(s.store.discoveryEnrollment({ server: SERVER, repositoryId: c.id })!.state, "not_enrolled");
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: c.id, repositoryName: "c" }, d.capacity()).outcome, "enrolled");
    void c1; void c2;
  });

  test("F104: a creation deferred while the coverage was unknown is enrolled by the next pass with all its revisions", async t => {
    const s = setup(t);
    s.repo.push("main");
    const first = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    await first.runPass();
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: ID_A, repositoryName: "game" }, first.capacity()).outcome, "enrolled");
    s.reopen();
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    const c = s.created("c", d);
    assert.equal(s.store.discoveryEnrollment({ server: SERVER, repositoryId: c.id }), null);
    const revs = c.push("main", 3);
    await d.runPass();
    const e = s.store.discoveryEnrollment({ server: SERVER, repositoryId: c.id })!;
    assert.deepEqual([e.state, e.decidedBy, e.firstSight], ["enrolled", "backlog", "all"]);
    assert.deepEqual(jobsOf(s.store, c.id).map(j => j.key.revision), revs, "created empty while discovery ran: every revision");
    assert.equal(d.automaticReports(SERVER, c.id), "on");
  });

  test("a configured target and an enrollment of one repository count once, and the configured branches win; at the limit a new repository is created but not enrolled", async t => {
    const s = setup(t);
    s.repo.push("main");
    const [dev] = s.repo.push("dev");
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["dev"] }] }, 2);
    await d.runPass(); // the configured target resolves to ID_A
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: ID_A, repositoryName: "game" }, d.capacity()).outcome, "enrolled", "free: counted as the configured target");
    const b = s.created("b", d);
    const c = s.created("c", d);
    assert.deepEqual([s.store.discoveryEnrollment({ server: SERVER, repositoryId: b.id })!.state, s.store.discoveryEnrollment({ server: SERVER, repositoryId: c.id })!.state], ["enrolled", "not_enrolled"]);
    assert.deepEqual([d.automaticReports(SERVER, ID_A), d.automaticReports(SERVER, b.id), d.automaticReports(SERVER, c.id)], ["on", "on", "at_limit"]);
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, ID_A).map(j => j.key.revision), [dev], "only the configured branch dev; the enrollment's default branch main is not followed");
    assert.equal(enrolledTarget(d, ID_A)!.skipped, "configured");
    assert.deepEqual(d.status().capacity, { limit: 2, configured: 1, enrolled: 1, coveredByConfiguration: 1, free: 0, notEnrolled: 1, unenrolled: 0, undecided: 0, overLimit: 0, resolved: true });
  });

  test("never more than the limit: enrollments that no longer fit beside the configured targets are left out, newest first, with a warning", async t => {
    const s = setup(t);
    const before = s.discovery({ targets: [] }, 2);
    const a = s.created("a", before), b = s.created("b", before);
    a.push();
    b.push();
    s.repo.push();
    // A restart with one more configured target: room for one enrollment only.
    const d = s.discovery({ targets: [{ server: "local", repository: "game", branches: ["main"] }] }, 2);
    await d.runPass();
    assert.deepEqual([jobsOf(s.store, ID_A).length, jobsOf(s.store, a.id).length, jobsOf(s.store, b.id).length], [1, 1, 0]);
    assert.equal(enrolledTarget(d, b.id)!.skipped, "over_limit");
    assert.equal(d.automaticReports(SERVER, b.id), "at_limit");
    assert.equal(d.status().capacity.overLimit, 1);
    assert.match(s.warnings.join("\n"), /exceed the shared target limit/);
  });

  test("the administrator's unenrollment takes effect at the next pass and survives a restart and the backlog; enrolling again continues from the checkpoint", async t => {
    const s = setup(t);
    const d = s.discovery({ targets: [] });
    const a = s.created("a", d);
    const [r1] = a.push();
    await d.runPass();
    s.store.unenrollDiscovery({ server: SERVER, repositoryId: a.id });
    const [r2] = a.push();
    await d.runPass();
    assert.deepEqual(jobsOf(s.store, a.id).map(j => j.key.revision), [r1]);
    assert.equal(enrolledTarget(d, a.id), undefined);
    assert.equal(d.automaticReports(SERVER, a.id), "turned_off");

    s.reopen();
    const restarted = s.discovery({ targets: [] });
    t.after(() => restarted.stop());
    restarted.start(); // decides the backlog, which leaves the administrator's decision alone
    await restarted.runPass();
    assert.deepEqual(jobsOf(s.store, a.id).map(j => j.key.revision), [r1]);
    assert.equal(s.store.enrollDiscovery({ server: SERVER, repositoryId: a.id, repositoryName: "a" }, restarted.capacity()).outcome, "enrolled");
    await restarted.runPass();
    assert.deepEqual(jobsOf(s.store, a.id).map(j => j.key.revision), [r1, r2]);
  });

  test("repositories created while discovery was off (or before migration 7) are enrolled by its first pass, head only on first sight", async t => {
    const s = setup(t);
    const a = s.created("a", null);
    const [, a2] = a.push("main", 2);
    assert.equal(s.store.discoveryEnrollment({ server: SERVER, repositoryId: a.id }), null);
    const d = s.discovery({ targets: [] });
    assert.equal(d.automaticReports(SERVER, a.id), "pending", "created through LoreHub, not decided yet");
    t.after(() => d.stop());
    d.start();
    await d.runPass();
    assert.deepEqual({ ...s.store.discoveryEnrollment({ server: SERVER, repositoryId: a.id }), decidedAt: 0 },
      { server: SERVER, repositoryId: a.id, repositoryName: "a", state: "enrolled", decidedBy: "backlog", firstSight: "head", decidedAt: 0 });
    assert.deepEqual(jobsOf(s.store, a.id).map(j => j.key.revision), [a2], "pushes from before its enrollment: head only, as for a configured target");
  });
});

test("the API runs discovery: a pushed revision becomes a queued job without an admin call, and status reports it", async t => {
  const repo = new FakeRepo();
  const [r1] = repo.push();
  const h = await harness(t, {
    discovery: config({ intervalMs: 5000 }),
    browser: opened => ({ ...repo.browser(), stats: () => opened.stats() }) as never,
  });
  await until(() => h.api.processing!.jobs.list().length === 1, "the first pass");
  assert.equal(h.api.processing!.jobs.list()[0]!.key.revision, r1);
  const [r2] = repo.push();
  await h.api.discovery!.runPass();
  assert.deepEqual(h.api.processing!.jobs.list().map(j => j.key.revision), [r1, r2]);
  const status = await h.admin.status();
  assert.equal(status.discovery.targets[0].branches[0].state, "current");
  assert.equal(status.discovery.targets[0].branches[0].checkpoint, r2);

  // A failed check is said plainly by `lorehub-admin status`, beside the JSON.
  repo.down = new BrowseError("lore_unavailable", "could not connect to the Lore server");
  await h.api.discovery!.runPass();
  const { main: adminMain } = await import("../../../cli/src/lorehub-admin.ts");
  const out: string[] = [], err: string[] = [];
  const exit = await adminMain(["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath, "status"], { env: {}, out: l => out.push(l), err: l => err.push(l), fetch });
  assert.equal(exit, 0);
  assert.match(err.join("\n"), /Discovery could not check game\/main in its last pass \(lore_unavailable\)/);
});
