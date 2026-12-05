/** Shared fixtures for the @lorehub/jobs tests (not a test file itself). */
import assert from "node:assert/strict";
import {
  admitResult, createJob, hashToken, transition,
  type Admission, type Answer, type Job, type JobKey, type LifecycleEvent, type ResultOffer, type ResultVerdict, type RunnerInfo, type TransitionResult,
} from "../src/index.ts";
import { harness } from "./harness.ts";

export const T0 = Date.UTC(2026, 0, 1);
export const SEC = 1000;
export const MIN = 60 * SEC;

export const KEY: JobKey = Object.freeze({
  server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: "b".repeat(64),
  baseline: `first-parent:${"c".repeat(64)}`, processorVersion: "1",
});
export const RUNNER: RunnerInfo = Object.freeze({ id: "runner-a", servers: [KEY.server], processorVersion: "1" });
export const OTHER_RUNNER: RunnerInfo = Object.freeze({ id: "runner-b", servers: [KEY.server], processorVersion: "1" });
export const GEN = "1".repeat(32);
export const GEN2 = "2".repeat(32);
export const GEN3 = "3".repeat(32);
export const TOKEN = "token-of-attempt-1";
export const DIGEST = "d".repeat(64);
export const DIGEST2 = "e".repeat(64);

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/**
 * Applies an event to a frozen copy and checks the input was not mutated. The store harness may
 * cross-check the transition (or the error it throws) through its store (harness.ts).
 */
export function step(job: Job, event: LifecycleEvent, now: number): TransitionResult {
  const before = structuredClone(job);
  let r: TransitionResult;
  try {
    r = transition(deepFreeze(job), event, now);
  } catch (error) {
    harness().checkStep?.(structuredClone(before), event, now, { error });
    throw error;
  }
  assert.deepEqual(job, before, "transition mutated its input");
  harness().checkStep?.(structuredClone(before), event, now, { result: r });
  return r;
}

export function newJob(now = T0): Job {
  return createJob("1", KEY, now).job;
}

export function claimEvent(opts: { runner?: RunnerInfo; token?: string; generation?: string; attemptId?: string; lockPresent?: boolean } = {}): LifecycleEvent {
  return {
    kind: "claim", runner: opts.runner ?? RUNNER, lockPresent: opts.lockPresent ?? false,
    attemptId: opts.attemptId ?? "attempt-1", generation: opts.generation ?? GEN, tokenHash: hashToken(opts.token ?? TOKEN),
  };
}

/** A job in `running`, claimed at `now` by RUNNER with TOKEN and GEN (plus counter overrides applied before the claim). */
export function runningJob(now = T0, over: Partial<Job> = {}): Job {
  const r = transition({ ...newJob(now), ...over }, claimEvent(), now);
  assert.equal(r.row, "T3");
  return r.job;
}

export function validVerdict(job: Job, over: Partial<{ generation: string; baseline: string; digest: string; key: Job["key"] }> = {}): ResultVerdict {
  const key = over.key ?? job.key;
  return {
    kind: "valid",
    envelope: {
      key: { server: key.server, repositoryId: key.repositoryId, revision: key.revision, processorVersion: key.processorVersion },
      generation: over.generation ?? job.attempt!.generation,
      baseline: over.baseline ?? job.key.baseline,
    },
    computedDigest: over.digest ?? DIGEST,
  };
}

export function commitEvent(job: Job, over: { token?: string; runnerId?: string; digest?: string; verdict?: ResultVerdict } = {}): LifecycleEvent {
  return {
    kind: "result_commit", runnerId: over.runnerId ?? RUNNER.id, token: over.token ?? TOKEN,
    digest: over.digest ?? DIGEST, verdict: over.verdict ?? validVerdict(job),
  };
}

/** A job in `publishing` (T6 from runningJob). */
export function publishingJob(now = T0, over: Partial<Job> = {}): Job {
  const running = runningJob(now, over);
  const r = transition(running, commitEvent(running), now + SEC);
  assert.equal(r.row, "T6");
  return r.job;
}

export const heartbeat = (token = TOKEN, runnerId = RUNNER.id): LifecycleEvent => ({ kind: "heartbeat", runnerId, token });
export const failure = (code: string, token = TOKEN, runnerId = RUNNER.id): LifecycleEvent => ({ kind: "failure", runnerId, token, code });
export const offer = (opts: { token?: string; runnerId?: string; digest?: string; reserved?: boolean } = {}): ResultOffer =>
  ({ runnerId: opts.runnerId ?? RUNNER.id, token: opts.token ?? TOKEN, digest: opts.digest ?? DIGEST, reserved: opts.reserved ?? false });

/** Result admission on a frozen copy: checks that it is read-only (the input is never changed). */
export function admit(job: Job, request: ResultOffer, now: number): Admission {
  const before = structuredClone(job);
  const a = admitResult(deepFreeze(job), request, now);
  assert.deepEqual(job, before, "admission mutated its input");
  harness().checkAdmission?.(structuredClone(before), request, now, a);
  return a;
}

export function assertAnswer(actual: Answer | null, expected: Partial<Answer> | null): void {
  if (expected === null) return assert.equal(actual, null);
  assert.ok(actual, "expected an answer");
  for (const [k, v] of Object.entries(expected)) assert.deepEqual((actual as unknown as Record<string, unknown>)[k], v, `answer.${k}`);
  if (!("code" in expected)) assert.equal(actual.code, undefined, "answer.code");
}
