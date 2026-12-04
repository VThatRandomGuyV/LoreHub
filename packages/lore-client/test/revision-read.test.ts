/**
 * Post-write size check of revision content (docs/design/semantic-diff-integration.md,
 * section 5.4 step 5; acceptance criterion 5): a size() under the limit but a written file
 * over it gives size_limit; the written file is deleted and never read into memory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommitReport, ContentTooLargeError, type FileHandler, type FileVersion } from "@lorehub/core";
import { readWritten } from "../src/revision.ts";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-read-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("criterion 5: a written file over maxBytes is deleted and never read into memory", async t => {
  const dir = tempDir(t);
  const out = join(dir, "content-0");
  let readCalls = 0;
  await assert.rejects(
    readWritten(out, async p => writeFileSync(p, Buffer.alloc(11)), { maxBytes: 10 }, () => { readCalls++; return new Uint8Array(); }),
    (e: unknown) => e instanceof ContentTooLargeError && e.size === 11 && e.limit === 10,
  );
  assert.equal(readCalls, 0);
  assert.equal(existsSync(out), false);
});

test("a written file within maxBytes is read and then deleted; a failed write leaves nothing", async t => {
  const dir = tempDir(t);
  const out = join(dir, "content-1");
  const bytes = await readWritten(out, async p => writeFileSync(p, "0123456789"), { maxBytes: 10 });
  assert.equal(Buffer.from(bytes).toString(), "0123456789");
  assert.equal(existsSync(out), false);
  await assert.rejects(readWritten(out, async p => { writeFileSync(p, "partial"); throw new Error("lore file write failed"); }, undefined), /lore file write failed/);
  assert.equal(existsSync(out), false);
});

test("criterion 5 through core: size() under the limit, written content over it: size_limit, file deleted, not read", async t => {
  const dir = tempDir(t);
  const written: string[] = [];
  let readIntoMemory = 0;
  const side = (name: string, actual: number): FileVersion => ({
    path: "a.uasset",
    size: async () => 4, // the tree says 4 bytes
    read: options => readWritten(join(dir, name), async p => { written.push(p); writeFileSync(p, Buffer.alloc(actual)); }, options,
      p => { readIntoMemory++; return new Uint8Array(Buffer.alloc(actual)); }),
  });
  const handler: FileHandler = { id: "h", accepts: () => true, diff: () => ({ status: "ok", summary: [], warnings: [], result: null }) };
  const r = await buildCommitReport({
    source: { system: "test" }, repository: {}, revision: { id: "r", parents: ["p"], base: "p" }, warnings: [],
    changes: [{ path: "a.uasset", kind: "modified", contentChanged: true, before: side("b", 4), after: side("a", 64) }],
  }, [handler], { maxFileBytes: 8 });
  assert.deepEqual([r.files[0].processing.status, r.files[0].processing.code], ["error", "size_limit"]);
  assert.equal(readIntoMemory, 1, "only the previous version (4 bytes) was read into memory");
  assert.equal(written.length, 2);
  assert.ok(written.every(p => !existsSync(p)), "both written files are deleted");
});
