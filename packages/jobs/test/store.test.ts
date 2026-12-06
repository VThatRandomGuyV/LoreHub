/**
 * The JobStore contract, run against the store the harness selects (the in-memory store here;
 * @lorehub/jobs-sqlite runs this file against SQLite): one transaction per method (all or nothing), the atomic claim and
 * its order, rule E on reads and writes, history, tokens returned once, start-up recovery.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeClock, InvalidJobKeyError, InvalidTransitionError, LEASE_MS, UnknownJobError, hashToken,
  type HostIdentity, type JobKey, type JobStore, type RunnerInfo, type StoreEvent,
} from "../src/index.ts";
import { DIGEST, DIGEST2, GEN, GEN2, KEY, OTHER_RUNNER, RUNNER, SEC, T0, validVerdict } from "./helpers.ts";
import { Crash, MockDisk, startUp } from "./recovery-driver.ts";
import { harness } from "./harness.ts";

const NO_LOCKS = { lockExists: () => false };
const HOST: HostIdentity = { hostname: "api-host", pid: 1000, isAlive: pid => pid === 4242 };
const key = (n: number, over: Partial<JobKey> = {}): JobKey => ({ ...KEY, revision: n.toString(16).padStart(64, "0"), ...over });

/** A deterministic random source: counts up. */
function counter() {
  let n = 0;
  return (bytes: number) => {
    const out = new Uint8Array(bytes);
    n += 1;
    out[bytes - 1] = n & 0xff;
    out[bytes - 2] = (n >> 8) & 0xff;
    return out;
  };
}

function setup() {
  const clock = new FakeClock(T0);
  const store = harness().create({ clock, random: counter() });
  return { clock, store };
}

function snapshot(store: JobStore) {
  return store.list().map(job => ({ job: structuredClone(job), history: structuredClone(store.history(job.id)), attempts: structuredClone(store.attempts(job.id)) }));
}

describe("enqueue (T1/T2)", () => {
  test("idempotent by key, whatever the state", () => {
    const { store } = setup();
    const first = store.enqueue(KEY);
    assert.equal(first.created, true);
    assert.equal(first.answer.status, 201);
    const again = store.enqueue({ ...KEY });
    assert.equal(again.created, false);
    assert.equal(again.job.id, first.job.id);
    assert.equal(again.answer.status, 200);
    store.claim(RUNNER, NO_LOCKS);
    assert.equal(store.enqueue(KEY).answer.state, "running");
    assert.equal(store.list().length, 1);
  });

  test("another baseline is another job; an invalid key is refused and stores nothing", () => {
    const { store } = setup();
    store.enqueue(KEY);
    assert.equal(store.enqueue({ ...KEY, baseline: "root" }).created, true);
    assert.throws(() => store.enqueue({ ...KEY, revision: "zz" }), InvalidJobKeyError);
    assert.equal(store.list().length, 2);
  });
});

describe("claim", () => {
  test("returns the token once; the job keeps only its hash; history and attempt records hold neither", () => {
    const { store } = setup();
    const { job } = store.enqueue(KEY);
    const claimed = store.claim(RUNNER, NO_LOCKS)!;
    assert.equal(claimed.job.state, "running");
    assert.equal(claimed.job.attempt!.tokenHash, hashToken(claimed.token));
    assert.ok(claimed.token.length >= 43, "256 bits, base64url");
    const stored = JSON.stringify([store.get(job.id), store.history(job.id), store.attempts(job.id)]);
    assert.equal(stored.includes(claimed.token), false);
    assert.equal(JSON.stringify(store.attempts(job.id)).includes(claimed.job.attempt!.tokenHash), false);
    assert.match(claimed.job.attempt!.generation, /^[0-9a-f]{32}$/);
  });

  test("order: availableAt, then creation; only due jobs in the runner's scope", () => {
    const { clock, store } = setup();
    const a = store.enqueue(key(1)).job;
    clock.advance(SEC);
    const b = store.enqueue(key(2)).job;
    const c = store.enqueue(key(3, { server: "fedcba9876543210" })).job;
    // Make a fail once: it is requeued 30 s ahead, so b comes first.
    const ca = store.claim(RUNNER, NO_LOCKS)!;
    assert.equal(ca.job.id, a.id);
    store.apply(a.id, { kind: "failure", runnerId: RUNNER.id, token: ca.token, code: "lore_error" });
    assert.equal(store.claim(RUNNER, NO_LOCKS)!.job.id, b.id);
    assert.equal(store.claim(RUNNER, NO_LOCKS), null, "a is not due, c is out of scope");
    clock.advance(30 * SEC);
    assert.equal(store.claim(RUNNER, NO_LOCKS)!.job.id, a.id);
    assert.equal(store.claim({ ...RUNNER, servers: ["fedcba9876543210"] }, NO_LOCKS)!.job.id, c.id);
  });

  test("order: an earlier availableAt goes first even when its job was created later; equal times by creation", () => {
    const { clock, store } = setup();
    const a = store.enqueue(key(1)).job;
    const ca = store.claim(RUNNER, NO_LOCKS)!;
    clock.advance(5 * SEC);
    store.apply(a.id, { kind: "failure", runnerId: RUNNER.id, token: ca.token, code: "lore_error" }); // a: availableAt T0 + 35 s
    clock.advance(5 * SEC);
    const b = store.enqueue(key(2)).job; // b: availableAt T0 + 10 s
    const c = store.enqueue(key(3)).job; // c: availableAt T0 + 10 s, created after b
    clock.set(T0 + 40 * SEC);
    assert.deepEqual([1, 2, 3].map(() => store.claim(RUNNER, NO_LOCKS)!.job.id), [b.id, c.id, a.id]);
  });

  test("T15: a job whose key lock exists is deferred, and the claim moves on to the next", () => {
    const { store } = setup();
    const a = store.enqueue(key(1)).job;
    const b = store.enqueue(key(2)).job;
    const asked: string[] = [];
    const claimed = store.claim(RUNNER, { lockExists: k => { asked.push(k.revision); return k.revision === a.key.revision; } })!;
    assert.equal(claimed.job.id, b.id);
    assert.deepEqual(asked, [a.key.revision, b.key.revision]);
    const deferred = store.get(a.id)!;
    assert.equal(deferred.state, "queued");
    assert.equal(deferred.deferrals, 1);
    assert.equal(deferred.claims, 0);
    assert.equal(deferred.availableAt, T0 + 30 * SEC);
    assert.deepEqual(store.history(a.id).map(h => h.row), ["T1", "T15"]);
  });

  test("lockExists is asked only for jobs this runner could claim now", () => {
    const { store } = setup();
    store.enqueue(key(1, { server: "fedcba9876543210" }));
    const asked: JobKey[] = [];
    assert.equal(store.claim(RUNNER, { lockExists: k => { asked.push(k); return false; } }), null);
    assert.deepEqual(asked, []);
  });

  test("rule E for every running job first: an expired lease is recorded by the claim", () => {
    const { clock, store } = setup();
    const a = store.enqueue(key(1)).job;
    store.claim(RUNNER, NO_LOCKS);
    clock.advance(LEASE_MS + 5 * SEC);
    assert.equal(store.claim(OTHER_RUNNER, NO_LOCKS), null, "a was lost and is in its backoff");
    const h = store.history(a.id).at(-1)!;
    assert.equal(h.row, "T9");
    assert.equal(h.at, T0 + LEASE_MS);
  });

  test("atomic: a failing lockExists commits nothing (no deferral, no rule E write)", () => {
    const { clock, store } = setup();
    store.enqueue(key(1));
    store.claim(RUNNER, NO_LOCKS);
    store.enqueue(key(2));
    store.enqueue(key(3));
    clock.advance(LEASE_MS);
    const before = snapshot(store);
    let calls = 0;
    assert.throws(() => store.claim(RUNNER, { lockExists: () => { calls += 1; if (calls === 2) throw new Error("disk"); return true; } }), /disk/);
    assert.deepEqual(snapshot(store), before);
  });
});

describe("apply", () => {
  test("a whole cycle: history rows in order; attempt records", () => {
    const { clock, store } = setup();
    const { job } = store.enqueue(KEY);
    const { token, job: running } = store.claim(RUNNER, NO_LOCKS)!;
    clock.advance(15 * SEC);
    assert.equal(store.apply(job.id, { kind: "heartbeat", runnerId: RUNNER.id, token }).row, "T4");
    const admitted = store.admitResult(job.id, { runnerId: RUNNER.id, token, digest: DIGEST, reserved: false });
    assert.equal(admitted.proceed, true);
    assert.equal(store.history(job.id).length, 3, "admission writes no history");
    clock.advance(SEC);
    assert.equal(store.apply(job.id, { kind: "result_commit", runnerId: RUNNER.id, token, digest: DIGEST, verdict: validVerdict(running) }).answer?.status, 202);
    store.apply(job.id, { kind: "published", generation: running.attempt!.generation });
    assert.equal(store.get(job.id)!.state, "succeeded");
    assert.deepEqual(store.history(job.id).map(h => [h.row, h.from, h.to]), [
      ["T1", null, "queued"], ["T3", "queued", "running"], ["T4", "running", "running"], ["T6", "running", "publishing"], ["T11", "publishing", "succeeded"],
    ]);
    const [attempt] = store.attempts(job.id);
    assert.equal(attempt.outcome, "succeeded");
    assert.equal(attempt.resultDigest, DIGEST);
    assert.equal(attempt.runnerId, RUNNER.id);
  });

  test("an invalid transition throws and commits nothing", () => {
    const { store } = setup();
    const { job } = store.enqueue(KEY);
    const before = snapshot(store);
    assert.throws(() => store.apply(job.id, { kind: "published", generation: GEN }), InvalidTransitionError);
    assert.deepEqual(snapshot(store), before);
  });

  test("unknown ids and events with their own methods are refused", () => {
    const { store } = setup();
    const { job } = store.enqueue(KEY);
    assert.throws(() => store.apply("nope", { kind: "cancel" }), UnknownJobError);
    for (const kind of ["enqueue", "claim", "restart"]) {
      assert.throws(() => store.apply(job.id, { kind } as unknown as StoreEvent), TypeError);
    }
  });

  test("a stale call is recorded without changing the job", () => {
    const { store } = setup();
    const { job } = store.enqueue(KEY);
    store.claim(RUNNER, NO_LOCKS);
    const r = store.apply(job.id, { kind: "heartbeat", runnerId: OTHER_RUNNER.id, token: "forged" });
    assert.equal(r.answer?.status, 409);
    const h = store.history(job.id).at(-1)!;
    assert.equal(h.kind, "stale_call");
    assert.deepEqual([h.callerRunnerId, h.attemptId, h.runnerId], [OTHER_RUNNER.id, null, null], "F045: the caller, not the current attempt");
    assert.equal(JSON.stringify(store.history(job.id)).includes("forged"), false);
    assert.equal(store.get(job.id)!.state, "running");
  });

  test("returned jobs are frozen", () => {
    const { store } = setup();
    const { job } = store.enqueue(KEY);
    assert.throws(() => { (store.get(job.id) as { state: string }).state = "failed"; }, TypeError);
    assert.throws(() => { (store.get(job.id)!.key as { server: string }).server = "x"; }, TypeError);
  });
});

describe("rule E on reads and in the sweep", () => {
  test("a read shows the expiry without writing it; the sweep writes it, dated at the expiry", () => {
    const { clock, store } = setup();
    const { job } = store.enqueue(KEY);
    store.claim(RUNNER, NO_LOCKS);
    clock.advance(LEASE_MS + 40 * SEC);
    assert.equal(store.get(job.id)!.state, "queued");
    assert.equal(store.list()[0].code, "lost");
    assert.deepEqual(store.history(job.id).map(h => h.row), ["T1", "T3"], "reads write nothing");
    assert.equal(store.sweep(), 1);
    assert.equal(store.sweep(), 0);
    const h = store.history(job.id).at(-1)!;
    assert.deepEqual([h.row, h.at], ["T9", T0 + LEASE_MS]);
  });
});

describe("findByReportKey (stage 5: the page's status)", () => {
  const reportKey = (k: JobKey) => ({ server: k.server, repositoryId: k.repositoryId, revision: k.revision, processorVersion: k.processorVersion });

  test("the job of a report key, whatever its baseline; null when there is none", () => {
    const { store } = setup();
    assert.equal(store.findByReportKey(reportKey(KEY)), null);
    const { job } = store.enqueue(KEY);
    store.enqueue(key(2));
    assert.equal(store.findByReportKey(reportKey(KEY))!.id, job.id);
    assert.equal(store.findByReportKey({ ...reportKey(KEY), processorVersion: "2" }), null);
    assert.equal(store.findByReportKey({ ...reportKey(KEY), repositoryId: "f".repeat(32) }), null);
    // Extra fields (a baseline) are ignored: it is a report key.
    assert.equal(store.findByReportKey({ ...KEY, baseline: "root" } as JobKey)!.id, job.id);
  });

  test("applies rule E to what it returns and writes nothing", () => {
    const { clock, store } = setup();
    const { job } = store.enqueue(KEY);
    store.claim(RUNNER, NO_LOCKS);
    assert.equal(store.findByReportKey(reportKey(KEY))!.state, "running");
    clock.advance(LEASE_MS + SEC);
    const seen = store.findByReportKey(reportKey(KEY))!;
    assert.deepEqual([seen.state, seen.code, seen.failures], ["queued", "lost", 1]);
    assert.deepEqual(store.history(job.id).map(h => h.row), ["T1", "T3"], "reads write nothing");
    assert.ok(Object.isFrozen(seen));
  });

  test("of two baselines of one report key, the most recently updated job", () => {
    const { clock, store } = setup();
    const first = store.enqueue(KEY).job;
    clock.advance(SEC);
    const second = store.enqueue({ ...KEY, baseline: "root" }).job;
    assert.equal(store.findByReportKey(reportKey(KEY))!.id, second.id);
    clock.advance(SEC);
    store.apply(first.id, { kind: "cancel" });
    assert.equal(store.findByReportKey(reportKey(KEY))!.id, first.id);
  });

  test("an invalid report key is refused", () => {
    const { store } = setup();
    assert.throws(() => store.findByReportKey({ ...reportKey(KEY), revision: "zz" }), InvalidJobKeyError);
    assert.throws(() => store.findByReportKey(null as never), InvalidJobKeyError);
  });
});

describe("I3: result admission is read-only", () => {
  test("admission commits nothing: valid, reserved, cancel-requested, expired, stale, publishing", () => {
    const { clock, store } = setup();
    const { job } = store.enqueue(KEY);
    const { token } = store.claim(RUNNER, NO_LOCKS)!;
    const request = (over: Partial<{ token: string; runnerId: string; digest: string; reserved: boolean }> = {}) =>
      ({ runnerId: RUNNER.id, token, digest: DIGEST, reserved: false, ...over });
    const check = (expected: { proceed: boolean; status?: number; code?: string }, over = {}) => {
      const before = snapshot(store);
      const a = store.admitResult(job.id, request(over));
      assert.deepEqual(snapshot(store), before, "admission wrote nothing");
      assert.equal(a.proceed, expected.proceed);
      assert.equal(a.answer?.status, expected.status);
      assert.equal(a.answer?.code, expected.code);
    };
    check({ proceed: true });
    check({ proceed: false, status: 409, code: "result_in_progress" }, { reserved: true });
    check({ proceed: false, status: 409, code: "stale" }, { token: "forged", runnerId: OTHER_RUNNER.id });
    store.apply(job.id, { kind: "cancel" });
    check({ proceed: false, status: 410, code: "cancelled" });
    assert.equal(store.get(job.id)!.state, "running", "no T5 without the commit transaction");
    clock.advance(LEASE_MS);
    // Expired with a cancel requested: rule E projects T8 (the attempt ended cancelled), not written.
    check({ proceed: false, status: 410, code: "cancelled" });
    assert.deepEqual(store.history(job.id).map(h => h.row), ["T1", "T3", "T20"], "rule E was projected, not written");
    assert.equal(store.sweep(), 1);
    assert.equal(store.history(job.id).at(-1)!.row, "T8");
    // Publishing: the same answers from admission as from a commit would give, nothing written.
    const { store: s2 } = setup();
    const j2 = s2.enqueue(KEY).job;
    const c2 = s2.claim(RUNNER, NO_LOCKS)!;
    s2.apply(j2.id, { kind: "result_commit", runnerId: RUNNER.id, token: c2.token, digest: DIGEST, verdict: validVerdict(c2.job) });
    const before = snapshot(s2);
    assert.equal(s2.admitResult(j2.id, { runnerId: RUNNER.id, token: c2.token, digest: DIGEST, reserved: false }).answer?.status, 202);
    assert.equal(s2.admitResult(j2.id, { runnerId: RUNNER.id, token: c2.token, digest: DIGEST2, reserved: false }).answer?.code, "digest_conflict");
    assert.deepEqual(snapshot(s2), before);
  });
});

describe("startup (F044: R0 committed; R2 planned, acted on, then committed per job)", () => {
  const LOCK = (generation: string, pid = 7) => ({ kind: "record" as const, generation, hostname: "api-host", pid });
  const OTHER_GEN = "f".repeat(32);

  /** Two publishing jobs (p: no report, lock and temporary G; q: report G and lock G), one running, one cancel-requested. */
  function withPublishing() {
    const { clock, store } = setup();
    const publish = (n: number) => {
      const job = store.enqueue(key(n)).job;
      const claimed = store.claim(RUNNER, NO_LOCKS)!;
      store.apply(job.id, { kind: "result_commit", runnerId: RUNNER.id, token: claimed.token, digest: DIGEST, verdict: validVerdict(claimed.job) });
      return { job, generation: claimed.job.attempt!.generation };
    };
    const p = publish(1);
    const r = store.enqueue(key(2)).job;
    const running = store.claim(RUNNER, NO_LOCKS)!;
    const c = store.enqueue(key(3)).job;
    const cancelling = store.claim(OTHER_RUNNER as RunnerInfo, NO_LOCKS)!;
    store.apply(c.id, { kind: "cancel" });
    const q = publish(4);
    const disks = new Map([
      [p.job.id, new MockDisk({ report: { kind: "missing" }, lock: LOCK(p.generation), temporaries: [p.generation, OTHER_GEN], lockPath: "/p.lock" })],
      [q.job.id, new MockDisk({ report: { kind: "valid", generation: q.generation }, lock: LOCK(q.generation), temporaries: [OTHER_GEN], lockPath: "/q.lock" })],
    ]);
    return { clock, store, disks, p: p.job, q: q.job, r, c, gp: p.generation, gq: q.generation, runningToken: running.token, cancelToken: cancelling.token };
  }
  const disksOf = (disks: Map<string, MockDisk>) => [...disks.values()].map(d => d.snapshot());

  /** The no-crash run: the state every interrupted start must converge to. */
  function baseline() {
    const f = withPublishing();
    const out = startUp(f.store, f.disks, HOST);
    assert.equal(out.kind, "started");
    return { f, out, store: snapshot(f.store), disks: disksOf(f.disks), steps: out.kind === "started" ? out.steps : [] };
  }

  /** Files of generation G go in order (temporary G, then lock G); nothing of another generation is ever removed. */
  function assertOwnership(f: ReturnType<typeof withPublishing>) {
    const [dp, dq] = [f.disks.get(f.p.id)!, f.disks.get(f.q.id)!];
    if (dp.lock.kind === "missing") assert.equal(dp.temporaries.includes(f.gp), false, "lock G removed before temporary G");
    assert.ok(dp.temporaries.includes(OTHER_GEN) && dq.temporaries.includes(OTHER_GEN), "another generation's file removed");
    for (const name of [...dp.removed, ...dq.removed]) assert.ok(name.endsWith(f.gp) || name.endsWith(f.gq), name);
  }

  test("R1 refuses: nothing changed, not even the running jobs", () => {
    const { store, disks, p, gp } = withPublishing();
    disks.get(p.id)!.lock = LOCK(gp, 4242);
    const before = snapshot(store);
    assert.equal(startUp(store, disks, HOST).kind, "refused");
    assert.deepEqual(snapshot(store), before);
    assert.deepEqual(disks.get(p.id)!.removed, []);
  });

  test("beginStartup commits R0 only: running jobs are ended, publishing jobs stay publishing with their plans", () => {
    const { clock, store, disks, p, q, r, c, gp, runningToken, cancelToken } = withPublishing();
    clock.advance(SEC);
    const before = snapshot(store).filter(s => s.job.state === "publishing");
    const out = store.beginStartup(new Map([[p.id, disks.get(p.id)!.observe()], [q.id, disks.get(q.id)!.observe()]]), HOST);
    assert.equal(out.kind, "started");
    if (out.kind !== "started") return;
    assert.deepEqual(out.r0.map(s => [s.jobId, s.transition.row]), [[r.id, "T16"], [c.id, "R0.cancelled"]]);
    assert.deepEqual(snapshot(store).filter(s => s.job.state === "publishing"), before, "R2 committed nothing");
    assert.deepEqual(out.recoveries.map(plan => plan.jobId), [p.id, q.id]);
    assert.deepEqual(out.recoveries[0].decision.actions.map(a => a.kind), ["remove_temporary", "remove_lock"]);
    assert.equal(out.recoveries[0].generation, gp);
    assert.equal(store.get(r.id)!.interruptions, 1);
    assert.equal(store.apply(r.id, { kind: "heartbeat", runnerId: RUNNER.id, token: runningToken }).answer?.status, 409);
    assert.equal(store.apply(c.id, { kind: "heartbeat", runnerId: OTHER_RUNNER.id, token: cancelToken }).answer?.status, 410);
    // Completing without the actions commits nothing (fail closed); with them, the event.
    assert.deepEqual(store.completeRecovery(out.recoveries[0], [], out.recoveries[0].decision.barrier), { kind: "incomplete" });
    assert.equal(store.get(p.id)!.state, "publishing");
    const done = store.completeRecovery(out.recoveries[0], out.recoveries[0].decision.actions, out.recoveries[0].decision.barrier);
    assert.equal(done.kind, "committed");
    assert.equal(store.get(p.id)!.state, "queued");
    assert.deepEqual(store.completeRecovery(out.recoveries[0], out.recoveries[0].decision.actions, out.recoveries[0].decision.barrier), { kind: "stale" }, "a second completion is fenced off");
    assert.equal(store.get(p.id)!.interruptions, 1);
  });

  test("a full start: p interrupted, q succeeded; only G's files removed, temporary before lock", () => {
    const { f, out } = baseline();
    assert.equal(out.kind === "started" && out.completions.every(c => c.kind === "committed"), true);
    assert.equal(f.store.get(f.p.id)!.state, "queued");
    assert.equal(f.store.get(f.p.id)!.interruptions, 1);
    assert.equal(f.store.get(f.q.id)!.state, "succeeded");
    assert.deepEqual(f.disks.get(f.p.id)!.removed, [`tmp-${f.gp}`, `lock-${f.gp}`]);
    assert.deepEqual(f.disks.get(f.q.id)!.removed, [`lock-${f.gq}`]);
    assertOwnership(f);
  });

  test("a crash at any step: every job not yet completed stays publishing; the next start converges to the same state", () => {
    const base = baseline();
    assert.ok(base.steps.length >= 5, base.steps.join());
    for (let n = 0; n < base.steps.length; n++) {
      const f = withPublishing();
      assert.throws(() => startUp(f.store, f.disks, HOST, { crashAt: n }), Crash);
      const completedBefore = base.steps.slice(0, n).filter(s => s.startsWith("complete:")).map(s => s.slice(9));
      for (const id of [f.p.id, f.q.id]) {
        assert.equal(f.store.get(id)!.state === "publishing", !completedBefore.includes(id), `crash at ${base.steps[n]}: job ${id}`);
      }
      assertOwnership(f);
      assert.equal(startUp(f.store, f.disks, HOST).kind, "started", `rerun after a crash at ${base.steps[n]}`);
      assert.deepEqual(snapshot(f.store), base.store, `converges after a crash at ${base.steps[n]}`);
      assert.deepEqual(disksOf(f.disks), base.disks);
      assertOwnership(f);
    }
  });

  test("a crash during recovery itself (a second crash in the rerun) still converges", () => {
    const base = baseline();
    for (let n = 0; n < base.steps.length; n++) {
      for (let m = 0; m < base.steps.length; m++) {
        const f = withPublishing();
        assert.throws(() => startUp(f.store, f.disks, HOST, { crashAt: n }), Crash);
        try { startUp(f.store, f.disks, HOST, { crashAt: m }); } catch (error) { if (!(error instanceof Crash)) throw error; }
        assertOwnership(f);
        assert.equal(startUp(f.store, f.disks, HOST).kind, "started");
        assert.deepEqual(snapshot(f.store), base.store, `crash at ${n}, then ${m}`);
        assert.deepEqual(disksOf(f.disks), base.disks);
      }
    }
  });

  test("a failed removal stops the start and commits nothing for that job (fail closed); the next start converges", () => {
    const base = baseline();
    const removals = base.steps.flatMap((s, i) => s.startsWith("act:") ? [i] : []);
    assert.equal(removals.length, 3);
    for (const n of removals) {
      const f = withPublishing();
      const out = startUp(f.store, f.disks, HOST, { failAt: n });
      assert.equal(out.kind, "stopped");
      if (out.kind === "stopped") assert.deepEqual(out.completions.at(-1), { kind: "incomplete" });
      const failedJob = base.steps[n].split(":")[1];
      assert.equal(f.store.get(failedJob)!.state, "publishing", base.steps[n]);
      assertOwnership(f);
      assert.equal(startUp(f.store, f.disks, HOST).kind, "started");
      assert.deepEqual(snapshot(f.store), base.store, `after a failure at ${base.steps[n]}`);
    }
  });

  test("F053: a failed directory sync stops the start and commits nothing, also when the next plan has no removal left; the first successful sync completes", () => {
    const base = baseline();
    const syncs = base.steps.flatMap((s, i) => s.startsWith("sync:") ? [i] : []);
    assert.deepEqual(syncs.map(i => base.steps[i].split(":").slice(2).join()), ["key", "locks", "locks"], "p: key then locks; q (published): locks only");
    for (const n of syncs) {
      const f = withPublishing();
      const out = startUp(f.store, f.disks, HOST, { failAt: n });
      assert.equal(out.kind, "stopped", base.steps[n]);
      const failedJob = base.steps[n].split(":")[1];
      assert.equal(f.store.get(failedJob)!.state, "publishing", base.steps[n]);
      assertOwnership(f);
      assert.equal(startUp(f.store, f.disks, HOST).kind, "started");
      assert.deepEqual(snapshot(f.store), base.store, `after a failed sync at ${base.steps[n]}`);
      assert.deepEqual(disksOf(f.disks), base.disks);
    }
    for (const which of ["p", "q"] as const) {
      const f = withPublishing();
      const id = f[which].id, disk = f.disks.get(id)!;
      // The first start removes G's files, then the sync fails: the removals are not durable.
      assert.equal(startUp(f.store, f.disks, HOST, { failSyncsOf: id }).kind, "stopped");
      assert.equal(f.store.get(id)!.state, "publishing");
      assert.ok(disk.unsynced.size > 0);
      const removed = [...disk.removed];
      // Fresh plans now see the files missing: no removal is planned, but the barrier is.
      const plan = f.store.beginStartup(new Map([[f.p.id, f.disks.get(f.p.id)!.observe()], [f.q.id, f.disks.get(f.q.id)!.observe()]]), HOST);
      assert.equal(plan.kind, "started");
      if (plan.kind !== "started") return;
      const mine = plan.recoveries.find(r => r.jobId === id)!;
      assert.deepEqual([mine.decision.actions, mine.decision.barrier], [[], which === "p" ? ["key", "locks"] : ["locks"]]);
      assert.deepEqual(f.store.completeRecovery(mine, [], []), { kind: "incomplete" }, "no removal left, nothing synced: not completed");
      for (let again = 0; again < 2; again++) {
        assert.equal(startUp(f.store, f.disks, HOST, { failSyncsOf: id }).kind, "stopped", `repeated sync failure ${again}`);
        assert.equal(f.store.get(id)!.state, "publishing");
      }
      assert.deepEqual(disk.removed, removed, "nothing else removed meanwhile");
      assert.equal(startUp(f.store, f.disks, HOST).kind, "started");
      assert.deepEqual([f.store.get(id)!.state, disk.unsynced.size], [which === "p" ? "queued" : "succeeded", 0]);
      assert.equal(f.store.get(id)!.interruptions, which === "p" ? 1 : 0);
      assertOwnership(f);
    }
  });

  test("a lock that no longer names G when it is removed: the removal fails closed, the job stays publishing", () => {
    const f = withPublishing();
    const out = f.store.beginStartup(new Map([[f.p.id, f.disks.get(f.p.id)!.observe()], [f.q.id, f.disks.get(f.q.id)!.observe()]]), HOST);
    assert.equal(out.kind, "started");
    if (out.kind !== "started") return;
    const disk = f.disks.get(f.p.id)!;
    disk.lock = LOCK(GEN2);
    const [temp, lock] = out.recoveries[0].decision.actions;
    disk.perform(temp);
    assert.throws(() => disk.perform(lock));
    assert.deepEqual(f.store.completeRecovery(out.recoveries[0], [temp], out.recoveries[0].decision.barrier), { kind: "incomplete" });
    assert.equal(f.store.get(f.p.id)!.state, "publishing");
    assert.deepEqual(disk.lock, LOCK(GEN2), "another generation's lock is never removed");
  });
});
