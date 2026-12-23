// What a merge brought in (issue #79), over made-up histories: no server, no SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorTally, mergedRevisions, type MergeLimits } from "../src/merges.ts";
import type { RevisionWithMetadata } from "../src/sdk.ts";

const ZERO = "0".repeat(64);
const id = (name: string) => Buffer.from(name).toString("hex").padEnd(64, "f");

/** `name: parents`, oldest first. A revision's number is one more than its highest parent's, as in Lore. */
type Graph = Record<string, string[]>;

function repository(graph: Graph, numbers: Record<string, number> = {}) {
  const all = new Map<string, RevisionWithMetadata>();
  for (const [name, parents] of Object.entries(graph)) {
    const number = numbers[name] ?? 1 + Math.max(0, ...parents.map(p => all.get(id(p))!.revisionNumber));
    all.set(id(name), { revision: id(name), revisionNumber: number, parents: [parents[0] ? id(parents[0]) : ZERO, parents[1] ? id(parents[1]) : ZERO], metadata: { message: name } });
  }
  const reads: Array<[string, number]> = [];
  /** Along first parents, as Lore's history. */
  const history = (from: string, length: number) => {
    const line: RevisionWithMetadata[] = [];
    for (let r = all.get(from); r && line.length < length; r = all.get(r.parents[0]!)) line.push(r);
    return line;
  };
  const read = async (from: string, length: number) => {
    const line = history(from, length);
    reads.push([String(line[0]!.metadata.message), length]);
    return line;
  };
  return { reads, read, line: (name: string, length = 1000) => history(id(name), length), graph };
}

const names = (revisions: RevisionWithMetadata[]) => revisions.map(r => String(r.metadata.message));

async function broughtIn(repo: ReturnType<typeof repository>, merge: string, limits?: MergeLimits, now?: () => number) {
  const [found] = await mergedRevisions(repo.line(merge, 31), 1, repo.read, limits, now);
  return [names(found!.merged), found!.complete];
}

test("an everyday merge: someone's own commits, merged with what others pushed in the meantime", async () => {
  // `lore sync`: the first parent is what was on the server, the second the person's own commits.
  const repo = repository({ base: [], theirs: ["base"], mine1: ["base"], mine2: ["mine1"], merge: ["theirs", "mine2"], after: ["merge"] });
  assert.deepEqual(await broughtIn(repo, "merge"), [["mine2", "mine1"], true]);
  assert.deepEqual(repo.reads, [["mine2", 4]], "one short read");
  const [found] = await mergedRevisions(repo.line("after"), 5, repo.read);
  assert.deepEqual([found!.revision, names(found!.merged)], [id("merge"), ["mine2", "mine1"]], "the merge among a page of history");
});

test("a merge that brings in nothing: the second parent is already part of the first one's history", async () => {
  const repo = repository({ base: [], a: ["base"], b: ["a"], merge: ["b", "a"], same: ["merge", "merge"] });
  assert.deepEqual(await broughtIn(repo, "merge"), [[], true]);
  assert.deepEqual(await broughtIn(repo, "same"), [[], true]);
});

test("main merged into a branch and the branch into main: main's own revisions aren't counted", async () => {
  const repo = repository({
    base: [], main1: ["base"], work1: ["base"], work2: ["work1"], update: ["work2", "main1"], work3: ["update"], main2: ["main1"], merge: ["main2", "work3"],
  });
  assert.deepEqual(await broughtIn(repo, "merge"), [["work3", "update", "work2", "work1"], true]);
  assert.deepEqual(await broughtIn(repo, "update"), [["main1"], true]);
});

test("criss-cross merges, and a line that was merged once already", async () => {
  const repo = repository({
    base: [], a1: ["base"], b1: ["base"], a2: ["a1", "b1"], b2: ["b1", "a1"], a3: ["a2"], b3: ["b2"], merge: ["a3", "b3"], b4: ["b3"], again: ["merge", "b4"],
  });
  assert.deepEqual(await broughtIn(repo, "merge"), [["b3", "b2"], true], "b1 came in with a2 before");
  assert.deepEqual(await broughtIn(repo, "again"), [["b4"], true], "only what is new since the last merge");
});

test("the same answer as a full search, for histories of any shape", async () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let merges = 0, brought = 0;
  for (let round = 0; round < 150; round++) {
    const graph: Graph = { r0: [] };
    for (let i = 1; i < 40; i++) {
      const pick = () => `r${Math.max(0, i - 1 - random(6))}`;
      graph[`r${i}`] = random(3) === 0 ? [pick(), pick()] : [pick()];
    }
    const repo = repository(graph);
    const behind = (name: string, seen = new Set<string>()): Set<string> => { if (!seen.has(name)) { seen.add(name); for (const p of graph[name]!) behind(p, seen); } return seen; };
    const line = repo.line("r39");
    const found = await mergedRevisions(line, line.length, repo.read);
    assert.deepEqual(found.map(f => f.revision), line.filter(r => graph[String(r.metadata.message)]!.length === 2).map(r => r.revision));
    for (const [i, name] of names(line).filter(n => graph[n]!.length === 2).entries()) {
      const first = behind(graph[name]![0]!), expected = [...behind(graph[name]![1]!)].filter(r => !first.has(r)).sort();
      assert.deepEqual([names(found[i]!.merged).sort(), found[i]!.complete], [expected, true], `round ${round}, ${name}`);
      merges++; brought += expected.length;
    }
  }
  assert.ok(merges > 500 && brought > 500, `${merges} merges with ${brought} revisions`);
});

/** A branch of `own` revisions, merged after `others` revisions on main. */
const longBranch = (own: number, others: number) => {
  const graph: Graph = { base: [] };
  for (let i = 1; i <= others; i++) graph[`main${i}`] = [i === 1 ? "base" : `main${i - 1}`];
  for (let i = 1; i <= own; i++) graph[`own${i}`] = [i === 1 ? "base" : `own${i - 1}`];
  return repository({ ...graph, merge: [others ? `main${others}` : "base", `own${own}`] });
};

test("a long branch is read in growing steps, and within the limits counted to the end", async () => {
  const repo = longBranch(300, 200);
  const [merged, complete] = await broughtIn(repo, "merge") as [string[], boolean];
  assert.deepEqual([merged.length, merged[0], merged.at(-1), complete], [300, "own300", "own1", true]);
  assert.ok(repo.reads.length <= 10, `${repo.reads.length} reads`);
  assert.ok(repo.reads.every(([, length]) => length <= 100));
});

test("a walk that reaches a limit says what it knows, and that there may be more", async () => {
  const limits = { perMerge: 1000, perRequest: 2000, timeMs: 5000 };
  // Only the merged side is ahead: every revision visited so far came in through the merge.
  const ahead = longBranch(400, 0);
  const [some, complete] = await broughtIn(ahead, "merge", { ...limits, perMerge: 100 }) as [string[], boolean];
  assert.deepEqual([some[0], some.length, complete], ["own400", 100, false]);
  assert.equal(ahead.reads.reduce((n, [, length]) => n + length, 0), 100, "never more than the limit");
  // The merged side is far behind: its revisions might be part of the first parent's history.
  assert.deepEqual(await broughtIn(longBranch(3, 400), "merge", { ...limits, perMerge: 100 }), [[], false]);
  // The limit for one request covers all its merges. Long ones leave enough for the everyday ones after them.
  const many: Graph = { base: [] };
  for (let i = 1; i <= 5; i++) {
    const before = i === 1 ? "base" : `merge${i - 1}`;
    for (let k = 1; k <= (i > 3 ? 80 : 1); k++) many[`own${i}.${k}`] = [k === 1 ? before : `own${i}.${k - 1}`];
    many[`main${i}`] = [before]; many[`merge${i}`] = [`main${i}`, `own${i}.${i > 3 ? 80 : 1}`];
  }
  const repo = repository(many);
  const page = await mergedRevisions(repo.line("merge5"), 100, repo.read, { perMerge: 60, perRequest: 100, timeMs: 5000 });
  assert.deepEqual(page.map(m => [m.merged.length, m.complete]), [[60, false], [16, false], [1, true], [1, true], [1, true]]);
  assert.ok(repo.reads.reduce((n, [, length]) => n + length, 0) <= 100);
  // Time: nothing more is read after the deadline.
  let clock = 0;
  const slow = longBranch(400, 0);
  const [early, done] = await broughtIn(slow, "merge", limits, () => (clock += 1000)) as [string[], boolean];
  assert.ok(early.length > 0 && early.length < 400 && !done, `${early.length} revisions`);
});

test("numbers that contradict the history: nothing is claimed", async () => {
  const graph = { base: [], a: ["base"], b: ["base"], b2: ["b"], b3: ["b2"], merge: ["a", "b3"] };
  assert.deepEqual(await broughtIn(repository(graph, { b: 9 }), "merge"), [["b3", "b2", "b"], true], "numbers may skip");
  assert.deepEqual(await broughtIn(repository(graph, { b: 9, b2: 3 }), "merge"), [[], false], "but a parent's is always lower");
});

test("authors: most commits first, then by name; commits without a name are counted together, last among equals", () => {
  assert.deepEqual(authorTally(["Ben", null, "Ann", "Cy", "Cy", null, "Ben", "Cy"]), [
    { name: "Cy", commits: 3 }, { name: "Ben", commits: 2 }, { name: null, commits: 2 }, { name: "Ann", commits: 1 },
  ]);
  assert.deepEqual(authorTally([]), []);
});
