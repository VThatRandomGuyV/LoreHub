// Section 10.4 over HTTP: authentication and admission before the body (A35.1), capacity
// (A35.2, A35.12), one waiting claim (A35.8), duplicates (A35.9), exact length and disconnects
// (A35.10, A35.13), validation outcomes (A35.11), cancel and expiry around an upload (A33.10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, getDefaultHighWaterMark, type Readable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { FakeClock, LEASE_MS } from "@lorehub/jobs";
import { tmpdir } from "node:os";
import { Capacity } from "../../src/processing/capacity.ts";
import { MAX_STORED_BYTES, PROCESSOR_VERSION } from "@lorehub/report-store";
import { BASE, REV, call, harness, headersOnly, openUpload, resultFor, sha256, until, type Claim, type FakeRunner, type Harness } from "./harness.ts";
import { envelope, report, rev } from "../report-fixtures.ts";
import { GRAPH, chainView, pinEvent, section, viewFile } from "../graph-fixtures.ts";

/** A gate a hook waits on until the test opens it. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>(r => { open = r; });
  const atGate = new Promise<void>(r => { reached = r; });
  return { open, reached: atGate, wait: async () => { reached(); await opened; } };
}

async function claimed(h: Harness, revision = REV, name = "runner-1"): Promise<{ runner: FakeRunner; claim: Claim }> {
  await h.admin.enqueue(revision);
  const runner = await h.admin.addRunner(name);
  return { runner, claim: await runner.claim() };
}

const resultPath = (c: Claim) => `/runner/v1/jobs/${c.job.id}/result`;

test("A35.1: unauthenticated, stale, oversize, chunked and wrong-type uploads are answered before any body byte is sent", async t => {
  const h = await harness(t);
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const base = runner.resultHeaders(claim, bytes);
  const cases: Array<[string, Record<string, string>, number, string]> = [
    ["no token (16 MiB declared)", { ...base, authorization: "", "content-length": String(MAX_STORED_BYTES) }, 401, "unauthorized"],
    ["unknown token", { ...base, authorization: `Bearer ${"x".repeat(64)}` }, 401, "unauthorized"],
    ["stale lease token", { ...base, "x-lorehub-lease-token": "A".repeat(43) }, 409, "stale"],
    ["oversize", { ...base, "content-length": String(MAX_STORED_BYTES + 1) }, 413, "too_large"],
    ["wrong type", { ...base, "content-type": "application/json" }, 400, "bad_request"],
    ["no protocol", { ...base, "x-lorehub-protocol": "" }, 426, "unsupported_protocol"],
  ];
  for (const [what, headers, status, code] of cases) {
    const answer = await headersOnly(runner.url, resultPath(claim), Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== "")));
    assert.equal(answer.status, status, what);
    assert.equal(answer.body.code, code, what);
    assert.equal(answer.headers.connection, "close", `${what}: the connection is closed, the body never read`);
  }
  const { "content-length": _omit, ...chunked } = base;
  const answer = await headersOnly(runner.url, resultPath(claim), { ...chunked, "transfer-encoding": "chunked" });
  assert.equal(answer.status, 411);
  assert.deepEqual(h.spoolFiles(), [], "no spool file for any refused request");
  assert.equal(h.api.processing!.capacity.bytes, 0);
  assert.equal((await h.admin.job(claim.job.id)).job.state, "running", "no lifecycle change");
});

test("A35.8: one waiting claim per runner; a second gets 429", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 3000 } });
  const runner = await h.admin.addRunner();
  const first = runner.claimRaw();
  await until(() => h.api.processing!.stats().waitingClaims === 1, "the first claim to wait");
  const second = await runner.claimRaw();
  assert.equal(second.status, 429);
  assert.equal(second.body.code, "claim_waiting");
  assert.equal(second.headers["retry-after"], "1");
  assert.equal((await first).status, 204);
});

test("F055: idle long polls leave no waiter callbacks behind; the waiter set stays bounded by the waiting claims", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 2500 } });
  const p = h.api.processing!;
  const runners = [await h.admin.addRunner("idle-1"), await h.admin.addRunner("idle-2")];
  for (let round = 0; round < 4; round++) {
    const polls = runners.map(r => r.claimRaw());
    await until(() => p.stats().waitingClaims === 2, "both claims waiting");
    assert.ok(p.waiterCount <= 2, `while waiting: ${p.waiterCount} callbacks for 2 waiting claims`);
    for (const answer of await Promise.all(polls)) assert.equal(answer.status, 204);
    // Each poll waited through about 3 ticks (1 s each) that timed out, none woken.
    assert.equal(p.waiterCount, 0, `round ${round}: every timed-out callback left the set`);
  }
  // A wake-up still reaches a waiting claim, and leaves nothing behind either.
  const waiting = runners[0]!.claimRaw();
  await until(() => p.stats().waitingClaims === 1, "a claim waiting");
  await h.admin.enqueue();
  assert.equal((await waiting).status, 200);
  assert.equal(p.waiterCount, 0);
});

test("F056: a runner revoked while its claim waits gets 401 and no lease, whether the revocation or a later enqueue wakes the claim", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 10_000 } });
  const p = h.api.processing!;

  // Revoked through the admin API: the revocation wakes the claim, which ends with 401.
  const a = await h.admin.addRunner("revoked-by-admin");
  const t0 = Date.now();
  const pollA = a.claimRaw();
  await until(() => p.stats().waitingClaims === 1, "the claim waiting");
  assert.equal((await h.admin.call("POST", "/admin/v1/runners/revoked-by-admin/revoke")).status, 200);
  const answerA = await pollA;
  assert.deepEqual([answerA.status, answerA.body.code], [401, "unauthorized"]);
  assert.ok(Date.now() - t0 < 5000, "answered at the revocation, not at the end of the wait");

  // Revoked without a wake-up (the store and the token map only), then an enqueue wakes the claim:
  // the registration is checked again right before the claim, so no lease is granted.
  const b = await h.admin.addRunner("revoked-quietly");
  const pollB = b.claimRaw();
  await until(() => p.stats().waitingClaims === 1, "the claim waiting");
  p.jobs.revokeRunner("revoked-quietly");
  p.refreshRunners();
  const job = await h.admin.enqueue();
  const answerB = await pollB;
  assert.deepEqual([answerB.status, answerB.body.code], [401, "unauthorized"]);
  const after = await h.admin.job(job.id);
  assert.deepEqual([after.job.state, after.attempts.length], ["queued", 0], "no lease, no attempt");
  // Its token is refused from now on; an active runner gets the job.
  assert.equal((await b.claimRaw()).status, 401);
  const c = await h.admin.addRunner("active");
  assert.equal((await c.claim()).job.id, job.id);
});

test("A35.2/A35.12: a second upload while one receives gets 503; with both downstream slots taken, too; reserved bytes and spool size stay bounded", async t => {
  const validating = gate();
  const h = await harness(t, { processing: { hooks: { beforeValidate: () => validating.wait() } } });
  const runners: FakeRunner[] = [];
  const claims: Claim[] = [];
  for (let i = 1; i <= 4; i++) {
    await h.admin.enqueue(rev(i));
    runners.push(await h.admin.addRunner(`r${i}`));
    claims.push(await runners[i - 1]!.claim());
  }
  const bytes = claims.map(c => resultFor(c));
  const p = h.api.processing!;
  // Continuous check: reserved ≤ 48 MiB, spool on disk ≤ reserved, downstream ≤ 2.
  let violations = 0, samples = 0;
  const spool = join(h.dataDir, "spool");
  const sampler = setInterval(() => {
    samples++;
    let onDisk = 0;
    for (const name of readdirSync(spool)) try { onDisk += statSync(join(spool, name)).size; } catch { /* removed */ }
    if (p.capacity.bytes > 48 * 1024 * 1024 || onDisk > p.capacity.bytes || p.capacity.downstream > 2 || p.capacity.receiving > 1) violations++;
  }, 2);
  t.after(() => clearInterval(sampler));

  // Upload 0: headers and part of the body: it holds the receiving slot.
  const u0 = openUpload(runners[0]!.url, resultPath(claims[0]!), runners[0]!.resultHeaders(claims[0]!, bytes[0]!));
  await u0.write(bytes[0]!.subarray(0, 100));
  await until(() => p.capacity.receiving === 1, "upload 0 to be admitted");
  const busy = await headersOnly(runners[1]!.url, resultPath(claims[1]!), runners[1]!.resultHeaders(claims[1]!, bytes[1]!));
  assert.deepEqual([busy.status, busy.headers["retry-after"], busy.body.code], [503, "5", "busy"], "receiving slot taken");
  u0.end(bytes[0]!.subarray(100));
  await validating.reached; // upload 0 is received and waits in validation: downstream slot 1

  const r1 = runners[1]!.result(claims[1]!, bytes[1]!); // received, queued behind 0: downstream slot 2
  await until(() => p.capacity.downstream === 2 && p.capacity.receiving === 0, "upload 1 to be received");
  const full = await headersOnly(runners[2]!.url, resultPath(claims[2]!), runners[2]!.resultHeaders(claims[2]!, bytes[2]!));
  assert.deepEqual([full.status, full.body.code], [503, "busy"], "receiving slot free, both downstream slots taken: 503 before the body");
  assert.equal(p.capacity.receiving, 0, "nothing was taken for the refused upload");

  validating.open();
  const [a0, a1] = await Promise.all([u0.answer, r1]);
  assert.equal((a0 as { status: number }).status, 202);
  assert.equal(a1.status, 202, "an admitted upload is never refused for capacity after its body arrived");
  await p.idle();
  clearInterval(sampler);
  assert.equal(violations, 0, `bounds held in all ${samples} samples`);
  assert.ok(p.capacity.peak.downstream <= 2 && p.capacity.peak.receiving <= 1 && p.capacity.peak.bytes <= 48 * 1024 * 1024);
  assert.deepEqual([p.capacity.receiving, p.capacity.downstream, p.capacity.bytes], [0, 0, 0]);
  assert.deepEqual(h.spoolFiles(), []);
});

test("A35.9: duplicates of one attempt while receiving, validating, before T6 and after T6: the first request alone decides", async t => {
  const validating = gate(), committing = gate(), publishing = gate();
  const h = await harness(t, {
    processing: { hooks: { beforeValidate: () => validating.wait(), beforeCommit: () => committing.wait(), beforePublish: () => publishing.wait() } },
  });
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const p = h.api.processing!;
  const dup = async (what: string) => {
    const a = await headersOnly(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
    assert.deepEqual([a.status, a.body.code, a.headers["retry-after"]], [409, "result_in_progress", "2"], what);
    assert.equal(h.spoolFiles().length, 1, `${what}: one spool file, never two for one attempt`);
  };
  const first = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  await first.write(bytes.subarray(0, 10));
  await until(() => p.capacity.receiving === 1, "admission");
  await dup("while receiving");
  first.end(bytes.subarray(10));
  await validating.reached;
  await dup("while validating");
  validating.open();
  await committing.reached;
  await dup("between validation and T6");
  committing.open();
  const answer = await first.answer;
  assert.equal((answer as { status: number }).status, 202);
  await publishing.reached;
  const during = await runner.result(claim, bytes);
  assert.deepEqual([during.status, during.body.state, during.headers["retry-after"]], [202, "publishing", "2"], "after T6, during publication");
  const conflict = await runner.result(claim, Buffer.concat([bytes, Buffer.from(" ")]));
  assert.deepEqual([conflict.status, conflict.body.code], [409, "digest_conflict"]);
  publishing.open();
  await p.idle();
  const after = await runner.result(claim, bytes);
  assert.deepEqual([after.status, after.body.published], [200, "attempt"]);
  assert.deepEqual(h.spoolFiles(), []);
  assert.deepEqual((await h.admin.job(claim.job.id)).history.map((e: { row: string }) => e.row), ["T1", "T3", "T6", "T11"]);
});

test("A35.10/A35.13: a body cut short, and a stalled body, leave no file, no reservation, no lifecycle change", async t => {
  const h = await harness(t, { processing: { timeouts: { headersTimeoutMs: 1000, requestTimeoutMs: 1500, idleTimeoutMs: 30_000, keepAliveTimeoutMs: 5000, maxConnections: 64 } } });
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const p = h.api.processing!;

  const cut = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  await cut.write(bytes.subarray(0, 50));
  await until(() => h.spoolFiles().length === 1, "the spool file");
  cut.destroy();
  await until(() => p.capacity.downstream === 0, "the release after the disconnect");
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal(p.capacity.isReserved(claim.attempt), false);
  assert.equal((await h.admin.job(claim.job.id)).job.state, "running");

  const stalled = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  await stalled.write(bytes.subarray(0, 50));
  const ended = await stalled.answer; // requestTimeout (1.5 s here; 120 s by default)
  assert.ok(ended instanceof Error || ended.status === 408, String(ended));
  await until(() => p.capacity.downstream === 0, "the release after the timeout");
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal((await h.admin.job(claim.job.id)).job.state, "running");

  // The runner resends: accepted.
  assert.equal((await runner.result(claim, bytes)).status, 202);
});

test("A35.13: a disconnect after the body is complete, before T6, does not cancel validation or the commit; the resend gets the state's answer", async t => {
  const committing = gate();
  const h = await harness(t, { processing: { hooks: { beforeCommit: () => committing.wait() } } });
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  upload.end(bytes);
  await committing.reached;
  upload.destroy();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h.spoolFiles().length, 1, "the reservation, not the connection, owns the file");
  committing.open();
  await h.api.processing!.idle();
  await until(() => h.api.processing!.capacity.downstream === 0, "publication");
  assert.equal((await h.admin.job(claim.job.id)).job.state, "succeeded");
  const resend = await runner.result(claim, bytes);
  assert.deepEqual([resend.status, resend.body.published], [200, "attempt"]);
});

test("A35.13: a disconnect after T6 (a lost 202) cannot remove the committed input; publication completes", async t => {
  const publishing = gate();
  const h = await harness(t, { processing: { hooks: { beforePublish: () => publishing.wait() } } });
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  upload.end(bytes);
  await publishing.reached;
  upload.destroy(); // the 202 may or may not have arrived: either way
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h.spoolFiles().length, 1, "the publisher owns the file until P5");
  const during = await runner.result(claim, bytes);
  assert.equal(during.status, 202);
  publishing.open();
  await h.api.processing!.idle();
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal((await runner.result(claim, bytes)).status, 200);
});

test("A35.11: valid → 202; each refusal → 422 with its code (T28); digest mismatch → 422", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  const cases: Array<[string, (c: Claim) => Buffer, string, Record<string, string>?]> = [
    ["not JSON", () => Buffer.from("{ not json"), "invalid_report"],
    ["wrong schema", c => Buffer.from(JSON.stringify({ ...JSON.parse(resultFor(c).toString()), schema: "other" })), "invalid_report"],
    ["another generation", c => resultFor(c, { generation: "e".repeat(32) }), "invalid_report"],
    ["base not the job's baseline", c => resultFor(c, { report: { ...report([]), repository: { id: c.job.key.repositoryId }, revision: { id: c.job.key.revision, number: 2, parents: ["a".repeat(64)], base: "a".repeat(64) } } }), "baseline_mismatch"],
    ["inconsistent parents", c => resultFor(c, { report: { ...report([]), repository: { id: c.job.key.repositoryId }, revision: { id: c.job.key.revision, number: 2, parents: [BASE], base: null } } }), "baseline_mismatch"],
    ["a server URL in the report", c => resultFor(c, { report: { ...report([]), repository: { id: c.job.key.repositoryId, name: "lore://lore.example.test:41337/game" }, revision: { id: c.job.key.revision, number: 2, parents: [BASE], base: BASE } } }), "forbidden_content"],
    ["the API's data directory in the report", c => resultFor(c, { processor: { version: PROCESSOR_VERSION, handlers: ["uasset-diff"], client: `${h.dataDir}` } }), "forbidden_content"],
    // Publisher unchanged (graph views, criterion 10): a view is checked like everything else, never stripped.
    ["the API's data directory in a graph view", c => resultFor(c, { report: { ...report([viewFile("Content/BP.uasset", [pinEvent(1)], section([chainView(GRAPH, 2, 1, `see ${h.dataDir}`)]))]), repository: { id: c.job.key.repositoryId }, revision: { id: c.job.key.revision, number: 2, parents: [BASE], base: BASE } } }), "forbidden_content"],
    ["digest header differs", c => resultFor(c), "digest_mismatch", { "x-lorehub-digest": "0".repeat(64) }],
  ];
  for (const [i, [what, make, code, over]] of cases.entries()) {
    await h.admin.enqueue(rev(100 + i));
    const c = await runner.claim();
    const bytes = make(c);
    const answer = await runner.result(c, bytes, over);
    assert.deepEqual([answer.status, answer.body.code], [422, code], what);
    const job = (await h.admin.job(c.job.id)).job;
    assert.deepEqual([job.state, job.code], ["failed", code], what);
  }
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal(h.api.processing!.capacity.bytes, 0);
});

test("A35.11/A33.10: cancel during validation → 410; lease expiry during validation → 409; nothing published", async t => {
  const clock = new FakeClock(Date.now());
  let during: ((jobId: string) => Promise<void>) | null = null;
  const h = await harness(t, { processing: { clock, hooks: { beforeValidate: async id => { await during?.(id); } } } });
  const runner = await h.admin.addRunner();

  await h.admin.enqueue(rev(1));
  const c1 = await runner.claim();
  during = async id => { assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${id}/cancel`)).status, 202); };
  const cancelled = await runner.result(c1, resultFor(c1));
  assert.deepEqual([cancelled.status, cancelled.body.code], [410, "cancelled"]);
  assert.equal((await h.admin.job(c1.job.id)).job.state, "cancelled");

  await h.admin.enqueue(rev(2));
  const c2 = await runner.claim();
  during = async () => { clock.advance(LEASE_MS); };
  const expired = await runner.result(c2, resultFor(c2));
  assert.deepEqual([expired.status, expired.body.code], [409, "stale"]);
  const job = (await h.admin.job(c2.job.id)).job;
  assert.equal(job.state, "queued", "lost: a failure, requeued with backoff");
  assert.equal(job.failures, 1);
  during = null;

  // A result whose lease expired before it was sent: refused at admission, before the body.
  await h.admin.enqueue(rev(3));
  const c3 = await runner.claim();
  clock.advance(LEASE_MS);
  const late = await headersOnly(runner.url, resultPath(c3), runner.resultHeaders(c3, resultFor(c3)));
  assert.deepEqual([late.status, late.body.code], [409, "stale"]);
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal(readdirSync(join(h.reportsDir)).filter(n => n !== ".locks").length, 0, "nothing published");
});

test("A33.10: cancel committed while the body is still uploading → the result answers 410 and nothing is published", async t => {
  const h = await harness(t);
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  await upload.write(bytes.subarray(0, 20));
  await until(() => h.api.processing!.capacity.receiving === 1, "admission");
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${claim.job.id}/cancel`)).status, 202);
  upload.end(bytes.subarray(20));
  const answer = await upload.answer as { status: number; body: { code: string } };
  assert.deepEqual([answer.status, answer.body.code], [410, "cancelled"]);
  assert.equal((await h.admin.job(claim.job.id)).job.state, "cancelled");
  assert.deepEqual(h.spoolFiles(), []);
  // The old runner's next heartbeat: 410 as well.
  assert.equal((await runner.heartbeat(claim)).status, 410);
});

test("A35.11: the publisher thread dies during validation → 503 Retry-After, attempt unchanged; the resend is accepted", async t => {
  const h = await harness(t, { processing: { fault: { point: "validate", action: "exit" } } });
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const answer = await runner.result(claim, bytes);
  assert.deepEqual([answer.status, answer.headers["retry-after"]], [503, "5"]);
  const job = (await h.admin.job(claim.job.id)).job;
  assert.equal(job.state, "running");
  assert.equal(job.attempt.id, claim.attempt);
  assert.deepEqual(h.spoolFiles(), []);
  assert.equal(h.api.processing!.publisher.failures, 1);
  assert.equal(h.api.processing!.capacity.bytes, 0);
});

test("heartbeat, failure and claim refuse what the protocol does not allow", async t => {
  const h = await harness(t);
  const { runner, claim } = await claimed(h);
  assert.equal((await runner.post(`/runner/v1/jobs/${claim.job.id}/heartbeat`, { leaseToken: "short" })).status, 400);
  assert.equal((await runner.post(`/runner/v1/jobs/${claim.job.id}/heartbeat`, { leaseToken: claim.leaseToken, progress: { text: "x".repeat(3000) } })).status, 400);
  assert.equal((await runner.post("/runner/v1/jobs/999/heartbeat", { leaseToken: claim.leaseToken })).status, 409);
  assert.equal((await runner.post("/runner/v1/claim", { protocol: 2, processorVersion: PROCESSOR_VERSION, handlers: [], servers: [] })).status, 400);
  const big = await call(runner.url, "POST", "/runner/v1/claim", { headers: runner.headers(), body: { pad: "x".repeat(5000) } });
  assert.equal(big.status, 413);
  const invalid = await runner.failure(claim, "not_a_code");
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_code"]);
  const failed = await runner.failure(claim, "lore_unavailable");
  assert.deepEqual([failed.status, failed.body.state], [200, "queued"], "a retryable failure requeues with backoff");
  assert.equal((await runner.failure(claim, "lore_unavailable")).status, 409, "the attempt has ended");
  void sha256;
  void envelope;
});

test("A35.3: a 16 MiB upload is streamed to its spool file: with 12 MiB received, the API holds almost none of it in memory", async t => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const live = () => {
    for (let i = 0; i < 3; i++) gc();
    const m = process.memoryUsage();
    return { arrayBuffers: m.arrayBuffers, heapUsed: m.heapUsed };
  };
  const h = await harness(t);
  const { runner, claim } = await claimed(h);
  const body = Buffer.alloc(MAX_STORED_BYTES, 0x20); // not a report: only the receiving is measured
  const received = MAX_STORED_BYTES - 4 * 1024 * 1024;
  const before = live();
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, body));
  for (let sent = 0; sent < received; sent += 1024 * 1024) await upload.write(body.subarray(sent, sent + 1024 * 1024));
  const spool = () => h.spoolFiles().map(n => statSync(join(h.dataDir, "spool", n)).size)[0] ?? 0;
  await until(() => spool() >= received, "12 MiB in the spool file");
  const during = live();
  const MiB = 1024 * 1024;
  // This process is both the client and the API: `body` itself was counted in `before`.
  assert.ok(during.arrayBuffers - before.arrayBuffers < 2 * MiB, `array buffers grew by ${((during.arrayBuffers - before.arrayBuffers) / MiB).toFixed(1)} MiB`);
  assert.ok(during.heapUsed - before.heapUsed < 8 * MiB, `heap grew by ${((during.heapUsed - before.heapUsed) / MiB).toFixed(1)} MiB`);
  upload.destroy();
  await until(() => h.api.processing!.capacity.downstream === 0, "the release");
});

// ---------------------------------------------------------------- F057: disconnects, spool completion and cleanup

test("F057 (unit): an abort while receiving removes the spool file only after its writer has closed; the reservation is then fully released", async t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-capacity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const capacity = new Capacity(dir);
  for (let round = 0; round < 10; round++) {
    const reservation = capacity.admit(`${round}`.padStart(32, "a"), 1000);
    assert.ok(typeof reservation === "object");
    const body = new PassThrough();
    const receiving = reservation.receive(body);
    body.write(Buffer.alloc(400, 0x61));
    await until(() => existsSync(reservation.spoolPath), "the spool file");
    assert.equal(reservation.abortReceiving(), true);
    // Asked, not done: receive() removes the file once the pipeline settled and the writer closed.
    assert.equal(reservation.phase, "receiving");
    assert.equal(await receiving, false);
    assert.equal(reservation.phase, "released");
    assert.equal(existsSync(reservation.spoolPath), false);
    assert.deepEqual([capacity.receiving, capacity.downstream, capacity.bytes, capacity.reservedAttempts, capacity.leaked.length], [0, 0, 0, 0, 0]);
  }
  // Complete bodies: an abort after the last byte changes nothing.
  const done = capacity.admit("b".repeat(32), 10) as Exclude<ReturnType<Capacity["admit"]>, string>;
  const body = new PassThrough();
  const receiving = done.receive(body);
  body.end(Buffer.alloc(10, 0x62));
  assert.equal(await receiving, true);
  assert.equal(done.abortReceiving(), false);
  assert.deepEqual([done.phase, existsSync(done.spoolPath)], ["received", true]);
  done.release();
});

test("F057: a disconnect after the whole body arrived but before its spool file is complete does not remove the input; it is validated and published", async t => {
  const hold = gate();
  const h = await harness(t, { processing: { hooks: { bodyComplete: () => hold.wait() } } });
  const p = h.api.processing!;
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  upload.end(bytes);
  await hold.reached; // every byte counted; the last chunk not yet written to the spool file
  upload.destroy(); // the client goes away in that gap
  await new Promise(r => setTimeout(r, 200)); // the server sees the close
  assert.equal(h.spoolFiles().length, 1, "the complete input is kept");
  hold.open();
  await until(() => p.capacity.receiving === 0, "receiving done");
  // Validation (in the thread) is not one of idle()'s tasks; the downstream slot is released only
  // at P5 (or a refusal), so wait for it before looking at the job.
  await until(() => p.capacity.downstream === 0, "validated, committed and published");
  await p.idle();
  const job = (await h.admin.job(claim.job.id)).job;
  assert.deepEqual([job.state, job.publishedGeneration], ["succeeded", claim.generation], "validated, committed (T6) and published although the client had gone");
  const resend = await runner.result(claim, bytes);
  assert.deepEqual([resend.status, resend.body.published], [200, "attempt"]);
  assert.deepEqual([h.spoolFiles(), p.capacity.leaked, p.capacity.downstream, p.capacity.bytes], [[], [], 0, 0]);
});

// F057, the receipt boundary. The body is application-received once Node's request stream has
// ended (every byte delivered into this request's bounded pipeline) or every byte is counted. The
// HTTP parser can be complete earlier: bytes wait in the request's buffer behind backpressure,
// and a socket close destroys the request (Node aborts every request whose response has not been
// sent), so those bytes never reach the pipe. Such an upload is incomplete; the runner, which got
// no answer, resends the same bytes (I10). Buffer sizes follow the stream default high-water mark
// (16 KiB on Windows, 64 KiB on Linux with Node 22), so the sizes below are computed from it.
const HWM = getDefaultHighWaterMark(false);

/** A valid result padded with JSON whitespace to `length` bytes. */
const paddedResult = (claim: Claim, length: number) => {
  const json = resultFor(claim);
  assert.ok(json.length < length);
  return Buffer.concat([json, Buffer.alloc(length - json.length, 0x20)]);
};

/** A harness whose receiving counter holds its first chunk, uncounted, until `hold` opens. */
async function heldCounter(t: Parameters<typeof harness>[0]) {
  const hold = gate();
  let stream: (Readable & { complete?: boolean }) | null = null;
  const h = await harness(t, { processing: { hooks: {
    bodyChunk: async (_attempt, counted, body) => {
      stream = body;
      if (counted === 0) await hold.wait();
    },
  } } });
  return { h, hold, stream: () => stream! };
}

test("F057 receipt boundary: the parser has the whole body but bytes wait in the request's buffer behind backpressure; a disconnect then is an incomplete upload: no file, no reservation, no state change; the resend is accepted", async t => {
  const { h, hold, stream } = await heldCounter(t);
  const p = h.api.processing!;
  const { runner, claim } = await claimed(h);
  // More than the counter's buffer takes, so the pipe pauses the request; then half a buffer more.
  const first = HWM + 4 * 1024, bytes = paddedResult(claim, first + HWM / 2);
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  await upload.write(bytes.subarray(0, first));
  await hold.reached;
  await until(() => stream().readableFlowing === false, "the pipe paused the request (backpressure)");
  upload.end(bytes.subarray(first)); // read by the parser into the paused request's buffer
  await until(() => stream().complete === true && stream().readableLength > 0, "the parser complete with bytes still in the request's buffer");
  const wire = { complete: stream().complete, buffered: stream().readableLength, ended: stream().readableEnded };
  assert.deepEqual(wire, { complete: true, buffered: HWM / 2, ended: false });
  assert.equal(p.capacity.receiving, 1, "not application-received: the stream has not ended, nothing counted");
  upload.destroy(); // the runner goes away now, before any answer
  await until(() => stream().destroyed, "Node destroys the request when its socket closes");
  hold.open();
  await until(() => p.capacity.receiving === 0 && p.capacity.downstream === 0, "the reservation released");
  assert.deepEqual([h.spoolFiles(), p.capacity.leaked, p.capacity.bytes], [[], [], 0], "the incomplete input is removed (after its writer closed)");
  const { job, history } = await h.admin.job(claim.job.id);
  assert.deepEqual([job.state, job.attempt.id, history.map((e: { row: string }) => e.row)], ["running", claim.attempt, ["T1", "T3"]], "no state change");
  assert.ok((await upload.answer) instanceof Error, "the runner got no answer: I10 resends");
  const resend = await runner.result(claim, bytes); // same bytes and digest, the lease still held
  assert.equal(resend.status, 202);
  await p.idle();
  assert.deepEqual([(await h.admin.job(claim.job.id)).job.state, h.spoolFiles()], ["succeeded", []]);
});

test("F057 receipt boundary: the request stream has ended (every byte in the pipeline) but nothing is counted yet; a disconnect then changes nothing: the input is validated and published", async t => {
  const { h, hold, stream } = await heldCounter(t);
  const p = h.api.processing!;
  const { runner, claim } = await claimed(h);
  const bytes = paddedResult(claim, HWM / 2); // fits the counter's buffer: the request is never paused
  const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
  upload.end(bytes);
  await hold.reached;
  await until(() => stream().readableEnded, "the request stream ended");
  assert.equal(p.capacity.receiving, 1, "still receiving: the counter holds the first chunk");
  upload.destroy();
  await until(() => stream().destroyed, "Node destroys the request when its socket closes");
  await new Promise(r => setTimeout(r, 100));
  assert.equal(h.spoolFiles().length, 1, "the application-received input is kept");
  hold.open();
  await until(() => p.capacity.downstream === 0, "validated, committed and published");
  await p.idle();
  const job = (await h.admin.job(claim.job.id)).job;
  assert.deepEqual([job.state, job.publishedGeneration], ["succeeded", claim.generation], "published although the client had gone before anything was counted");
  const resend = await runner.result(claim, bytes);
  assert.deepEqual([resend.status, resend.body.published], [200, "attempt"]);
  assert.deepEqual([h.spoolFiles(), p.capacity.leaked, p.capacity.bytes], [[], [], 0]);
});

test("F057: repeated uploads aborted mid-body leave no spool file, no leaked file and no reservation; the next upload is accepted", async t => {
  const h = await harness(t);
  const p = h.api.processing!;
  const { runner, claim } = await claimed(h);
  const bytes = resultFor(claim);
  for (let n = 0; n < 25; n++) {
    const upload = openUpload(runner.url, resultPath(claim), runner.resultHeaders(claim, bytes));
    await upload.write(bytes.subarray(0, 1 + ((n * 97) % (bytes.length - 2))));
    await until(() => h.spoolFiles().length === 1 || p.capacity.receiving === 1, "receiving");
    upload.destroy();
    await until(() => p.capacity.downstream === 0 && p.capacity.receiving === 0, `release ${n}`);
    assert.deepEqual([h.spoolFiles(), p.capacity.leaked, p.capacity.reservedAttempts], [[], [], 0], `round ${n}`);
  }
  assert.equal((await h.admin.job(claim.job.id)).job.state, "running");
  assert.equal((await runner.result(claim, bytes)).status, 202);
});
