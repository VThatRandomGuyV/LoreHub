/**
 * The in-memory JobStore: one transaction per method (all or nothing), the atomic claim and
 * its order, rule E on reads and writes, history, tokens returned once, start-up recovery.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeClock, InMemoryJobStore, InvalidJobKeyError, InvalidTransitionError, LEASE_MS, UnknownJobError, hashToken,
  type HostIdentity, type JobKey, type RunnerInfo, type StoreEvent,
} from "../src/index.ts";
import { DIGEST, GEN, KEY, OTHER_RUNNER, RUNNER, SEC, T0, validVerdict } from "./helpers.ts";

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
  const store = new InMemoryJobStore({ clock, random: counter() });
  return { clock, store };
}

function snapshot(store: InMemoryJobStore) {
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
    const admitted = store.apply(job.id, { kind: "result_offer", runnerId: RUNNER.id, token, digest: DIGEST, reserved: false });
    assert.equal(admitted.proceed, true);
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
    const r = store.apply(job.id, { kind: "heartbeat", runnerId: RUNNER.id, token: "forged" });
    assert.equal(r.answer?.status, 409);
    assert.equal(store.history(job.id).at(-1)!.kind, "stale_call");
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

describe("startup", () => {
  function withPublishing() {
    const { clock, store } = setup();
    const p = store.enqueue(key(1)).job;
    const claimed = store.claim(RUNNER, NO_LOCKS)!;
    store.apply(p.id, { kind: "result_commit", runnerId: RUNNER.id, token: claimed.token, digest: DIGEST, verdict: validVerdict(claimed.job) });
    const r = store.enqueue(key(2)).job;
    const running = store.claim(RUNNER, NO_LOCKS)!;
    const c = store.enqueue(key(3)).job;
    const cancelling = store.claim(OTHER_RUNNER as RunnerInfo, NO_LOCKS)!;
    store.apply(c.id, { kind: "cancel" });
    return { clock, store, p, r, c, generation: claimed.job.attempt!.generation, runningToken: running.token, cancelToken: cancelling.token };
  }

  test("R1 refuses: nothing changed, not even the running jobs", () => {
    const { store, p, generation } = withPublishing();
    const before = snapshot(store);
    const out = store.startup(new Map([[p.id, {
      report: { kind: "missing" }, lock: { kind: "record", generation, hostname: "api-host", pid: 4242 }, lockPath: "/l", temporaries: [],
    }]]), HOST);
    assert.equal(out.kind, "refused");
    assert.deepEqual(snapshot(store), before);
  });

  test("R0 and R2 committed together; old tokens get 409 or 410 afterwards", () => {
    const { clock, store, p, r, c, generation, runningToken, cancelToken } = withPublishing();
    clock.advance(SEC);
    const out = store.startup(new Map([[p.id, {
      report: { kind: "valid", generation }, lock: { kind: "record", generation, hostname: "api-host", pid: 7 }, lockPath: "/l", temporaries: [],
    }]]), HOST);
    assert.equal(out.kind, "recovered");
    assert.equal(store.get(p.id)!.state, "succeeded");
    assert.equal(store.get(r.id)!.state, "queued");
    assert.equal(store.get(r.id)!.interruptions, 1);
    assert.equal(store.get(c.id)!.state, "cancelled");
    assert.equal(store.apply(r.id, { kind: "heartbeat", runnerId: RUNNER.id, token: runningToken }).answer?.status, 409);
    assert.equal(store.apply(c.id, { kind: "heartbeat", runnerId: OTHER_RUNNER.id, token: cancelToken }).answer?.status, 410);
    if (out.kind === "recovered") assert.equal(out.steps.find(s => s.jobId === p.id)!.recovery!.actions.removeLock, true);
  });
});
