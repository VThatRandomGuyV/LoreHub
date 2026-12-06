/**
 * Fault points for the crash tests of stage 4a (A34.2, A35.6, A35.11, A35.13). Tests only.
 *
 * `LOREHUB_TEST_FAULT=<point>[:<action>[:<times>]][,<point>…]` in the API's environment arms one
 * point, or several (comma-separated). With `times`, only the first `times` hits of that point act
 * (counted per thread), later ones pass: a disk that fails a few times, then recovers.
 *
 * - action `block` (the default): at the point, the process writes `LOREHUB_FAULT <point>` to
 *   stdout (synchronously, from whichever thread is there) and blocks that thread for good, so
 *   the test can kill the process exactly there;
 * - `throw`: the point throws (a publisher bug, or a thread crash when it is in the thread);
 * - `exit`: the thread or process exits at once (`process.exit` inside the publisher thread
 *   ends only the thread);
 * - `hang`: the thread spins without returning (the publisher's 60 s timeout, which tests lower);
 * - `eperm`, `eio`: the point throws a filesystem error with that code, as a failing `unlink` or
 *   `fsync` would (at `release`, `release-sync` and `recovery-sync`, the filesystem calls of
 *   publication's cleanup and of recovery; elsewhere it is an unexpected error).
 *
 * Unset, nothing happens. A fault can only stop or crash the API; it cannot skip a check.
 */
import { writeSync } from "node:fs";

export const FAULT_ENV = "LOREHUB_TEST_FAULT";

export type FaultPoint =
  /** Main thread: the body is received (spool file complete), before validation and T6. */
  | "received"
  /** Thread: during validation. */
  | "validate"
  /** Main thread: T6 committed (P1), before the publisher gets the job. */
  | "P1"
  /** Thread: the lock's staging file is written, not linked (PD-15). */
  | "lock-staged"
  /** Thread: the lock is linked, its staging name not yet removed. */
  | "lock-linked"
  /** Thread: the lock is held (P2), nothing published. */
  | "P2"
  /** Thread: the temporary file G is complete (P3, before the rename). */
  | "P3"
  /** Thread: the rename happened, the lock is still held. */
  | "renamed"
  /** Main thread: publication returned (P4 done), before P5 commits. */
  | "P4"
  /** Thread: during a reconciliation or recovery read. */
  | "observe"
  /** Thread: publication's cleanup removes the lock (or a staging file) of G. */
  | "release"
  /** Thread: publication's cleanup syncs a directory. */
  | "release-sync"
  /** Recovery syncs a directory, after a removal or as its durability barrier (F053): in the thread (in process) or on the main thread (start-up). */
  | "recovery-sync";

export type FaultAction = "block" | "throw" | "exit" | "hang" | "eperm" | "eio";

export interface Fault {
  point: FaultPoint;
  action: FaultAction;
  /** Only the first `times` hits act (counted per thread); unset: every hit. */
  times?: number;
}

/** One fault, or several at different points. */
export type Faults = Fault | readonly Fault[];

const POINTS = new Set<FaultPoint>(["received", "validate", "P1", "lock-staged", "lock-linked", "P2", "P3", "renamed", "P4", "observe", "release", "release-sync", "recovery-sync"]);
const ACTIONS = new Set<FaultAction>(["block", "throw", "exit", "hang", "eperm", "eio"]);

export function parseFault(value: string | undefined): Fault[] | null {
  if (!value) return null;
  return value.split(",").map(one => {
    const [point, action = "block", times] = one.split(":");
    if (!POINTS.has(point as FaultPoint) || !ACTIONS.has(action as FaultAction) || (times !== undefined && !/^[1-9][0-9]{0,5}$/.test(times))) {
      throw new Error(`${FAULT_ENV}: unknown fault ${JSON.stringify(one)}`);
    }
    return { point: point as FaultPoint, action: action as FaultAction, ...(times !== undefined && { times: Number(times) }) };
  });
}

const listOf = (faults: Faults | null | undefined): readonly Fault[] => !faults ? [] : Array.isArray(faults) ? faults as readonly Fault[] : [faults as Fault];

/** Whether any of `points` is armed. */
export function armed(faults: Faults | null | undefined, ...points: FaultPoint[]): boolean {
  return listOf(faults).some(f => points.includes(f.point));
}

/** Hits so far, per fault (per thread: each thread has its own copy of the faults). */
const hits = new WeakMap<Fault, number>();

export class InjectedFault extends Error {
  constructor(point: string) {
    super(`injected fault at ${point}`);
    this.name = "InjectedFault";
  }
}

/** Triggers each fault armed for `point` (in order), unless its `times` are used up. */
export function hit(faults: Faults | null | undefined, point: FaultPoint): void {
  for (const fault of listOf(faults)) {
    if (fault.point !== point) continue;
    if (fault.times !== undefined) {
      const n = (hits.get(fault) ?? 0) + 1;
      hits.set(fault, n);
      if (n > fault.times) continue;
    }
    act(fault, point);
  }
}

function act(fault: Fault, point: FaultPoint): void {
  switch (fault.action) {
    case "block": {
      writeSync(1, `LOREHUB_FAULT ${point}\n`);
      const cell = new Int32Array(new SharedArrayBuffer(4));
      for (;;) Atomics.wait(cell, 0, 0);
    }
    // falls through (unreachable)
    case "throw":
      throw new InjectedFault(point);
    case "exit":
      process.exit(70);
    // falls through (unreachable)
    case "hang":
      for (;;) { /* spin: only terminate() ends this */ }
    // falls through (unreachable)
    case "eperm":
    case "eio":
      throw Object.assign(new Error(`${fault.action.toUpperCase()}: injected at ${point}`), { code: fault.action.toUpperCase() });
  }
}
