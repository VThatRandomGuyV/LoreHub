// A35.14 and the runner side of I10, against a scripted fake API: the real runner, the stage 1
// fake worker. What the runner does per result answer (resend the same bytes with the same digest
// while the lease holds, respecting Retry-After, heartbeating meanwhile; discard; report
// internal_error), the heartbeat answers that end an attempt, and the conservative lease.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { SERVER_KEYS } from "../../api/test/processing/harness.ts";
import { sha256 } from "../src/client.ts";
import { FakeApi, alive, fakeClaim, startRunner, tempDir, writeRunnerFiles, type FakeAnswer } from "./helpers.ts";

const TOKEN = "f".repeat(64);
const IDLE: FakeAnswer = { status: 204, delayMs: 200 };
const OK_HEARTBEAT: FakeAnswer = { status: 200, body: { state: "running", leaseExpiresAt: 0 } };

async function setup(t: { after(fn: () => unknown): void }, script: Partial<FakeApi["script"]>, options: Parameters<typeof startRunner>[4] = {}) {
  const api = new FakeApi();
  Object.assign(api.script, { claim: [{ status: 200, body: fakeClaim(SERVER_KEYS.local) }, IDLE], heartbeat: [OK_HEARTBEAT], failure: [{ status: 200, body: { state: "queued" } }] }, script);
  await api.listen();
  t.after(() => api.close());
  const dir = tempDir(t);
  const r = await startRunner(t, writeRunnerFiles(dir, api.url, TOKEN), api.url, TOKEN, { workerEnv: { LOREHUB_FAKE_WORKER: "plain" }, heartbeatMs: 100, ...options });
  return { api, r };
}

test("A35.14: 409 result_in_progress → the same bytes and digest again after Retry-After, heartbeats go on; then 202 → done", async t => {
  const { api, r } = await setup(t, {
    result: [
      { status: 409, body: { code: "result_in_progress" }, headers: { "retry-after": "1" } },
      { status: 409, body: { code: "result_in_progress" }, headers: { "retry-after": "1" } },
      { status: 202, body: { state: "publishing" } },
    ],
  });
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "done", ended.reason);
  const results = api.callsOf("result");
  assert.equal(results.length, 3);
  const digests = new Set(results.map(c => c.headers["x-lorehub-digest"]));
  assert.equal(digests.size, 1, "the same digest every time");
  assert.equal(sha256(results[0]!.body), results[0]!.headers["x-lorehub-digest"]);
  assert.ok(results.every(c => c.body.equals(results[0]!.body)), "the same bytes every time");
  assert.equal(results[0]!.headers["x-lorehub-lease-token"], "T".repeat(43));
  for (let i = 1; i < results.length; i++) assert.ok(results[i]!.at - results[i - 1]!.at >= 950, "Retry-After respected");
  const between = api.callsOf("heartbeat").filter(c => c.at > results[0]!.at && c.at < results[2]!.at);
  assert.ok(between.length >= 2, `heartbeats continue between resends (${between.length})`);
  assert.equal(api.callsOf("failure").length, 0);
});

for (const code of ["stale", "digest_conflict", "something_new", null]) {
  test(`A35.14: 409 ${code ?? "without a code"} on the result → discarded, never resent, nothing reported`, async t => {
    const { api, r } = await setup(t, { result: [{ status: 409, body: code ? { code } : {} }] });
    const ended = await r.event("ended");
    assert.equal(ended.outcome, "discarded");
    await new Promise(res => setTimeout(res, 400));
    assert.equal(api.callsOf("result").length, 1);
    assert.equal(api.callsOf("failure").length, 0);
    assert.deepEqual(readdirSync(r.config.workRoot), ["runner.lock"], "the work directory is removed");
  });
}

test("410 on the result → discarded", async t => {
  const { api, r } = await setup(t, { result: [{ status: 410, body: { code: "cancelled" } }] });
  assert.equal((await r.event("ended")).outcome, "discarded");
  assert.equal(api.callsOf("result").length, 1);
});

test("I10: 503 and 429 (Retry-After) and a dropped connection are resent; 422 is done and nothing is reported", async t => {
  const { api, r } = await setup(t, {
    result: [
      { status: 503, body: { code: "busy" }, headers: { "retry-after": "1" } },
      { status: 429, body: { code: "too_many_requests" }, headers: { "retry-after": "1" } },
      { status: 200, drop: true },
      { status: 422, body: { code: "invalid_report", state: "failed" } },
    ],
  });
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "failed");
  assert.match(ended.reason, /invalid_report/);
  const results = api.callsOf("result");
  assert.equal(results.length, 4);
  assert.deepEqual(r.events.filter(e => e.kind === "result").map(e => (e as { receipt: string }).receipt), ["resend", "resend", "resend", "done"]);
  assert.equal(api.callsOf("failure").length, 0, "422: the API has recorded the refusal");
});

for (const status of [400, 411, 413]) {
  test(`${status} on the result → a runner bug: internal_error reported through failure`, async t => {
    const { api, r } = await setup(t, { result: [{ status, body: { code: "bad_request" } }] });
    const ended = await r.event("ended");
    assert.equal(ended.outcome, "failed");
    const failures = api.callsOf("failure");
    assert.equal(failures.length, 1);
    assert.deepEqual(JSON.parse(failures[0]!.body.toString()), { leaseToken: "T".repeat(43), code: "internal_error" });
  });
}

test("a 410 heartbeat while the worker runs: its tree is killed, the attempt discarded, the work directory removed", async t => {
  const { api, r } = await setup(t, { heartbeat: [OK_HEARTBEAT, { status: 410, body: { code: "cancelled" } }] }, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" } });
  const worker = await r.event("worker");
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /cancelled/);
  assert.equal(alive(worker.pid), false, "the worker was killed");
  assert.deepEqual(readdirSync(r.config.workRoot), ["runner.lock"]);
  assert.equal(api.callsOf("result").length + api.callsOf("failure").length, 0);
});

for (const answer of [{ status: 409, body: { code: "stale" } }, { status: 401, body: { code: "unauthorized" } }]) {
  test(`a ${answer.status} heartbeat while the worker runs: killed, discarded`, async t => {
    const { api, r } = await setup(t, { heartbeat: [answer] }, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" } });
    const worker = await r.event("worker");
    assert.equal((await r.event("ended")).outcome, "discarded");
    assert.equal(alive(worker.pid), false);
    assert.equal(api.callsOf("result").length, 0);
  });
}

test("the conservative lease: heartbeats answered 503 never renew it; at its end the worker is killed and no call is made for the attempt", async t => {
  const leaseMs = 1500;
  const { api, r } = await setup(t, { heartbeat: [{ status: 503, body: { code: "busy" }, headers: { "retry-after": "0" } }] }, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" }, leaseMs });
  const worker = await r.event("worker");
  const claimAt = api.callsOf("claim")[0]!.at;
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /lease/);
  assert.equal(alive(worker.pid), false);
  const attemptCalls = api.calls.filter(c => api.kind(c.path) !== "claim");
  assert.ok(attemptCalls.length >= 2, "it kept heartbeating while the lease could be valid");
  // The lease runs from when the claim was sent (before the fake API saw it): no call after it.
  assert.ok(attemptCalls.every(c => c.at < claimAt + leaseMs), "no call for the attempt after the lease's end");
  assert.equal(api.callsOf("result").length + api.callsOf("failure").length, 0);
});

test("resends stop when the next one would fall after the lease; the attempt is discarded", async t => {
  // Heartbeats renew until the result is sent (however long the worker takes), never afterwards.
  const { api, r } = await setup(t, {
    result: [{ status: 503, body: { code: "busy" }, headers: { "retry-after": "2" } }],
    heartbeat: [() => (api.callsOf("result").length ? { status: 503 } : OK_HEARTBEAT)],
  }, { leaseMs: 1800 });
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /lease/);
  assert.equal(api.callsOf("result").length, 1, "a resend 2 s after the first result would pass the 1.8 s lease");
});

test("a lost 202 (the connection closed without an answer) is followed by a resend of the same bytes and digest; its 202 → done", async t => {
  const { api, r } = await setup(t, { result: [{ status: 202, drop: true }, { status: 202, body: { state: "publishing" } }] });
  assert.equal((await r.event("ended")).outcome, "done");
  const results = api.callsOf("result");
  assert.equal(results.length, 2);
  assert.deepEqual(results[1]!.body, results[0]!.body);
  assert.equal(results[1]!.headers["x-lorehub-digest"], results[0]!.headers["x-lorehub-digest"]);
});

test("a heartbeat answered publishing ends heartbeats, and a resend still waiting is not sent: the API has the result", async t => {
  const publishing = { status: 200, body: { state: "publishing" } };
  const { api, r } = await setup(t, {
    // The first result's answer is lost; from then on the API is publishing it (Retry-After keeps the resend waiting).
    result: [{ status: 503, body: { code: "busy" }, headers: { "retry-after": "2" } }],
    heartbeat: [(fake: FakeApi) => (fake.callsOf("result").length > 0 ? publishing : OK_HEARTBEAT)],
  });
  const ended = await r.event("ended");
  assert.deepEqual([ended.outcome, api.callsOf("result").length], ["done", 1]);
  const afterPublishing = api.callsOf("heartbeat").filter(c => c.at > api.callsOf("result")[0]!.at);
  await new Promise(res => setTimeout(res, 400));
  assert.equal(api.callsOf("heartbeat").filter(c => c.at > api.callsOf("result")[0]!.at).length, afterPublishing.length, "no heartbeat after publishing");
});

test("the worker's failure code is reported once; the API decides what it means", async t => {
  const { api, r } = await setup(t, {}, { workerEnv: { LOREHUB_FAKE_WORKER: "fail" } });
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "failed");
  const failures = api.callsOf("failure");
  assert.equal(failures.length, 1);
  assert.equal(JSON.parse(failures[0]!.body.toString()).code, "identity_mismatch");
  assert.equal(api.callsOf("result").length, 0);
});

test("a failure call answered 503 is sent again; 409 stops it", async t => {
  const { api, r } = await setup(t, { failure: [{ status: 503, headers: { "retry-after": "0" } }, { status: 409, body: { code: "stale" } }] }, { workerEnv: { LOREHUB_FAKE_WORKER: "crash" } });
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  const failures = api.callsOf("failure");
  assert.equal(failures.length, 2);
  assert.ok(failures.every(c => JSON.parse(c.body.toString()).code === "worker_crashed"));
});

test("claim answers: 401 and 426 stop the runner (exit 3); 429 waits for Retry-After; a malformed claim is never acted on", async t => {
  for (const [status, code] of [[401, 3], [426, 3]] as const) {
    const { r } = await setup(t, { claim: [{ status, body: { code: "x" } }] });
    const outcome = await r.done;
    assert.equal(outcome.code, code, outcome.reason);
  }
  // ES-6: an API of another processor version refuses the claim; the runner stops instead of polling.
  const mismatch = await (await setup(t, { claim: [{ status: 409, body: { code: "processor_version_mismatch" } }] })).r.done;
  assert.equal(mismatch.code, 3, mismatch.reason);
  assert.match(mismatch.reason ?? "", /another processor version/);
  const { api, r } = await setup(t, { claim: [{ status: 429, body: { code: "claim_waiting" }, headers: { "retry-after": "1" } }, { status: 200, body: { job: { id: "x" } } }, IDLE] });
  await new Promise(res => setTimeout(res, 2600));
  const claims = api.callsOf("claim");
  assert.ok(claims.length >= 3 && claims[1]!.at - claims[0]!.at >= 950, `429: waited for Retry-After (${claims.map(c => Math.round(c.at - claims[0]!.at)).join(", ")}; ${r.lines.join(" | ")})`);
  assert.equal(r.events.filter(e => e.kind === "claimed").length, 0, "the malformed claim was not processed");
  assert.equal(api.calls.filter(c => api.kind(c.path) !== "claim").length, 0);
});

test("every call carries the token in Authorization and the protocol header, never in the URL or body", async t => {
  const { api, r } = await setup(t, { result: [{ status: 202, body: { state: "publishing" } }] });
  await r.event("ended");
  for (const c of api.calls) {
    assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(c.headers["x-lorehub-protocol"], "1");
    assert.ok(!c.path.includes(TOKEN) && !c.body.toString("latin1").includes(TOKEN));
  }
  assert.ok(r.lines.every(l => !l.includes(TOKEN) && !l.includes("T".repeat(43))), "no token in the runner's log");
});
