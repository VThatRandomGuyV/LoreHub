/**
 * Fault points for the crash tests of stage 4a (A34.2, A35.6, A35.11, A35.13). Tests only.
 *
 * `LOREHUB_TEST_FAULT=<point>[:<action>]` in the API's environment arms one point:
 *
 * - action `block` (the default): at the point, the process writes `LOREHUB_FAULT <point>` to
 *   stdout (synchronously, from whichever thread is there) and blocks that thread for good, so
 *   the test can kill the process exactly there;
 * - `throw`: the point throws (a publisher bug, or a thread crash when it is in the thread);
 * - `exit`: the thread or process exits at once (`process.exit` inside the publisher thread
 *   ends only the thread);
 * - `hang`: the thread spins without returning (the publisher's 60 s timeout, which tests lower);
 * - `eperm`, `eio`: the point throws a filesystem error with that code, as a failing `unlink` or
 *   `fsync` would (only at `release` and `release-sync`, the cleanup's filesystem calls).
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
  | "release-sync";

export type FaultAction = "block" | "throw" | "exit" | "hang" | "eperm" | "eio";

export interface Fault { point: FaultPoint; action: FaultAction }

const POINTS = new Set<FaultPoint>(["received", "validate", "P1", "lock-staged", "lock-linked", "P2", "P3", "renamed", "P4", "observe", "release", "release-sync"]);
const ACTIONS = new Set<FaultAction>(["block", "throw", "exit", "hang", "eperm", "eio"]);

export function parseFault(value: string | undefined): Fault | null {
  if (!value) return null;
  const [point, action = "block"] = value.split(":");
  if (!POINTS.has(point as FaultPoint) || !ACTIONS.has(action as FaultAction)) throw new Error(`${FAULT_ENV}: unknown fault ${JSON.stringify(value)}`);
  return { point: point as FaultPoint, action: action as FaultAction };
}

export class InjectedFault extends Error {
  constructor(point: string) {
    super(`injected fault at ${point}`);
    this.name = "InjectedFault";
  }
}

/** Triggers `fault` if it is armed for `point`. */
export function hit(fault: Fault | null, point: FaultPoint): void {
  if (!fault || fault.point !== point) return;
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
