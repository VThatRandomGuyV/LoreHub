/**
 * Which JobStore the stage 2 suite runs against (not a test file itself). The default is the
 * in-memory store. `@lorehub/jobs-sqlite`'s tests select the SQLite store with `useHarness` and
 * then import the stage 2 test files, so the same files, with the same assertions, run against
 * both stores (A33.9).
 *
 * A harness may also cross-check the pure tests: `helpers.step` and `helpers.admit` pass every
 * transition and admission they compute (or the error they throw) to `checkStep` and
 * `checkAdmission`, which run the same event through the store and compare.
 */
import { InMemoryJobStore, type Admission, type Clock, type Job, type JobStore, type LifecycleEvent, type ResultOffer, type TransitionResult } from "../src/index.ts";

export interface StoreOptions {
  clock: Clock;
  random?: (bytes: number) => Uint8Array;
}

export type StepOutcome = { result: TransitionResult } | { error: unknown };

export interface StoreHarness {
  readonly name: string;
  /** A new, empty store. */
  create(options: StoreOptions): JobStore;
  /** `job`: the input (a plain copy); `outcome`: what the pure transition returned or threw. */
  checkStep?(job: Job, event: LifecycleEvent, now: number, outcome: StepOutcome): void;
  checkAdmission?(job: Job, offer: ResultOffer, now: number, admission: Admission): void;
}

export const memoryHarness: StoreHarness = Object.freeze({
  name: "memory",
  create: (options: StoreOptions) => new InMemoryJobStore(options),
});

let current: StoreHarness = memoryHarness;

export function useHarness(harness: StoreHarness): void {
  current = harness;
}

export function harness(): StoreHarness {
  return current;
}
