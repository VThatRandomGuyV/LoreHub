// The replay coverage oracle (scripts/g15/unreal-config-oracle.ts): matched, missing, spurious and
// uncheckable keys are counted apart, by exact identity, on the differ's own output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFile, emptyCoverage } from "../../../scripts/g15/unreal-config-oracle.ts";
import { diffBytes } from "../src/index.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const run = (a: string, b: string, records = diffBytes(enc(a), enc(b)).records!) => {
  const cov = emptyCoverage();
  checkFile(a, b, records, cov);
  return cov;
};

test("the differ's records cover every changed key, and nothing else", () => {
  const a = "[S]\nA=1\nB=2\n+L=x\n[T]\nC=3\n";
  const b = "[s]\nA=5\n+L=x\n+L=y\n[T]\nC=3\n[U]\nD=4\n";
  assert.deepEqual(run(a, b), { changedKeys: 4, matched: 4, missing: 0, notListed: 0, spurious: 0, uncheckable: 0, records: 4, recordsSkipped: 0 });
});

test("keys past the change limit are not listed, not missing", () => {
  const keys = (v: string) => Array.from({ length: 12 }, (_, i) => `K${i}=${v}`).join("\n");
  const a = `[S]\n${keys("1")}\n`, b = `[S]\n${keys("2")}\n`;
  const r = diffBytes(enc(a), enc(b), 10);
  const cov = emptyCoverage();
  checkFile(a, b, r.records!, cov, r.status === "ok");
  assert.deepEqual([cov.matched, cov.notListed, cov.missing, r.omittedChanges], [10, 2, 0, 2]);
});

test("a key with no record is missing, a record for an unchanged key is spurious, unusual lines are uncheckable", () => {
  const a = "[S]\nA=1\nB=2\nU=x // c\n", b = "[S]\nA=5\nB=2\nU=y // c\n";
  const records = diffBytes(enc(a), enc(b)).records!;
  // The differ reads `x // c` as `x`: a change the plain reader also sees, on an unusual line.
  assert.deepEqual(run(a, b, records.filter(r => r.field![0] !== "A")), { ...emptyCoverage(), changedKeys: 2, matched: 1, missing: 1, uncheckable: 0, records: 1 });
  const spurious = [{ op: "changed", kind: "setting", section: [{ id: "section:s", label: "[S]" }], field: ["B"] }];
  assert.deepEqual(run(a, b, spurious), { ...emptyCoverage(), changedKeys: 2, spurious: 1, missing: 1, uncheckable: 1, records: 1 });
});

test("an empty key is read, not a crash; a line a comment may take in is uncheckable", () => {
  // Review P3: `=value` has an empty key, and no command character.
  assert.deepEqual(run("[S]\n=1\n", "[S]\n=2\n"), { ...emptyCoverage(), changedKeys: 1, matched: 1, records: 1 });
  // The engine reads `A=…` as part of the comment above it (a trailing backslash): no row for A.
  const a = "[S]\n; note \\\nA=1\nB=1\n", b = "[S]\n; note \\\nA=2\nB=2\n";
  assert.deepEqual(run(a, b), { ...emptyCoverage(), changedKeys: 2, matched: 1, uncheckable: 1, records: 1 });
});

test("a comment after a setting that continues makes the lines it takes in uncheckable, not missing", () => {
  // `A=1 // note {` and `A=1 // note \` join the next lines into A's comment (the engine joins
  // every line, not only comment lines), so the engine reads no B: the differ has no row for it.
  for (const opener of ["{", "\\"]) {
    const close = opener === "{" ? "}\n" : "";
    const a = `[S]\nA=1 // note ${opener}\nB=1\n${close}C=1\n`, b = `[S]\nA=1 // note ${opener}\nB=2\n${close}C=2\n`;
    assert.deepEqual(run(a, b), { ...emptyCoverage(), changedKeys: 2, matched: 1, uncheckable: 1, records: 1 }, opener);
  }
});
