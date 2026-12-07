// Stage 7a: automatic revision discovery (docs/discovery.md) against a fake Lore history, with the
// real SQLite job store on disk. Synthetic: no Lore server; live evidence is reported separately.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryPage, ResolvedBranch } from "@lorehub/api-types";
import { FakeClock, type Job } from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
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

  browser(): DiscoveryOptions["browser"] {
    const gate = () => {
      this.calls++;
      if (this.down) throw this.down;
    };
    return {
      repositories: async server => { gate(); return [{ server, id: this.id, name: "game" }]; },
      resolveBranch: async (_s, _n, branch): Promise<ResolvedBranch> => {
        gate();
        const head = this.heads.get(branch);
        if (!head) throw new BrowseError("branch_not_found", "branch not found");
        return { repositoryId: this.resolveAs ?? this.id, branch, revision: head };
      },
      history: async (_s, _n, anchor, page): Promise<HistoryPage> => {
        gate();
        const limit = page.limit ?? 30;
        const entries: string[] = [];
        for (let r: string | null = page.cursor ?? anchor; r && entries.length < limit + 1; r = this.parents.get(r) ?? null) entries.push(r);
        return {
          repositoryId: this.id, anchor, nextCursor: entries[limit] ?? null,
          revisions: entries.slice(0, limit).map(r => {
            const p = this.parents.get(r);
            return { revision: r, number: 0, parents: p ? [p] : [], message: null, timestamp: null, author: null };
          }),
        };
      },
    };
  }
}

const config = (over: Partial<DiscoveryConfig> = {}): DiscoveryConfig => ({
  intervalMs: 60_000, revisionsPerPass: 20, historyLimit: 1000, targets: [{ server: "local", repository: "game", branches: ["main"] }], ...over,
});

interface Setup { repo: FakeRepo; store: SqliteJobStore; discovery: (over?: Partial<DiscoveryConfig>) => Discovery; reopen(): void; warnings: string[]; notified: number }

function setup(t: { after(fn: () => void): void }): Setup {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-discovery-"));
  const path = join(dir, "jobs.db");
  const s: Setup = {
    repo: new FakeRepo(), store: new SqliteJobStore({ path, clock: new FakeClock(Date.UTC(2026, 0, 1)) }), warnings: [], notified: 0,
    discovery: over => new Discovery({
      config: config(over), browser: s.repo.browser(), store: s.store,
      serverKeyOf: id => (id === "local" ? SERVER : undefined), notifyClaimable: () => { s.notified++; },
      log: (level, _fields, message) => { if (level !== "info") s.warnings.push(message); },
    }),
    reopen: () => { s.store.close(); s.store = new SqliteJobStore({ path, clock: new FakeClock(Date.UTC(2026, 0, 2)) }); },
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
