// A38.6 (stage 4, store level): while a reader in another process reads a key's report over and
// over, replacements publish; every read returns either the complete old or the complete new
// report: never a partial file, a missing one or a read error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ReportStore, publishReport, type ReportKey } from "../src/index.ts";

const KEY: ReportKey = { server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" };
const READER = fileURLToPath(new URL("./fixtures/reader.ts", import.meta.url));
const REPLACEMENTS = 40;
const gen = (n: number) => n.toString(16).padStart(32, "0");
/** About 1 MiB, so that a read takes long enough to overlap renames. */
const body = (n: number) => Buffer.from(JSON.stringify({ generation: gen(n), filler: "x".repeat(1024 * 1024 + n) }));

test("A38.6: a reader in another process sees only the complete old or the complete new report during replacements", async t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-replace-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const store = ReportStore.open(join(dir, "reports"), { create: true });
  const { path } = await publishReport(store, KEY, gen(1), body(1), { replace: false });
  const allowed = Array.from({ length: REPLACEMENTS + 1 }, (_, i) => gen(i + 1)).join(",");
  const reader = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", READER, path, "6000", allowed], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: reader.stdout! });
  const out: string[] = [];
  const started = new Promise<void>(resolve => lines.on("line", line => { out.push(line); if (line === "READING") resolve(); }));
  const exited = new Promise<number | null>(resolve => reader.once("exit", resolve));
  await started;
  for (let n = 2; n <= REPLACEMENTS + 1; n++) {
    await publishReport(store, KEY, gen(n), body(n), { replace: true });
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(await exited, 0);
  const { tally, seen } = JSON.parse(out.at(-1)!) as { tally: Record<string, number>; seen: string[] };
  assert.deepEqual(Object.keys(tally), ["complete"], `every read complete: ${JSON.stringify(tally)}`);
  assert.ok(tally.complete! > REPLACEMENTS, `reads: ${tally.complete}`);
  assert.ok(seen.length > 1, `the reader saw replacements: ${seen.length} generations`);
});
