/**
 * The API host's clock (section 6.3). A store reads `now` once per transaction; runner clocks
 * are never used. Times are milliseconds since the Unix epoch.
 */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** A clock that moves only when told to: deterministic tests of leases, backoff and expiry. */
export class FakeClock implements Clock {
  #now: number;

  constructor(start = Date.UTC(2026, 0, 1)) {
    FakeClock.#check(start);
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  /** Moves forward by `ms` (0 allowed). The API's clock never runs backwards in these tests. */
  advance(ms: number): number {
    FakeClock.#check(ms);
    this.#now += ms;
    return this.#now;
  }

  /** Moves to `time`, which must not be earlier than now. */
  set(time: number): number {
    FakeClock.#check(time);
    if (time < this.#now) throw new RangeError("a FakeClock does not move backwards");
    this.#now = time;
    return this.#now;
  }

  static #check(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`not a time in milliseconds: ${value}`);
  }
}
