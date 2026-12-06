// F058 and F059 (PR #23 review): every call and wait of an attempt belongs to it, and the
// attempt's wall clock is a hard deadline over all of it. The real runner and the stage 1 fake
// worker against a scripted fake API; a clock the test can move models a timer that fires late.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { SERVER_KEYS } from "../../api/test/processing/harness.ts";
import { Attempt, parseClaim } from "../src/runner.ts";
import { FakeApi, alive, fakeClaim, startRunner, tempDir, until, writeRunnerFiles, type FakeAnswer } from "./helpers.ts";

const TOKEN = "f".repeat(64);
const IDLE: FakeAnswer = { status: 204, delayMs: 200 };
const OK_HEARTBEAT: FakeAnswer = { status: 200, body: { state: "running", leaseExpiresAt: 0 } };
const NEVER = new Promise<void>(() => {});

/** A claim of job 7 whose wall clock is `wallClockMs`. */
function claim(wallClockMs = 600_000): FakeAnswer {
  const body = fakeClaim(SERVER_KEYS.local) as { job: { limits: { wallClockMs: number } } };
  body.job.limits.wallClockMs = wallClockMs;
  return { status: 200, body };
}

async function setup(t: { after(fn: () => unknown): void }, script: Partial<FakeApi["script"]>, options: Parameters<typeof startRunner>[4] = {}, worker = "plain") {
  const api = new FakeApi();
  Object.assign(api.script, { claim: [claim(), IDLE], heartbeat: [OK_HEARTBEAT], failure: [{ status: 200, body: { state: "queued" } }] }, script);
  await api.listen();
  t.after(() => api.close());
  const dir = tempDir(t);
  const r = await startRunner(t, writeRunnerFiles(dir, api.url, TOKEN), api.url, TOKEN, { workerEnv: { LOREHUB_FAKE_WORKER: worker }, heartbeatMs: 100, ...options });
  return { api, r };
}

const ms = (a: number, b: number) => Math.round(b - a);
/**
 * Calls the fake API received after `at`. It runs in the runner's process and stamps a call when it
 * has read the request, so a call sent just before `at` can be stamped a little after it under load:
 * compare with RECEIPT_LAG_MS added.
 */
const after = (api: FakeApi, kind: string, at: number) => api.callsOf(kind).filter(c => c.at > at);
const RECEIPT_LAG_MS = 250;
/**
 * Calls of these kinds that arrive after the attempt has ended: receipts get `settleMs` to land,
 * then a second is watched. A runner that kept heartbeating (every 100 ms here) would show ~10.
 */
async function laterCalls(api: FakeApi, kinds: string[], settleMs = 300, watchMs = 1000): Promise<number[]> {
  await new Promise(res => setTimeout(res, settleMs));
  const before = kinds.map(k => api.callsOf(k).length);
  await new Promise(res => setTimeout(res, watchMs));
  return kinds.map((k, i) => api.callsOf(k).length - before[i]!);
}
/** The time the fake API received the attempt's claim (the runner sent it a moment earlier). */
const claimedAt = (api: FakeApi) => api.callsOf("claim")[0]!.at;

for (const [status, body, what] of [[410, { code: "cancelled" }, "410 (cancelled)"], [409, { code: "stale" }, "409 stale"]] as const) {
  test(`F058: a failure answered 503 waits out Retry-After; a heartbeat answered ${what} meanwhile ends the wait at once and nothing more is sent`, async t => {
    const { api, r } = await setup(t, {
      failure: [{ status: 503, body: { code: "busy" }, headers: { "retry-after": "5" } }],
      // Heartbeats renew until the failure has been answered, then end the attempt.
      heartbeat: [() => (api.callsOf("failure").length ? { status, body } : OK_HEARTBEAT)],
    }, {}, "fail");
    const ended = await r.event("ended", undefined, 15_000);
    const firstFailure = api.callsOf("failure")[0]!.at;
    assert.equal(ended.outcome, "discarded", ended.reason);
    assert.equal(api.callsOf("failure").length, 1, "the failure is not sent again for an ended attempt");
    // The next claim is not held back by the 5 s Retry-After of a call that no longer matters.
    await until(() => api.callsOf("claim").length >= 2, "the next claim", 4000);
    assert.ok(ms(firstFailure, api.callsOf("claim")[1]!.at) < 3000, `next claim ${ms(firstFailure, api.callsOf("claim")[1]!.at)} ms after the failure`);
    assert.deepEqual(await laterCalls(api, ["failure", "heartbeat"]), [0, 0], "nothing more for the ended attempt");
    assert.equal(api.callsOf("result").length, 0);
  });
}

test("F058: a failure call in flight when the runner's lease ends is aborted at the lease's end; no call follows it", async t => {
  const busy: FakeAnswer = { status: 503, body: { code: "busy" } };
  const { api, r } = await setup(t, {
    // Renewed until the failure is sent (however long the worker takes), never afterwards.
    heartbeat: [() => (api.callsOf("failure").length ? busy : OK_HEARTBEAT)],
    failure: [{ status: 200, hold: NEVER }],
  }, { leaseMs: 2500, callTimeoutMs: 10_000 }, "fail");
  const ended = await r.event("ended", undefined, 30_000);
  const endedAt = performance.now();
  assert.equal(api.callsOf("failure").length, 1);
  const failureAt = api.callsOf("failure")[0]!.at;
  assert.equal(ended.outcome, "discarded", ended.reason);
  assert.ok(ms(failureAt, endedAt) < 2500 + 1500, `the attempt ended ${ms(failureAt, endedAt)} ms after the failure was sent: at the lease's end, not the call's 10 s timeout`);
  assert.deepEqual(await laterCalls(api, ["failure", "heartbeat"]), [0, 0], "nothing more for the ended attempt");
});

test("F058 (unit): a 200 that arrives after the lease ended never revives it, even when its own renewal would still lie ahead; nor one at or past the wall clock", async () => {
  let now = 0;
  const job = parseClaim(fakeClaim(SERVER_KEYS.local))!;
  // Lease 1000 ms from the claim at 0. A heartbeat sent at 900 would renew to 1900.
  const late = new Attempt({ ...job, wallClockMs: 600_000 }, 0, 1000, () => now);
  now = 1100; // past the lease; the watchdog's timer (1 s of real time) has not fired
  assert.equal(late.renew(900, 1000), false, "not revived");
  assert.deepEqual([late.signal.aborted, late.reason, late.leaseValidUntil], [true, "lease", 1000]);
  await late.end();

  const inTime = new Attempt({ ...job, wallClockMs: 600_000 }, 0, 1000, () => now);
  now = 950;
  assert.equal(inTime.renew(900, 1000), true);
  assert.equal(inTime.leaseValidUntil, 1900);
  await inTime.end();

  // The wall clock: 2000 ms from the claim. Before it a renewal counts; at it, none does.
  now = 0;
  const clock = new Attempt({ ...job, wallClockMs: 2000 }, 0, 1000, () => now);
  now = 900;
  assert.equal(clock.renew(800, 1000), true);
  now = 1700;
  assert.equal(clock.renew(1600, 1000), true);
  now = 2000;
  assert.equal(clock.renew(1900, 1000), false, "no renewal at or past the deadline");
  assert.equal(clock.leaseValidUntil, 2600, "the lease is what the last renewal before the deadline gave");
  assert.deepEqual([clock.pastDeadline(), clock.workSignal.aborted, clock.resultSignal.aborted, clock.failureSignal.aborted, clock.signal.aborted], [true, true, true, false, false],
    "the wall clock ends the worker and the result, not the failure report (bounded by the lease)");
  assert.equal(clock.leaseValid(), true);
  now = 2600;
  assert.equal(clock.leaseValid(), false);
  await clock.end();

  // `publishing` ends result and failure waits; not the attempt itself.
  now = 0;
  const published = new Attempt(job, 0, 1000, () => now);
  published.markPublishing();
  assert.deepEqual([published.resultSignal.aborted, published.failureSignal.aborted, published.workSignal.aborted, published.renew(0, 1000)], [true, true, false, false]);
  await published.end();
});

test("F058: a 200 heartbeat that arrives far past the runner's lease (the clock moved while it was in flight) ends the attempt; its worker is killed", async t => {
  let offset = 0;
  const { api, r } = await setup(t, {
    heartbeat: [
      OK_HEARTBEAT,
      // While this heartbeat is in flight the runner's clock passes the lease: the watchdog's
      // timer has not fired (real time hardly moved), as when timers run late.
      () => { offset += 120_000; return { ...OK_HEARTBEAT, delayMs: 50 }; },
      OK_HEARTBEAT,
    ],
  }, { now: () => performance.now() + offset }, "hang");
  const worker = await r.event("worker");
  const ended = await r.event("ended", undefined, 15_000);
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /lease could not be renewed/);
  assert.equal(alive(worker.pid), false, "the worker was killed");
  assert.equal(api.callsOf("heartbeat").length, 2, "no heartbeat after the late answer");
  assert.deepEqual([api.callsOf("result").length, api.callsOf("failure").length], [0, 0]);
  assert.deepEqual(readdirSync(r.config.workRoot), ["runner.lock"]);
});

test("F058: a 200 heartbeat answered after the lease's end by a slow API (the watchdog fired first) is aborted, not acted on", async t => {
  const { api, r } = await setup(t, { heartbeat: [OK_HEARTBEAT, { ...OK_HEARTBEAT, delayMs: 4000 }] }, { leaseMs: 1500, heartbeatMs: 300 }, "hang");
  const ended = await r.event("ended", undefined, 15_000);
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /lease could not be renewed/);
  assert.deepEqual(await laterCalls(api, ["heartbeat"], 300, 3500), [0], "the slow answer (4 s) is not followed by another heartbeat");
  assert.equal(r.events.filter(e => e.kind === "heartbeat").length, 1, "only the first heartbeat's answer was acted on");
});

test("F059: the wall clock ends a worker that still runs: it is killed, `timeout` is reported once, and no heartbeat follows the deadline", async t => {
  const { api, r } = await setup(t, { claim: [claim(2000), IDLE] }, {}, "hang");
  const worker = await r.event("worker");
  const ended = await r.event("ended", undefined, 20_000);
  const deadline = claimedAt(api) + 2000;
  assert.equal(ended.outcome, "failed", ended.reason);
  assert.match(ended.reason, /^timeout/);
  assert.equal(alive(worker.pid), false, "no worker survives the deadline");
  const failures = api.callsOf("failure");
  assert.equal(failures.length, 1);
  assert.equal(JSON.parse(failures[0]!.body.toString()).code, "timeout");
  assert.ok(api.callsOf("heartbeat").length >= 5, "heartbeats renewed the lease until the deadline");
  assert.equal(after(api, "heartbeat", deadline + RECEIPT_LAG_MS).length, 0, "no heartbeat (no renewal) after the deadline");
  assert.deepEqual(await laterCalls(api, ["heartbeat", "failure"]), [0, 0]);
});

/**
 * Moves the runner's clock when the first result arrives, so that the attempt's deadline (wall
 * clock 600 s) falls at most 1.5 s later in real time, however long the worker took under load.
 * The test gives the runner a lease long enough not to end with the jump.
 */
function deadlineAfterFirstResult(clock: { offset: number }, answer: FakeAnswer) {
  let deadline = Number.POSITIVE_INFINITY;
  return {
    script: (api: FakeApi): FakeAnswer => {
      if (deadline === Number.POSITIVE_INFINITY) {
        const now = performance.now();
        // The runner's deadline is its claim's send time (before the API received it) plus 600 s.
        clock.offset = claimedAt(api) + 600_000 - 1500 - now;
        deadline = now + 1500;
      }
      return answer;
    },
    /** The real time by which the runner's deadline has passed. */
    deadline: () => deadline,
  };
}

test("F059: results answered 503 again and again, with heartbeats renewing: resends stop at the deadline; no renewal, resend or failure after it", async t => {
  const clock = { offset: 0 };
  const plan = deadlineAfterFirstResult(clock, { status: 503, body: { code: "busy" } });
  const { api, r } = await setup(t, { result: [plan.script] }, { now: () => performance.now() + clock.offset, leaseMs: 1e9 });
  const ended = await r.event("ended", undefined, 30_000);
  const deadline = plan.deadline();
  assert.equal(ended.outcome, "discarded", ended.reason);
  assert.match(ended.reason, /wall clock/);
  assert.ok(api.callsOf("result").length >= 1);
  assert.ok(api.callsOf("heartbeat").length >= 5);
  assert.deepEqual([after(api, "result", deadline + RECEIPT_LAG_MS).length, after(api, "heartbeat", deadline + RECEIPT_LAG_MS).length], [0, 0], "nothing for the attempt after its deadline");
  assert.deepEqual(await laterCalls(api, ["result", "heartbeat"]), [0, 0]);
  assert.equal(api.callsOf("failure").length, 0, "a result was sent: no failure follows it (its receipt may be pending)");
  assert.equal(new Set(api.callsOf("result").map(c => c.headers["x-lorehub-digest"])).size, 1, "I10: the same digest every time");
});

test("F059: a result upload in flight at the deadline is aborted; nothing follows it", async t => {
  const clock = { offset: 0 };
  const plan = deadlineAfterFirstResult(clock, { status: 202, hold: NEVER });
  const { api, r } = await setup(t, { result: [plan.script] }, { resultTimeoutMs: 60_000, now: () => performance.now() + clock.offset, leaseMs: 1e9 });
  const ended = await r.event("ended", undefined, 30_000);
  const deadline = plan.deadline();
  assert.equal(ended.outcome, "discarded", ended.reason);
  assert.ok(performance.now() - deadline < 1500, "ended at the deadline, not the upload's 60 s timeout");
  assert.equal(api.callsOf("result").length, 1);
  assert.equal(after(api, "heartbeat", deadline + RECEIPT_LAG_MS).length, 0);
  assert.deepEqual(await laterCalls(api, ["heartbeat", "result"]), [0, 0]);
  assert.equal(api.callsOf("failure").length, 0);
});

test("F059: a failure answered 503 again and again: retried while heartbeats renew, then at most a (no longer renewed) lease past the deadline", async t => {
  const { api, r } = await setup(t, { claim: [claim(2000), IDLE], failure: [{ status: 503, body: { code: "busy" } }] }, { leaseMs: 2500 }, "fail");
  const ended = await r.event("ended", undefined, 20_000);
  const endedAt = performance.now();
  const deadline = claimedAt(api) + 2000;
  assert.equal(ended.outcome, "discarded", ended.reason);
  assert.ok(api.callsOf("failure").length >= 2, "retried");
  assert.ok(endedAt - deadline < 2500 + 1500, `the attempt ended ${ms(deadline, endedAt)} ms after the deadline: within the lease`);
  // Failures go on being retried for up to the lease (2.5 s) past the deadline: heartbeats that
  // went on with them would be many.
  assert.equal(after(api, "heartbeat", deadline + RECEIPT_LAG_MS).length, 0, "no renewal after the deadline");
  // The last renewal was sent before the deadline, so the lease ends before deadline + leaseMs.
  assert.equal(after(api, "failure", deadline + 2500 + RECEIPT_LAG_MS).length, 0, "no failure call past the lease that is no longer renewed");
  assert.deepEqual(await laterCalls(api, ["failure", "heartbeat"]), [0, 0]);
});
