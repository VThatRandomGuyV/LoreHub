/**
 * A deterministic stream of JobStore calls for the multi-process and crash tests (not a test
 * file itself).
 *
 * `Driver` decides each call from a seed and from the answers so far (which job, which token,
 * which verdict), and owns the clock. `perform` executes one call on any JobStore and returns a
 * plain, comparable result (errors included). The same driver run against two stores gives the
 * same calls as long as the stores give the same answers, which is what the tests check: one
 * side is always the in-memory reference store.
 */
import {
  FakeClock, InMemoryJobStore, hashToken,
  type Clock, type JobKey, type JobStore, type PublicationObservation, type ResultOffer, type RunnerInfo, type StoreEvent,
} from "@lorehub/jobs";

export const T0 = Date.UTC(2026, 0, 1);
export const SERVER = "0123456789abcdef";
export const RUNNERS: RunnerInfo[] = [
  { id: "runner-a", servers: [SERVER], processorVersion: "1" },
  { id: "runner-b", servers: [SERVER], processorVersion: "1" },
];
const DIGEST = "d".repeat(64);
const OTHER_GEN = "3".repeat(32);
const CODES = ["lore_unavailable", "timeout", "worker_crashed", "identity_mismatch", "lost"];

export function keyOf(n: number): JobKey {
  return { server: SERVER, repositoryId: "a".repeat(32), revision: (n + 1).toString(16).padStart(64, "0"), baseline: `first-parent:${"c".repeat(64)}`, processorVersion: "1" };
}

export type Call =
  | { m: "enqueue"; key: JobKey }
  | { m: "claim"; runner: RunnerInfo; locked: boolean }
  | { m: "apply"; id: string; event: StoreEvent }
  | { m: "admit"; id: string; offer: ResultOffer }
  | { m: "sweep" }
  | { m: "restart" }
  | { m: "read" };

/** A deterministic random source keyed by a counter, which the tests carry between processes. */
export class CountingRandom {
  count = 0;
  readonly seed: number;
  constructor(seed: number) {
    this.seed = seed;
  }
  readonly next = (bytes: number): Uint8Array => {
    this.count += 1;
    const out = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) out[i] = (this.count * 131 + i * 17 + this.seed) & 0xff;
    out[0] = this.count & 0xff;
    out[1] = (this.count >> 8) & 0xff;
    out[2] = (this.count >> 16) & 0xff;
    return out;
  };
}

/** The whole visible state of a store: every job (rule E projected at the store's now), its history and attempt records. */
export function snapshot(store: JobStore) {
  return store.list().map(job => ({ job, history: store.history(job.id), attempts: store.attempts(job.id) }));
}

const PUBLISHING_UNREAD: PublicationObservation = { report: { kind: "missing" }, lock: { kind: "missing" }, lockPath: "/l", temporaries: [] };

/** Executes one call. Errors are results too (their class and message). */
/**
 * Performs one call. A `restart` is several transactions (R0 in `beginStartup`, then one per R2
 * completion); `completions` stops it after that many completions, to give the states a process
 * killed in the middle of a restart can leave.
 */
export function perform(store: JobStore, call: Call, completions = Infinity): unknown {
  try {
    switch (call.m) {
      case "enqueue": return store.enqueue(call.key);
      case "claim": return store.claim(call.runner, { lockExists: () => call.locked });
      case "apply": return store.apply(call.id, call.event);
      case "admit": return store.admitResult(call.id, call.offer);
      case "sweep": return store.sweep();
      case "read": return snapshot(store);
      case "restart": {
        const observations = new Map(store.list().filter(j => j.state === "publishing").map(j => [j.id, PUBLISHING_UNREAD]));
        const outcome = store.beginStartup(observations, { hostname: "h", pid: 1, isAlive: () => false });
        const done = outcome.kind === "started" ? outcome.recoveries.slice(0, completions).map(plan => store.completeRecovery(plan, plan.decision.actions, plan.decision.barrier)) : [];
        return { outcome, completions: done };
      }
    }
  } catch (error) {
    return { error: `${(error as Error).name}: ${(error as Error).message}` };
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Issued { id: string; token: string; runnerId: string; generation: string }

/** Chooses calls. `observe` must be given each call's result before the next `next`. */
export class Driver {
  readonly clock = new FakeClock(T0);
  readonly #r: () => number;
  readonly #ids: string[] = [];
  readonly #issued: Issued[] = [];
  #keys = 0;

  constructor(seed: number) {
    this.#r = mulberry32(seed);
  }

  #pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.#r() * xs.length)];
  }

  /** The next call; the clock may move first. */
  next(): Call {
    const r = this.#r();
    if (r < 0.12) this.clock.advance(this.#pick([1, 500, 5_000, 30_000, 59_999, 60_000, 61_000, 130_000]));
    const x = this.#r();
    if (this.#ids.length === 0 || x < 0.08) return { m: "enqueue", key: keyOf(this.#keys < 6 && this.#r() < 0.8 ? this.#keys++ : Math.floor(this.#r() * Math.max(1, this.#keys))) };
    const id = this.#pick(this.#ids);
    if (x < 0.28) return { m: "claim", runner: this.#pick(RUNNERS), locked: this.#r() < 0.15 };
    if (x < 0.6) {
      const mine = this.#issued.filter(i => i.id === id);
      const latest = mine.at(-1);
      const use = latest && this.#r() < 0.85 ? latest : mine.length ? this.#pick(mine) : { id, token: "forged", runnerId: "runner-a", generation: OTHER_GEN };
      const runnerId = this.#r() < 0.05 ? "runner-x" : use.runnerId;
      const kind = this.#pick(["heartbeat", "heartbeat", "failure", "commit", "commit", "admit"] as const);
      if (kind === "heartbeat") return { m: "apply", id, event: { kind: "heartbeat", runnerId, token: use.token } };
      if (kind === "failure") return { m: "apply", id, event: { kind: "failure", runnerId, token: use.token, code: this.#pick(CODES) } };
      if (kind === "admit") return { m: "admit", id, offer: { runnerId, token: use.token, digest: DIGEST, reserved: this.#r() < 0.2 } };
      const refused = this.#r() < 0.1;
      return {
        m: "apply", id, event: {
          kind: "result_commit", runnerId, token: use.token, digest: DIGEST,
          verdict: refused ? { kind: "refused", code: "invalid_report" } : {
            kind: "valid", computedDigest: DIGEST,
            envelope: { key: { server: SERVER, repositoryId: "a".repeat(32), revision: this.#revisionOf(id), processorVersion: "1" }, generation: use.generation, baseline: `first-parent:${"c".repeat(64)}` },
          },
        },
      };
    }
    if (x < 0.72) {
      const what = this.#pick(["cancel", "retry", "replace"] as const);
      return { m: "apply", id, event: what === "replace" ? { kind: "replace", currentGeneration: this.#r() < 0.5 ? null : OTHER_GEN } : { kind: what } };
    }
    if (x < 0.9) {
      const generation = this.#issued.filter(i => i.id === id).at(-1)?.generation ?? OTHER_GEN;
      const outcome = this.#pick(["published", "published", "kept", "deferred", "refused", "interrupted"] as const);
      const event: StoreEvent = outcome === "published" ? { kind: "published", generation }
        : outcome === "kept" ? { kind: "kept_existing", generation: OTHER_GEN }
        : outcome === "deferred" ? { kind: "deferred", code: this.#pick(["store_locked", "store_busy"] as const) }
        : outcome === "refused" ? { kind: "publication_refused", code: "store_error" }
        : { kind: "interrupted" };
      return { m: "apply", id, event };
    }
    if (x < 0.95) return { m: "sweep" };
    if (x < 0.97) return { m: "restart" };
    return { m: "read" };
  }

  readonly #revisions = new Map<string, string>();
  #revisionOf(id: string): string {
    return this.#revisions.get(id) ?? "0".repeat(64);
  }

  /** Learns ids and tokens from a call's result. */
  observe(call: Call, result: unknown): void {
    if (call.m === "enqueue") {
      const job = (result as { job?: { id: string; key: JobKey } }).job;
      if (job && !this.#ids.includes(job.id)) {
        this.#ids.push(job.id);
        this.#revisions.set(job.id, job.key.revision);
      }
    }
    if (call.m === "claim" && result && typeof result === "object" && "token" in result) {
      const c = result as { token: string; job: { id: string; attempt: { generation: string; tokenHash: string } } };
      if (hashToken(c.token) !== c.job.attempt.tokenHash) throw new Error("a claim's token does not match its hash");
      this.#issued.push({ id: c.job.id, token: c.token, runnerId: call.runner.id, generation: c.job.attempt.generation });
    }
  }
}

/**
 * A reference run: the first `count` calls of `seed` on an in-memory store. With `partial`, call
 * `count` is then performed too, stopped after `partial` R2 completions (a restart in the middle).
 */
export function reference(seed: number, count: number, randomSeed: number, partial?: number): { store: InMemoryJobStore; clock: Clock; results: unknown[]; calls: Call[] } {
  const driver = new Driver(seed);
  const random = new CountingRandom(randomSeed);
  const store = new InMemoryJobStore({ clock: driver.clock, random: random.next });
  const results: unknown[] = [];
  const calls: Call[] = [];
  for (let i = 0; i < count; i++) {
    const call = driver.next();
    const result = perform(store, call);
    driver.observe(call, result);
    results.push(result);
    calls.push(call);
  }
  if (partial !== undefined) {
    const call = driver.next();
    results.push(perform(store, call, partial));
    calls.push(call);
  }
  return { store, clock: driver.clock, results, calls };
}
