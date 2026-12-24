/**
 * What a merge brought in: the revisions that belong to its history and not to its first parent's
 * (issue #79). Lore's history follows first parents only, so a page of it leaves them out.
 *
 * Lore has no call for this. It is worked out from the revisions themselves, the way Git does for
 * `first..second`: both sides are visited from the highest revision number down, and each revision
 * is marked with the sides that lead to it. A revision's number is higher than its parents', which
 * is checked for every step taken, so when a revision is visited everything that could lead to it
 * already was, and its marks are final. The walk is over once the merged side has nothing left of
 * its own. Nested and criss-cross merges need nothing special.
 *
 * Every walk is bounded (MERGE_LIMITS). One that stops early still knows that the revisions it had
 * finished with came in through the merge: `complete: false` means "at least this many".
 */
import type { RevisionWithMetadata } from "./sdk.ts";

export interface MergeLimits {
  /** Revisions asked of Lore for one merge. */
  perMerge: number;
  /** Revisions asked of Lore for all the merges of one request. */
  perRequest: number;
  /** No further read starts this long after the first. */
  timeMs: number;
}

/** On a local server a read takes about 4 ms, and 0.5 ms for each revision (docs/lore-sdk-browsing.md). */
export const MERGE_LIMITS: MergeLimits = { perMerge: 1000, perRequest: 2000, timeMs: 5000 };

/** The first read of a line of history, enough for an everyday merge; each further one doubles. */
const FIRST_READ = 4;
const LONGEST_READ = 100;
/** What each merge still to come keeps of the request's limit, so that a very long one doesn't leave everyday ones uncounted. */
const KEPT_FOR_EACH = 8;

/** `revision` and the ones before it along first parents, newest first, at most `length`. */
export type ReadHistory = (revision: string, length: number) => Promise<RevisionWithMetadata[]>;

export interface WalkedMerge {
  /** The merge. */
  revision: string;
  /** The revisions it brought in, highest number first. */
  merged: RevisionWithMetadata[];
  /** false: a limit was reached, or the revisions' numbers contradict their parents. There may be more. */
  complete: boolean;
}

const ZERO = /^0*$/;
const parentsOf = (r: RevisionWithMetadata) => r.parents.filter(p => !ZERO.test(p));

/** The revisions read so far, shared by the merges of one request, and what may still be read. */
class Revisions {
  private readonly known = new Map<string, RevisionWithMetadata>();
  /** Where a line of history was left off: how much to read from there. */
  private readonly continued = new Map<string, number>();
  private readonly read: ReadHistory;
  private readonly now: () => number;
  private readonly deadline: number;
  private left: number;
  private leftForMerge = 0;
  private readonly perMerge: number;

  constructor(read: ReadHistory, limits: MergeLimits, now: () => number) {
    this.read = read;
    this.now = now;
    this.deadline = now() + limits.timeMs;
    this.left = limits.perRequest;
    this.perMerge = limits.perMerge;
  }

  keep(line: RevisionWithMetadata[]): void {
    for (const r of line) this.known.set(r.revision, r);
    const last = line.at(-1);
    const next = last && parentsOf(last)[0];
    if (next !== undefined) this.continued.set(next, Math.min(LONGEST_READ, 2 * line.length));
  }

  /** `after`: how many merges are still to come in this request. */
  startMerge(after: number): void { this.leftForMerge = Math.min(this.perMerge, this.left - KEPT_FOR_EACH * after); }

  /** null: a limit is reached, and it isn't known yet. */
  async get(revision: string): Promise<RevisionWithMetadata | null> {
    if (!this.known.has(revision)) {
      const length = Math.min(this.continued.get(revision) ?? FIRST_READ, this.left, this.leftForMerge);
      if (length < 1 || this.now() >= this.deadline) return null;
      this.left -= length;
      this.leftForMerge -= length;
      this.keep(await this.read(revision, length));
    }
    return this.known.get(revision) ?? null;
  }
}

/** Which of a merge's sides lead to a revision. */
const FIRST = 1, MERGED = 2;

async function walk(merge: RevisionWithMetadata, revisions: Revisions): Promise<WalkedMerge> {
  const merged: RevisionWithMetadata[] = [];
  const marks = new Map<string, number>();
  /** Read, not visited yet. */
  const open = new Map<string, RevisionWithMetadata>();
  const stopped = { revision: merge.revision, merged, complete: false };
  /** Marks the parents of `child`; false when one can't be read, or isn't numbered below `child`. */
  const follow = async (child: RevisionWithMetadata, markOf: (parent: number) => number): Promise<"ok" | "limit" | "numbers"> => {
    for (const [i, hash] of parentsOf(child).entries()) {
      const parent = await revisions.get(hash);
      if (parent === null) return "limit";
      if (parent.revisionNumber >= child.revisionNumber) return "numbers";
      if (!marks.has(hash)) open.set(hash, parent);
      marks.set(hash, (marks.get(hash) ?? 0) | markOf(i));
    }
    return "ok";
  };
  let step = await follow(merge, parent => (parent === 0 ? FIRST : MERGED));
  while (step === "ok") {
    let next: RevisionWithMetadata | null = null;
    let pending = false;
    for (const r of open.values()) {
      if (next === null || r.revisionNumber > next.revisionNumber) next = r;
      pending ||= marks.get(r.revision) === MERGED;
    }
    if (next === null || !pending) return { ...stopped, complete: true };
    open.delete(next.revision);
    const mark = marks.get(next.revision)!;
    if (mark === MERGED) merged.push(next);
    step = await follow(next, () => mark);
  }
  // With numbers that contradict the history, nothing the walk concluded from them holds.
  return step === "numbers" ? { ...stopped, merged: [] } : stopped;
}

/**
 * What each merge (a revision with a second parent) among the first `count` revisions of `line`
 * brought in, in that order. `line` is a line of history already read, newest first.
 */
export async function mergedRevisions(
  line: RevisionWithMetadata[], count: number, read: ReadHistory, limits: MergeLimits = MERGE_LIMITS, now: () => number = () => performance.now(),
): Promise<WalkedMerge[]> {
  const revisions = new Revisions(read, limits, now);
  revisions.keep(line);
  const merges = line.slice(0, count).filter(r => parentsOf(r).length > 1);
  const out: WalkedMerge[] = [];
  for (const [i, r] of merges.entries()) {
    revisions.startMerge(merges.length - 1 - i);
    out.push(await walk(r, revisions));
  }
  return out;
}

/** How many revisions each recorded name has, most first; null: no name that may be shown. */
export function authorTally(names: Iterable<string | null>): Array<{ name: string | null; commits: number }> {
  const tally = new Map<string | null, number>();
  for (const name of names) tally.set(name, (tally.get(name) ?? 0) + 1);
  return [...tally].map(([name, commits]) => ({ name, commits }))
    .sort((a, b) => b.commits - a.commits || (a.name === null ? 1 : b.name === null ? -1 : a.name.localeCompare(b.name)));
}
