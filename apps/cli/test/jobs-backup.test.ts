/**
 * `lorehub-jobs backup` exit codes around the publication commit point (F047): a failure after
 * the backup got its name prints the JSON line (it was published) and exits 4, never 1. `main`
 * runs in this process so that the store's fault hook reaches it; the command's own process,
 * exit codes 0, 1 and 2 and the file mode are tested in packages/jobs-sqlite/test/backup.test.ts.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { setBackupFault, type BackupStep } from "@lorehub/jobs-sqlite/testing";
import { EXIT, main } from "../src/lorehub-jobs.ts";

let dir: string;
before(() => { dir = mkdtempSync(join(tmpdir(), "lorehub-jobs-cli-")); });
after(() => { setBackupFault(undefined); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

/** Runs `main` with console output captured. */
function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  try {
    return { code: main(args), out, err };
  } finally {
    [console.log, console.error] = [log, error];
  }
}

function source(name: string): string {
  const path = join(dir, name);
  const store = new SqliteJobStore({ path, clock: { now: () => Date.UTC(2026, 0, 1) } });
  store.close();
  return path;
}

const failAt = (at: BackupStep) => setBackupFault(step => { if (step === at) throw new Error(`injected failure before ${step}`); });

test("published, then the temporary name could not be removed: the JSON line, a warning, exit 4", () => {
  const db = source("a.db");
  const out = join(dir, "a-backup.db");
  failAt("unlink-temporary");
  const r = run(["backup", "--db", db, "--out", out]);
  setBackupFault(undefined);
  assert.equal(r.code, EXIT.publishedWithProblems);
  assert.equal(r.code, 4);
  assert.equal(r.out.length, 1);
  assert.equal(JSON.parse(r.out[0]).path, out);
  assert.match(r.err.join("\n"), /^Warning: published .* but the temporary name .* could not be removed/);
  assert.ok(existsSync(out));
});

test("a failure before publication: no JSON line, exit 1, nothing at --out", () => {
  const db = source("b.db");
  const out = join(dir, "b-backup.db");
  failAt("verify");
  const r = run(["backup", "--db", db, "--out", out]);
  setBackupFault(undefined);
  assert.equal(r.code, EXIT.failed);
  assert.deepEqual(r.out, []);
  assert.match(r.err.join("\n"), /^Error: injected failure before verify/);
  assert.equal(existsSync(out), false);
});

test("a clean backup: the JSON line, no warning, exit 0", () => {
  const r = run(["backup", "--db", source("c.db"), "--out", join(dir, "c-backup.db")]);
  assert.deepEqual([r.code, r.out.length, r.err], [EXIT.published, 1, []]);
});

test("a failed directory sync after publication: durability unconfirmed in the JSON line, exit 4 (POSIX)", { skip: process.platform === "win32" && "no directory sync on Windows" }, () => {
  const db = source("d.db");
  failAt("sync-directory");
  const r = run(["backup", "--db", db, "--out", join(dir, "d-backup.db")]);
  setBackupFault(undefined);
  assert.equal(r.code, 4);
  assert.equal(JSON.parse(r.out[0]).durability, "unconfirmed");
  assert.match(r.err.join("\n"), /may not survive a power loss/);
});
