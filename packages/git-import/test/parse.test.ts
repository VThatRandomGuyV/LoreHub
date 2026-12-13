// Pure parsing and state handling of the Git importer (G1): no Git, no Lore.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBlobId, parseCommit, parseLfsPointer, parseSignature } from "../src/history.ts";
import { isoDate } from "../src/inventory.ts";
import { ImportState, StateError, type MappingRecord } from "../src/state.ts";

const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const P1 = "1".repeat(40), P2 = "2".repeat(40);
const OID = "a".repeat(64);

test("parseCommit: parents, signatures, a multi-line message, signed-commit headers noted", () => {
  const raw = Buffer.from([
    `tree ${TREE}`, `parent ${P1}`, `parent ${P2}`,
    "author Alex Example <alex@example.test> 1712944800 +0200",
    "committer Sam Sample <sam@example.test> 1712948400 -0500",
    "gpgsig -----BEGIN PGP SIGNATURE-----", " abc", " -----END PGP SIGNATURE-----",
    "", "Merge feature/boss", "", "Body line ünïcode", "",
  ].join("\n"));
  const c = parseCommit("c".repeat(40), raw);
  assert.deepEqual(c.parents, [P1, P2]);
  assert.equal(c.tree, TREE);
  assert.deepEqual([c.author.name, c.author.email, c.author.seconds, c.author.offset, c.author.parsed], ["Alex Example", "alex@example.test", 1712944800, "+0200", true]);
  assert.equal(c.committer.offset, "-0500");
  assert.equal(c.message, "Merge feature/boss\n\nBody line ünïcode\n");
  assert.equal(c.messageLossy, false);
  assert.deepEqual(c.otherHeaders, ["gpgsig"]);
});

test("parseCommit: a declared encoding is decoded; undecodable bytes are flagged lossy and kept raw", () => {
  const latin1 = Buffer.concat([Buffer.from(`tree ${TREE}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\nencoding ISO-8859-1\n\ncaf`), Buffer.from([0xe9, 0x0a])]);
  assert.equal(parseCommit("c".repeat(40), latin1).message, "café\n");
  const bad = Buffer.concat([Buffer.from(`tree ${TREE}\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nx`), Buffer.from([0xff, 0x0a])]);
  const c = parseCommit("c".repeat(40), bad);
  assert.equal(c.messageLossy, true);
  assert.deepEqual([...c.messageRaw], [0x78, 0xff, 0x0a]);
  assert.throws(() => parseCommit("c".repeat(40), Buffer.from("author A <a@x> 1 +0000\n\nno tree")), /no tree/);
});

test("parseSignature keeps a line it cannot parse", () => {
  const s = parseSignature("broken signature");
  assert.deepEqual([s.parsed, s.raw, s.seconds], [false, "broken signature", 0]);
});

test("parseLfsPointer: a valid pointer, and the things that are not pointers", () => {
  const ptr = (body: string) => Buffer.from(body);
  const valid = `version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\nsize 12345\n`;
  assert.deepEqual(parseLfsPointer(ptr(valid)), { oid: OID, size: 12345 });
  assert.deepEqual(parseLfsPointer(ptr(`version https://hawser.github.com/spec/v1\noid sha256:${OID}\nsize 1\n`)), { oid: OID, size: 1 });
  assert.deepEqual(parseLfsPointer(ptr(`version https://git-lfs.github.com/spec/v1\next-0-foo sha256:${"b".repeat(64)}\noid sha256:${OID}\nsize 3\n`)), { oid: OID, size: 3 });
  assert.equal(parseLfsPointer(ptr(valid.slice(0, -1))), null, "no final newline");
  assert.equal(parseLfsPointer(ptr(valid.replace("sha256:", "sha1:"))), null);
  assert.equal(parseLfsPointer(ptr(valid.replace("v1", "v2"))), null);
  assert.equal(parseLfsPointer(ptr(`version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\n`)), null, "no size");
  assert.equal(parseLfsPointer(ptr(valid + "x".repeat(1100) + "\n")), null, "too big to be a pointer");
  assert.equal(parseLfsPointer(Buffer.alloc(0)), null);
});

test("gitBlobId matches Git's ids; isoDate keeps the commit's own offset", () => {
  assert.equal(gitBlobId(Buffer.alloc(0), "sha1"), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  assert.equal(gitBlobId(Buffer.from("hello\n"), "sha1"), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(isoDate(1712944800, "+0200"), "2024-04-12T20:00:00+02:00");
  assert.equal(isoDate(1712944800, "-0530"), "2024-04-12T12:30:00-05:30");
});

test("ImportState: a torn last mapping line is dropped and cut off; damage elsewhere is refused", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-git-import-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new ImportState(dir);
  state.create({
    version: 1, importId: "i", createdAt: "", policy: { omitUnsupported: false, omitMissingLfs: false },
    source: { path: "/repo", branch: "main", head: P1, objectFormat: "sha1", commits: 2 },
    target: { serverUrl: "lore://127.0.0.1:1", repository: "r", repositoryId: "0".repeat(32), branchId: "0".repeat(32), branchName: "main" },
  }, [P2, P1]);
  assert.throws(() => state.create(state.manifest(), []), StateError);
  const record = (index: number) => ({ index, git: index === 1 ? P2 : P1, lore: String(index).repeat(64) }) as unknown as MappingRecord;
  state.appendMapping(record(1));
  const path = join(dir, "mapping.jsonl");
  const intact = readFileSync(path, "utf8");
  appendFileSync(path, '{"index":2,"git":"2222');
  assert.deepEqual(state.mapping().map(r => r.index), [1]);
  assert.equal(readFileSync(path, "utf8"), intact, "the torn line is cut off the file");
  state.appendMapping(record(2));
  assert.deepEqual(state.mapping().map(r => r.index), [1, 2]);
  writeFileSync(path, "{broken\n" + JSON.stringify(record(2)) + "\n");
  assert.throws(() => state.mapping(), /damaged line that is not its last/);
  assert.deepEqual(state.chain(), [P2, P1]);
  const unlock = state.lock();
  assert.throws(() => state.lock(), /another importer/);
  unlock();
  state.lock()();
});
