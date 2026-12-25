/**
 * The host script `lorehub`, its functions run one at a time with `docker` stubbed (no daemon, no
 * containers): F148 (an observed service with no container) and the operation guard's records
 * that C3's continuations rely on (design §13). POSIX shells only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const POSIX = process.platform !== "win32";
const SCRIPT = fileURLToPath(new URL("../../lorehub", import.meta.url));

/** The script's functions without its dispatcher (the last lines). */
function library(dir: string): string {
  const text = readFileSync(SCRIPT, "utf8").replace(/\r\n/g, "\n");
  const end = text.lastIndexOf("\n[ $# -ge 1 ] || usage\n");
  assert.ok(end > 0, "the dispatcher marker is where the library ends");
  const lib = join(dir, "lib.sh");
  writeFileSync(lib, text.slice(0, end + 1));
  return lib;
}

// The stub: `docker compose ... ps -aq` prints STUB_PS (one id per word; "error" fails), other
// compose commands (stop) succeed silently, `docker inspect` prints STUB_STATE, `docker exec` STUB_STATUS.
const STUB = `
docker() {
  case "$1" in
    compose)
      while [ $# -gt 0 ] && [ "$1" != ps ]; do shift; done
      [ $# -gt 0 ] || return 0
      [ "$STUB_PS" != error ] || return 1
      for i in $STUB_PS; do printf '%s\\n' "$i"; done ;;
    inspect) printf '%s\\n' "$STUB_STATE" ;;
    exec) printf '%s' "$STUB_STATUS" ;;
  esac
}`;

function run(dir: string, body: string, env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync("sh", ["-c", `. "${library(dir)}"\n${STUB}\nR="${dir}/root"\n${body}`], {
    encoding: "utf8", env: { PATH: process.env.PATH, STUB_PS: "", STUB_STATE: "running", STUB_STATUS: "running 7", ...env },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function withRoot(f: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-script-"));
  try {
    for (const d of ["root/control", "root/hold", "root/data"]) mkdirSync(join(dir, d), { recursive: true });
    f(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("F148: a service Compose lists no container for is reported as such, without a shell error", { skip: !POSIX }, () => {
  withRoot(dir => {
    const none = run(dir, 'observe_unlock runner "$R/data/runner.lock"', { STUB_PS: "" });
    assert.equal(none.code, 0, none.err);
    assert.equal(none.err, "", "no 'parameter not set' error under set -u");
    assert.match(none.out, /lock .*runner\.lock: absent; hold flag hold\/runner: NOT set; runner container: none \(no container\)$/);
    const one = run(dir, 'observe_unlock runner "$R/data/runner.lock"', { STUB_PS: "c1" });
    assert.match(one.out, /runner container: running, wrapper status: running 7$/);
    const two = run(dir, 'observe_unlock runner ""', { STUB_PS: "c1 c2" });
    assert.match(two.out, /lock: not recorded; .*runner container: 2 containers, not one$/);
    const err = run(dir, 'observe_unlock runner ""', { STUB_PS: "error" });
    assert.match(err.out, /runner container: cannot be listed$/);
  });
});

test("check_docker accepts Compose v2 and v5, the release after it, and nothing else", { skip: !POSIX }, () => {
  withRoot(dir => {
    const docker = `docker() { case "$1" in info) echo 'x86_64|2|[]' ;; compose) echo "$STUB_VERSION" ;; esac; }`;
    for (const v of ["2.40.3", "v2.29.0", "5.8.1", "v5.0.0"]) assert.equal(run(dir, `${docker}\ncheck_docker`, { STUB_VERSION: v }).code, 0, v);
    for (const v of ["1.29.2", "3.0.0", "25.0.0", ""]) {
      const r = run(dir, `${docker}\ncheck_docker`, { STUB_VERSION: v });
      assert.equal(r.code, 1, v);
      assert.match(r.err, /Compose v2 or v5 is required/);
    }
  });
});

test("guard records: kept across a continuation in a new process, which takes the guard over", { skip: !POSIX }, () => {
  withRoot(dir => {
    const first = run(dir, "guard_take upgrade; gx_set old_id sha256:aa; gx_set backup /b/lorehub-1; gx_set backup /b/lorehub-2; STEP=8; STEP_NAME=x; guard_write 'failed at step 8: x'; GUARD_OWNED=0");
    assert.equal(first.code, 0, first.err);
    const guard = readFileSync(join(dir, "root/control/operation"), "utf8");
    assert.match(guard, /^operation=upgrade\nid=[0-9a-f]{16}\npid=\d+\nstarted=\S+\nstep=8 x\nstate=failed at step 8: x\nold_id=sha256:aa\nbackup=\/b\/lorehub-2\n$/, "one line per record, the last value kept");
    const next = run(dir, 'guard_resume upgrade; gx_set new_code 1; printf "%s|%s|%s" "$(gx old_id)" "$(gx backup)" "$(gfile_get new_code)"; GUARD_OWNED=0');
    assert.equal(next.code, 0, next.err);
    assert.equal(next.out, "sha256:aa|/b/lorehub-2|1");
    assert.match(readFileSync(join(dir, "root/control/operation"), "utf8"), /\nstate=running\nold_id=sha256:aa\nbackup=\/b\/lorehub-2\nnew_code=1\n$/);
    const other = run(dir, "guard_resume restore");
    assert.notEqual(other.code, 0);
    assert.match(other.err, /refused: the guard is for 'upgrade', not restore/);
  });
});

test("continuations: --abort is offered only while step 10 has not begun", { skip: !POSIX }, () => {
  withRoot(dir => {
    const g = (extra: string) => writeFileSync(join(dir, "root/control/operation"), `operation=upgrade\nid=0123456789abcdef\npid=1\nstarted=x\nstep=11 runner\nstate=failed\nbackup=/b/lorehub-1\n${extra}`);
    g("new_code=1\n");
    const after = run(dir, "continuations upgrade failed");
    assert.match(after.out, /upgrade --resume .*rollback \/b\/lorehub-1/);
    assert.match(after.out, /--abort is refused: step 10 had begun/);
    g("");
    assert.match(run(dir, "continuations upgrade failed").out, /step 10 never began .*--abort puts the old image back without loss/);
    writeFileSync(join(dir, "root/control/operation"), "operation=upgrade\nid=0123456789abcdef\npid=1\nstarted=x\nstep=8 backup\nstate=failed\n");
    assert.match(run(dir, "continuations upgrade failed").out, /no offline backup yet, so no rollback/, "no 'rollback' without a backup to name");
  });
});

test("restore continuations (F149): resume is offered only once the restore recorded reaching reconciliation", { skip: !POSIX }, () => {
  withRoot(dir => {
    const g = (extra: string) => writeFileSync(join(dir, "root/control/operation"), `operation=restore\nid=0123456789abcdef\npid=1\nstarted=x\nstep=3 restore\nstate=failed\nbackup=/b/lorehub-1\n${extra}`);
    // Swapped or not, killed before the reconciliation window: the outcome is unknown.
    g("phase=restoring\n");
    const unknown = run(dir, "continuations restore failed").out;
    assert.match(unknown, /did not reach reconciliation: whether the backup is applied is not known/);
    assert.match(unknown, /\.\/lorehub restore <backup> again/);
    assert.match(unknown, /resume is refused/);
    g("phase=reconciling\n");
    assert.match(run(dir, "continuations restore reconciling").out, /Reconcile .* then: \.\/lorehub resume/);
    assert.match(run(dir, "continuations restore failed").out, /had reached reconciliation; \.\/lorehub resume again \(it stops everything first\)/);
  });
});

test("rollback mode (F149): once restore mode is recorded, a retry restores again and never becomes image-only", { skip: !POSIX }, () => {
  withRoot(dir => {
    // The old image's check would accept the live store (as it would a store the interrupted restore put back).
    const body = 'store_check() { echo "schema 7"; }; guard_take rollback; rollback_mode sha256:old; printf "mode=%s;" "$mode"; GUARD_OWNED=0';
    const first = run(dir, body);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /mode=image;/);
    assert.match(first.out + first.err, /step 2: can the old image use the live job store\?/);
    rmSync(join(dir, "root/control/operation"));
    // Restore mode recorded, killed before restored=1: the retry keeps restore mode without checking.
    const op = join(dir, "root/control/operation");
    writeFileSync(op, "operation=rollback\nid=0123456789abcdef\npid=1\nstarted=x\nstep=6 restore\nstate=running\nmode=restore\n");
    const retry = run(dir, 'store_check() { echo "schema 7"; }; guard_resume rollback; rollback_mode sha256:old; printf "mode=%s;" "$mode"; GUARD_OWNED=0');
    assert.equal(retry.code, 0, retry.err);
    assert.match(retry.out, /mode=restore;/);
    assert.doesNotMatch(retry.out + retry.err, /step 2/);
    assert.match(readFileSync(op, "utf8"), /^mode=restore$/m);
  });
});

test("ingress record (F151): taken before any flag, and an unreadable state refuses instead of counting as stopped", { skip: !POSIX }, () => {
  withRoot(dir => {
    // Compose can't list the ingress: refused, nothing recorded, no flag set.
    const err = run(dir, 'PROFILE=local; guard_take upgrade; quiesce', { STUB_PS: "error" });
    assert.equal(err.code, 1);
    assert.match(err.err, /cannot tell whether local-access runs \(error\): nothing was stopped/);
    assert.doesNotMatch(readFileSync(join(dir, "root/control/operation"), "utf8"), /^ingress=/m);
    assert.throws(() => readFileSync(join(dir, "root/hold/api")), "no hold flag before the record");
    rmSync(join(dir, "root/control/operation"));
    // Running: recorded before the flags; a later continuation keeps the first record.
    const ok = run(dir, 'PROFILE=local; guard_take upgrade; hold_on_fail; set_flag api; printf "%s" "$(gx ingress)"; GUARD_OWNED=0', { STUB_PS: "c1", STUB_STATE: "running" });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.out, "local-access");
    const again = run(dir, 'guard_resume upgrade; record_ingress; printf "%s" "$(gx ingress)"; GUARD_OWNED=0', { STUB_PS: "c1", STUB_STATE: "exited" });
    assert.equal(again.out, "local-access", "a continuation that finds the ingress stopped still starts it again at the end");
  });
});

test("held state: a failed guarded operation records what it observed, in the guard and in its report", { skip: !POSIX }, () => {
  withRoot(dir => {
    // Stopped containers: the held state is confirmed.
    const ok = run(dir, 'PROFILE=local; guard_take upgrade; gx_set backup /b/lorehub-1; HOLD_ON_FAIL=1; STEP=11; STEP_NAME=runner; die "the runner did not claim"',
      { STUB_PS: "c1", STUB_STATE: "exited" });
    assert.equal(ok.code, 1);
    assert.doesNotMatch(ok.err, /parameter not set/, "on_exit completes under set -u");
    const guard = readFileSync(join(dir, "root/control/operation"), "utf8");
    assert.match(guard, /^state=failed at step 11: the runner did not claim; cleanup: hold\/api set, hold\/runner set, local-access stopped \(exited\), runner stopped \(exited\), api stopped \(exited\)$/m);
    assert.match(ok.err, /failed at step 11 \(runner\)/);
    assert.doesNotMatch(ok.err, /UNCONFIRMED/);
    assert.match(ok.err, /upgrade --resume .*rollback \/b\/lorehub-1/);
    for (const f of ["api", "runner"]) assert.ok(readFileSync(join(dir, "root/hold", f), "utf8") === "");
    rmSync(join(dir, "root/control/operation"));
    // A container still running after the stop: reported as NOT confirmed, never as held.
    const bad = run(dir, 'PROFILE=local; guard_take restore; HOLD_ON_FAIL=1; STEP=3; STEP_NAME=restore; die "x"', { STUB_PS: "c1", STUB_STATE: "running" });
    assert.match(readFileSync(join(dir, "root/control/operation"), "utf8"), /api NOT confirmed stopped \(running\)$/m);
    assert.match(bad.err, /the held state is UNCONFIRMED/);
  });
});
