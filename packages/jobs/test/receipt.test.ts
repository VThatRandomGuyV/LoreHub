// I10 (stage 4a): HTTP 429 from the runner listener's rate limits is transient. The result
// receipt (a 429 row) is in basics.test.ts with the rest of A33.11; this file covers the
// heartbeat receipt and the resend timing: Retry-After respected, bounded backoff otherwise,
// and never a resend at or past the runner's own end of the lease.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  LEASE_MS, LOCAL_LEASE_MS, RESEND_BACKOFF_MS, classifyFailureAnswer, classifyHeartbeatAnswer, classifyResultAnswer, resendDelayMs, type CallAnswer,
} from "../src/index.ts";

const answer = (status: number, extra: Partial<Extract<CallAnswer, { kind: "answer" }>> = {}): CallAnswer => ({ kind: "answer", status, ...extra });

describe("I10: the heartbeat receipt", () => {
  const cases: [string, CallAnswer, string][] = [
    ["200 renewed", answer(200, { state: "running" }), "renewed"],
    ["200 without a state", answer(200), "renewed"],
    ["200 publishing (I2)", answer(200, { state: "publishing" }), "publishing"],
    ["410 cancelled", answer(410, { code: "cancelled" }), "cancelled"],
    ["409 stale", answer(409, { code: "stale" }), "discard"],
    ["409 result_in_progress is not a heartbeat answer", answer(409, { code: "result_in_progress" }), "discard"],
    ["409 no code", answer(409), "discard"],
    ["429 rate limited: transient", answer(429, { retryAfterSeconds: 1 }), "retry"],
    ["503", answer(503), "retry"],
    ["no answer", { kind: "no_answer" }, "retry"],
    ["401 revoked", answer(401), "discard"],
    ["500", answer(500), "discard"],
    ["426 protocol", answer(426), "discard"],
  ];
  for (const [name, a, expected] of cases) test(name, () => assert.equal(classifyHeartbeatAnswer(a), expected));
});

describe("I10: a 429 on result resends only while the lease is valid; unknown answers still discard", () => {
  test("429 with and without Retry-After", () => {
    assert.equal(classifyResultAnswer(answer(429, { retryAfterSeconds: 1 }), true), "resend");
    assert.equal(classifyResultAnswer(answer(429), true), "resend");
    assert.equal(classifyResultAnswer(answer(429, { retryAfterSeconds: 1 }), false), "discard");
  });
  test("statuses outside the table are not reinterpreted as retryable", () => {
    for (const status of [401, 403, 404, 408, 425, 426, 428, 431, 500, 502, 504]) {
      assert.equal(classifyResultAnswer(answer(status), true), "discard", String(status));
    }
  });
});

describe("I10: resend timing", () => {
  const now = 1_000_000;
  const until = now + LEASE_MS;
  test("Retry-After is respected, never shortened", () => {
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 2, now, leaseValidUntil: until }), 2000);
    assert.equal(resendDelayMs({ attempt: 5, retryAfterSeconds: 2, now, leaseValidUntil: until }), 2000);
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 0, now, leaseValidUntil: until }), 0);
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 0.25, now, leaseValidUntil: until }), 250);
  });
  test("without Retry-After: bounded backoff, the last value repeating", () => {
    const delays = [1, 2, 3, 4, 5, 6, 20].map(attempt => resendDelayMs({ attempt, now, leaseValidUntil: until }));
    assert.deepEqual(delays, [...RESEND_BACKOFF_MS, 15_000, 15_000]);
    assert.ok(Math.max(...RESEND_BACKOFF_MS) <= 15_000);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: bad, now, leaseValidUntil: until }), 1000, "an unusable Retry-After falls back to the backoff");
    }
  });
  test("never at or past the runner's own end of the lease", () => {
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 60, now, leaseValidUntil: until }), null, "would land exactly at the end");
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 59.999, now, leaseValidUntil: until }), 59_999);
    assert.equal(resendDelayMs({ attempt: 1, retryAfterSeconds: 3600, now, leaseValidUntil: until }), null);
    assert.equal(resendDelayMs({ attempt: 3, now: until - 4000, leaseValidUntil: until }), null, "backoff of 4 s lands at the end");
    assert.equal(resendDelayMs({ attempt: 1, now: until, leaseValidUntil: until }), null, "already past");
    assert.equal(LOCAL_LEASE_MS, LEASE_MS, "the local bound is one lease from the renewing call, never more");
  });
  test("the resend number must be a positive integer", () => {
    for (const attempt of [0, -1, 1.5]) assert.throws(() => resendDelayMs({ attempt, now, leaseValidUntil: until }), RangeError);
  });
});

// Stage 4b: the runner's failure call. Transient answers are retried (within the lease, by the
// runner); everything else means the attempt is no longer current and nothing is recorded.
describe("stage 4b: the failure receipt", () => {
  const cases: [string, CallAnswer, string][] = [
    ["200 recorded", answer(200, { state: "queued" }), "recorded"],
    ["409 stale", answer(409, { code: "stale" }), "discard"],
    ["409 no code", answer(409), "discard"],
    ["410 cancelled", answer(410, { code: "cancelled" }), "discard"],
    ["400 invalid code", answer(400, { code: "invalid_code" }), "discard"],
    ["401 revoked", answer(401), "discard"],
    ["429 rate limited", answer(429, { retryAfterSeconds: 1 }), "retry"],
    ["503", answer(503), "retry"],
    ["500", answer(500), "discard"],
    ["no answer", { kind: "no_answer" }, "retry"],
  ];
  for (const [name, a, expected] of cases) test(name, () => assert.equal(classifyFailureAnswer(a), expected));
});
