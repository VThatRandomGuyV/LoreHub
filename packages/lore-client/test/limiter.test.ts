import { test } from "node:test";
import assert from "node:assert/strict";
import { Limiter, type LimiterEvent } from "../src/limiter.ts";
import { BrowseError, OperationAbandoned } from "../src/errors.ts";

/** A task that runs until released, as a native call that cannot be cancelled would. */
function gate<T = string>() {
  let release!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const done = new Promise<T>((res, rej) => { release = res; fail = rej; });
  return { done, release, fail };
}
const tick = () => new Promise<void>(r => setImmediate(r));
const code = (e: unknown) => (e instanceof BrowseError ? e.code : String(e));

test("runs at most maxConcurrent operations; the rest wait in arrival order", async () => {
  const limiter = new Limiter({ maxConcurrent: 2, maxQueued: 5 });
  const gates = [gate(), gate(), gate(), gate()];
  const started: number[] = [];
  const results = gates.map((g, i) => limiter.run(async () => { started.push(i); return g.done; }, 10_000));
  await tick();
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(limiter.stats(), { running: 2, queued: 2, timedOutStillRunning: 0 });
  gates[1].release("b");
  await tick();
  assert.deepEqual(started, [0, 1, 2]);
  gates[0].release("a");
  await tick();
  assert.deepEqual(started, [0, 1, 2, 3]);
  gates[2].release("c");
  gates[3].release("d");
  assert.deepEqual(await Promise.all(results), ["a", "b", "c", "d"]);
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0, timedOutStillRunning: 0 });
});

test("a full queue refuses at once with busy, without waiting", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 1 });
  const g = gate();
  const running = limiter.run(() => g.done, 10_000);
  const queued = limiter.run(async () => "queued", 10_000);
  const t0 = performance.now();
  await assert.rejects(limiter.run(async () => "refused", 10_000), (e: unknown) => code(e) === "busy");
  assert.ok(performance.now() - t0 < 50);
  g.release("done");
  assert.deepEqual([await running, await queued], ["done", "queued"]);
});

test("an operation whose deadline passes while it waits is removed and never starts", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 5 });
  const g = gate();
  const running = limiter.run(() => g.done, 10_000);
  let started = false;
  await assert.rejects(limiter.run(async () => { started = true; }, 20), (e: unknown) => code(e) === "timeout");
  assert.equal(limiter.stats().queued, 0);
  g.release("x");
  await running;
  await tick();
  assert.equal(started, false);
});

test("a running operation that times out keeps its slot until it settles; its result is discarded", async () => {
  const events: LimiterEvent[] = [];
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 5 }, e => events.push(e));
  const g = gate();
  let abortedSignal = false;
  const slow = limiter.run(async op => {
    op.signal.addEventListener("abort", () => { abortedSignal = true; });
    return g.done;
  }, 20, "slow");
  let nextStarted = false;
  const next = limiter.run(async () => { nextStarted = true; return "next"; }, 10_000);

  await assert.rejects(slow, (e: unknown) => code(e) === "timeout");
  assert.equal(abortedSignal, true);
  assert.deepEqual(limiter.stats(), { running: 1, queued: 1, timedOutStillRunning: 1 });
  await tick();
  assert.equal(nextStarted, false, "the timed-out operation still holds the only slot");

  g.release("late result");
  assert.equal(await next, "next");
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0, timedOutStillRunning: 0 });
  assert.deepEqual(events.map(e => [e.type, e.label]), [["timed_out_running", "slow"], ["late_settled", "slow"]]);
});

test("after a timeout, check() throws so the operation starts no new work, and its cleanup still runs", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 1 });
  const first = gate();
  const steps: string[] = [];
  const op = limiter.run(async o => {
    o.check();
    steps.push("call 1");
    try {
      await first.done; // the native call outlives the deadline
      o.check();
      steps.push("call 2"); // never reached
    } finally {
      steps.push("cleanup");
    }
  }, 20);
  await assert.rejects(op, (e: unknown) => code(e) === "timeout");
  first.release("");
  await tick();
  await tick();
  assert.deepEqual(steps, ["call 1", "cleanup"]);
  assert.equal(limiter.stats().timedOutStillRunning, 0);
});

test("a failing operation rejects with its own error and frees its slot", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 0 });
  await assert.rejects(limiter.run(async () => { throw new Error("boom"); }, 1000), /boom/);
  await assert.rejects(limiter.run(() => { throw new Error("sync boom"); }, 1000), /sync boom/);
  assert.equal(await limiter.run(async () => "ok", 1000), "ok");
});

test("a timed-out operation that later fails is reported, not thrown", async () => {
  const events: LimiterEvent[] = [];
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 0 }, e => events.push(e));
  const g = gate();
  await assert.rejects(limiter.run(() => g.done, 10), (e: unknown) => code(e) === "timeout");
  g.fail(new OperationAbandoned());
  await tick();
  const last = events.at(-1);
  assert.ok(last?.type === "late_settled");
  assert.equal(last.ok, false);
});

test("a queued operation whose deadline has passed is not started, even before its timer fires", async () => {
  let clock = 0;
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 5, now: () => clock });
  const g = gate();
  const running = limiter.run(() => g.done, 60_000);
  let started = false;
  const queued = limiter.run(async () => { started = true; }, 1_000);
  clock = 5_000; // the deadline passed, but the real 1 s timer has not fired
  g.release("x");
  await running;
  await assert.rejects(queued, (e: unknown) => code(e) === "timeout");
  assert.equal(started, false);
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0, timedOutStillRunning: 0 });
});

test("an operation with no time left is refused without starting", async () => {
  const limiter = new Limiter({ maxConcurrent: 1, maxQueued: 1 });
  let started = false;
  await assert.rejects(limiter.run(async () => { started = true; }, 0), (e: unknown) => code(e) === "timeout");
  assert.equal(started, false);
});

test("close refuses new work, rejects queued work unstarted, and waits for running work, timed out or not", async () => {
  const limiter = new Limiter({ maxConcurrent: 2, maxQueued: 5 });
  const slow = gate();
  const other = gate();
  const timedOut = limiter.run(() => slow.done, 20);
  const running = limiter.run(() => other.done, 60_000);
  let queuedStarted = false;
  const queued = limiter.run(async () => { queuedStarted = true; }, 60_000);
  await assert.rejects(timedOut, (e: unknown) => code(e) === "timeout");

  const closing = limiter.close();
  assert.equal(limiter.close(), closing, "idempotent");
  await assert.rejects(queued, (e: unknown) => code(e) === "busy" && /shutting down/.test((e as Error).message));
  await assert.rejects(limiter.run(async () => "new", 1000), (e: unknown) => code(e) === "busy" && /shutting down/.test((e as Error).message));

  let closed = false;
  closing.then(() => { closed = true; });
  other.release("done");
  assert.equal(await running, "done");
  await tick();
  assert.equal(closed, false, "the timed-out operation's native call is still running");
  slow.release("late");
  await closing;
  assert.equal(queuedStarted, false);
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0, timedOutStillRunning: 0 });
});

test("close on an idle limiter resolves at once", async () => {
  await new Limiter({ maxConcurrent: 1, maxQueued: 0 }).close();
});
