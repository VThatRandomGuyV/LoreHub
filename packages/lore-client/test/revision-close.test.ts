/**
 * openRevision's close() is best effort (docs/design/report-processing-pipeline.md, stage 1
 * (a)): on Windows, removing a clone races Lore's index write after calls return
 * (docs/design/report-processing-measurements.md, section 7). A removal that fails is
 * logged, never thrown, so it can't hide the error that made openRevision give up (or turn a
 * finished report into a failure). No Lore server: a missing local instance fails at once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoreCallError, openRevision } from "@lorehub/lore-client";

const POSIX = process.platform !== "win32";
const ROOT = POSIX && process.getuid?.() === 0;

type Ctx = { after(fn: () => void | Promise<void>): void };
const skip = { skip: ROOT && "root ignores the directory permissions this test uses on POSIX" };

/** A work directory whose `instance` folder can't be removed while the test runs. */
async function unremovableWorkDir(t: Ctx): Promise<{ dir: string; held: string }> {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-close-test-"));
  const held = join(dir, "instance", "held");
  let holder: ChildProcess | undefined;
  t.after(async () => {
    if (POSIX) chmodSync(held, 0o700);
    if (holder && holder.exitCode === null) {
      holder.kill();
      await new Promise(r => holder!.once("exit", r));
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  // What the work directory's owner will remove later: a directory that can't be removed now.
  mkdirSync(held, { recursive: true });
  writeFileSync(join(held, "file"), "x");
  if (POSIX) {
    chmodSync(held, 0o500); // its file can't be removed
  } else {
    // A process whose current directory is inside blocks the removal. It holds it only once it
    // has initialized, which can be after "spawn" under load: wait until its own code runs.
    holder = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setTimeout(() => {}, 60_000)"], { cwd: held, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise(r => holder!.stdout!.once("data", r));
    holder.stdout!.destroy();
  }
  return { dir, held };
}

const isLoreError = (e: unknown) => e instanceof LoreCallError && /repository info/.test(e.message);

test("close is best effort: a clone that can't be removed is logged, and openRevision's own error is not hidden", skip, async t => {
  const { dir, held } = await unremovableWorkDir(t);
  const logs: string[] = [];
  await assert.rejects(openRevision({ instance: join(dir, "missing") }, { workDir: dir, log: line => logs.push(line) }), isLoreError,
    "the Lore error is thrown, not the failed removal");
  assert.ok(logs.some(l => /^the temporary clone could not be removed yet \(E[A-Z]+\); the work directory's owner removes it: /.test(l)
    && l.endsWith(join(dir, "instance"))), logs.join(" | "));
  assert.ok(existsSync(held), "the clone directory is left to its owner");
});

test("F041: a log that throws while the clone can't be removed doesn't replace openRevision's own error", skip, async t => {
  const { dir, held } = await unremovableWorkDir(t);
  let calls = 0;
  const log = () => {
    calls++;
    throw new Error("the log failed");
  };
  await assert.rejects(openRevision({ instance: join(dir, "missing") }, { workDir: dir, log }), isLoreError,
    "the Lore error is thrown, not the log's");
  assert.ok(calls >= 1, "the removal was reported to the log");
  assert.ok(existsSync(held));
});
