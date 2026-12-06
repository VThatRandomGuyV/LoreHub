/**
 * F060: the forced stop's verification, against a simulated process table and signals, so every
 * uncertain case is reproduced deterministically on every platform. The real processes (a detached
 * worker, an unresponsive runner, survivors) are in supervisor.test.ts.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { descendants, forceStopLinux, forceStopWindows, parseProcStat, type LinuxStop, type ProcReader, type TreeKillResult } from "../../src/processing/supervisor.ts";

interface Proc { pid: number; ppid: number; pgrp: number; start: number; state: string; stopIn: number; stopping: boolean }

const errno = (code: string) => Object.assign(new Error(code), { code });

/**
 * A process table with Linux's rules where they matter here: SIGSTOP takes effect after `stopIn`
 * reads of the process (Infinity: never); SIGKILL ends a process (a zombie while a parent other
 * than init holds it), its children go to init; ESRCH when a signal matches nothing. The runner is
 * reaped at once (as Node reaps it), so `runnerGone` is its absence.
 */
class World implements ProcReader {
  readonly runner = 100;
  readonly procs = new Map<number, Proc>();
  readonly sent: Array<[number, NodeJS.Signals]> = [];
  readonly readError = new Map<number, string>();
  readonly garbage = new Set<number>();
  listError: string | null = null;
  /** An error code the signal throws, after which it has no effect. */
  refuse: (target: number, sig: NodeJS.Signals) => string | undefined = () => undefined;
  /** Accepted without error, but without effect. */
  drop: (target: number, sig: NodeJS.Signals) => boolean = () => false;
  onSignal: (target: number, sig: NodeJS.Signals) => void = () => {};
  onRead: (pid: number) => void = () => {};
  #start = 5000;

  constructor() {
    this.add(1, 0, 1);
    this.add(this.runner, 1, this.runner);
    this.add(900, 1, 900); // unrelated
    this.add(901, 900, 900);
  }
  add(pid: number, ppid: number, pgrp: number, over: Partial<Proc> = {}): void {
    this.procs.set(pid, { pid, ppid, pgrp, start: this.#start++, state: "S", stopIn: 0, stopping: false, ...over });
  }
  alive(pid: number): boolean {
    const p = this.procs.get(pid);
    return p !== undefined && p.state !== "Z";
  }
  list(): number[] {
    if (this.listError) throw errno(this.listError);
    return [...this.procs.keys()];
  }
  stat(pid: number): string {
    this.onRead(pid);
    const code = this.readError.get(pid);
    if (code) throw errno(code);
    const p = this.procs.get(pid);
    if (!p) throw errno("ENOENT");
    if (p.stopping && --p.stopIn <= 0) {
      p.stopping = false;
      p.state = "T";
    }
    if (this.garbage.has(pid)) return `${pid} (x) ?`;
    return `${p.pid} (fake (worker) x) ${p.state} ${p.ppid} ${p.pgrp} ${p.pgrp} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${p.start} 1000 50\n`;
  }
  exit(pid: number): void {
    const p = this.procs.get(pid);
    if (!p || p.state === "Z") return;
    for (const c of [...this.procs.values()]) if (c.ppid === pid && c.state === "Z") this.procs.delete(c.pid);
    for (const c of this.procs.values()) if (c.ppid === pid) c.ppid = 1;
    p.stopping = false;
    if (pid === this.runner || p.ppid === 1 || !this.procs.has(p.ppid)) this.procs.delete(pid);
    else p.state = "Z";
  }
  signal(target: number, sig: NodeJS.Signals): void {
    this.sent.push([target, sig]);
    this.onSignal(target, sig);
    const code = this.refuse(target, sig);
    if (code) throw errno(code);
    const hit = [...this.procs.values()].filter(p => (target < 0 ? p.pgrp === -target : p.pid === target) && p.state !== "Z");
    if (!hit.length) throw errno("ESRCH");
    if (this.drop(target, sig)) return;
    for (const p of hit) {
      if (sig === "SIGKILL") this.exit(p.pid);
      else if (sig === "SIGSTOP" && p.state !== "T") {
        if (p.stopIn <= 0) p.state = "T";
        else p.stopping = true;
      }
    }
  }
  /** The usual tree: the runner (100), its worker leading its own group (200), the worker's child (201). */
  static usual(): World {
    const w = new World();
    w.add(200, 100, 200);
    w.add(201, 200, 200);
    return w;
  }
}

function stop(w: World, over: Partial<LinuxStop> = {}): Promise<string | null> {
  return forceStopLinux({ runner: w.runner, runnerGone: () => !w.procs.has(w.runner), proc: w, signal: (t, s) => w.signal(t, s), waitMs: 300, pollMs: 1, ...over });
}

const unrelated = (w: World) => w.sent.filter(([target]) => [900, 901, -900, -901, 1, -1].includes(target));

describe("F060 (Linux, simulated): the forced stop is verified only on evidence", () => {
  test("verified: the runner, its detached worker's group and the worker's child are frozen, then killed, then seen exited; nothing else is signalled", async () => {
    const w = World.usual();
    assert.equal(await stop(w), null);
    for (const pid of [100, 200, 201]) assert.equal(w.alive(pid), false, `pid ${pid} is gone`);
    assert.ok(w.alive(900) && w.alive(901), "unrelated processes live");
    assert.deepEqual(unrelated(w), []);
    const firstKill = w.sent.findIndex(([, s]) => s === "SIGKILL");
    assert.ok(w.sent.findIndex(([t, s]) => t === -200 && s === "SIGSTOP") < firstKill, "the worker's group is frozen before anything is killed");
    assert.ok(w.sent.some(([t, s]) => t === -200 && s === "SIGKILL"));
  });

  for (const [what, set] of [
    ["unreadable (EACCES)", (w: World) => w.readError.set(901, "EACCES")],
    ["unreadable (EIO)", (w: World) => w.readError.set(901, "EIO")],
    ["unparseable", (w: World) => w.garbage.add(901)],
  ] as const) {
    test(`a /proc entry that is ${what} is never counted as gone: not verified, though the known tree was killed`, async () => {
      const w = World.usual();
      set(w);
      const held = await stop(w);
      assert.match(held ?? "", /^not verified: .*pid 901/);
      assert.equal(w.alive(200), false);
      assert.deepEqual(unrelated(w), [], "an entry that can't be read is not signalled");
    });
  }

  test("a process table that can't be listed: not verified; the runner's group is still killed", async () => {
    const w = World.usual();
    w.listError = "EACCES";
    assert.match(await stop(w) ?? "", /not verified: .*could not be listed \(EACCES\)/);
    assert.equal(w.alive(100), false);
  });

  test("a known worker whose stat can't be read after the kill (EIO) is never verified as exited", async () => {
    const w = World.usual();
    w.onSignal = (target, sig) => { if (target === -200 && sig === "SIGKILL") w.readError.set(200, "EIO"); };
    assert.match(await stop(w) ?? "", /whether pid 200 \(group 200\) has exited is not known: .*\(EIO\)/);
  });

  test("a failed SIGSTOP (EPERM): not verified", async () => {
    const w = World.usual();
    w.refuse = (target, sig) => (target === -200 && sig === "SIGSTOP" ? "EPERM" : undefined);
    const held = await stop(w);
    assert.match(held ?? "", /SIGSTOP to process group 200 failed \(EPERM\)/);
    assert.match(held ?? "", /pid 200 did not stop/);
  });

  test("a failed SIGKILL (EPERM): not verified, even when the process then dies by its pid", async () => {
    const w = World.usual();
    w.refuse = (target, sig) => (target === -200 && sig === "SIGKILL" ? "EPERM" : undefined);
    assert.match(await stop(w) ?? "", /SIGKILL to process group 200 failed \(EPERM\)/);
    assert.equal(w.alive(200), false, "killed by its pid instead");
  });

  test("SIGKILLs accepted without effect: the frozen worker is reported as still running", async () => {
    const w = World.usual();
    w.drop = (target, sig) => sig === "SIGKILL" && target !== -100;
    const held = await stop(w);
    assert.match(held ?? "", /pid 200 \(group 200\) still runs/);
    assert.match(held ?? "", /pid 201 \(group 200\) still runs/);
  });

  test("SIGSTOP takes effect later: a process the worker starts meanwhile is found by a later read, frozen and killed", async () => {
    const w = World.usual();
    w.procs.get(200)!.stopIn = 4;
    let forked = false;
    w.onRead = pid => {
      if (pid === 200 && w.procs.get(200)?.stopping && !forked) {
        forked = true;
        w.add(202, 200, 202); // its own group, started before the stop took effect
      }
    };
    assert.equal(await stop(w), null);
    assert.ok(forked);
    assert.ok(w.sent.some(([t, s]) => t === -202 && s === "SIGSTOP"), "frozen");
    assert.ok(w.sent.some(([t, s]) => t === -202 && s === "SIGKILL"), "killed");
    assert.equal(w.alive(202), false);
  });

  test("a process that never stops: not verified (it is still killed)", async () => {
    const w = World.usual();
    w.procs.get(200)!.stopIn = Infinity;
    assert.match(await stop(w) ?? "", /pid 200 did not stop \(it was running\)/);
    assert.equal(w.alive(200), false);
  });

  test("a descendant seen in the first read and gone from the tree later (its parent exited) is still killed and checked", async () => {
    for (const survives of [false, true]) {
      const w = new World();
      w.add(150, 100, 100, { stopIn: 3 }); // in the runner's group
      w.add(200, 150, 200);
      // 150 exits after the first read saw 200, before its own stop took effect: 200 goes to init,
      // out of the runner's tree, for every later read.
      let reads = 0;
      w.onRead = pid => { if (pid === 150 && ++reads === 2) w.exit(150); };
      if (survives) w.drop = (target, sig) => sig === "SIGKILL" && (target === -200 || target === 200);
      const held = await stop(w);
      assert.equal(w.procs.get(200)?.ppid ?? 1, 1);
      assert.match(held ?? "", /pid 150 exited before it was frozen/);
      assert.ok(w.sent.some(([t, s]) => t === -200 && s === "SIGKILL"), "the worker outside the tree is still killed");
      if (survives) assert.match(held ?? "", /pid 200 \(group 200\) still runs/);
      else {
        assert.equal(w.alive(200), false);
        assert.doesNotMatch(held ?? "", /pid 200 \(group 200\) still runs/);
      }
    }
  });

  test("a pid reused by an unrelated process between the freeze and the kill is never signalled", async () => {
    const w = World.usual();
    w.add(300, 100, 300); // a second worker
    let reusedStart = 0;
    w.onSignal = (target, sig) => {
      if (sig === "SIGKILL" && target === -200 && !reusedStart) {
        w.procs.delete(300); // killed by someone else and reaped by init …
        w.add(300, 1, 300); // … and its pid given to another process
        reusedStart = w.procs.get(300)!.start;
      }
    };
    assert.equal(await stop(w), null, "the known process 300 is gone (its pid names another)");
    assert.equal(w.procs.get(300)?.start, reusedStart, "the new process 300 lives");
    assert.deepEqual(w.sent.filter(([t, s]) => (t === 300 || t === -300) && s === "SIGKILL"), []);
  });

  test("the runner reported exited before its tree was read: not verified, and nothing it left is signalled", async () => {
    const w = World.usual();
    w.exit(100); // 200 goes to init
    const held = await stop(w);
    assert.match(held ?? "", /the runner \(pid 100\) exited before its processes could be read/);
    assert.deepEqual(w.sent, []);
  });

  test("a tree that keeps changing: not verified after 8 reads", async () => {
    const w = World.usual();
    let next = 400;
    w.onSignal = (target, sig) => { if (sig === "SIGSTOP" && target < -100) w.add(next, -target, next++); };
    assert.match(await stop(w, { waitMs: 2000 }) ?? "", /still changing after 8 reads/);
  });
});

describe("F060 (Windows, simulated): taskkill's outcome is kept", () => {
  const exited = Promise.resolve();
  const never = new Promise<never>(() => {});
  const run = (treeKill: () => Promise<TreeKillResult>, done: Promise<void> = exited) => forceStopWindows({ runner: 7, treeKill, exited: done, waitMs: 200 });

  test("taskkill exit 0 and the runner's exit: verified", async () => {
    assert.equal(await run(async () => ({ ok: true })), null);
  });
  test("taskkill failed, the runner exited anyway: not verified", async () => {
    assert.equal(await run(async () => ({ ok: false, why: "exit 128" })), "not verified: taskkill /T /F on the runner (pid 7) failed (exit 128); the runner exited, but whether its workers ended with it (through its job object) can't be checked here");
  });
  test("taskkill did not finish, the runner exited anyway: not verified", async () => {
    assert.match(await run(() => never) ?? "", /^not verified: taskkill \/T \/F on the runner \(pid 7\) did not finish within 200 ms; the runner exited, but/);
  });
  test("taskkill could not be run (threw): not verified", async () => {
    assert.match(await run(async () => { throw new Error("spawn EACCES"); }) ?? "", /failed \(spawn EACCES\)/);
  });
  test("taskkill succeeded, the runner did not exit: not verified", async () => {
    assert.equal(await run(async () => ({ ok: true }), never), "not verified: the runner (pid 7) has not exited");
  });
});

describe("F060 (unit): /proc stat and descendants", () => {
  test("parseProcStat takes the fields after the last ')' and requires the start time", () => {
    const line = (comm: string, rest: string) => `42 (${comm}) ${rest}`;
    const full = "S 7 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 123456 1000 50\n";
    assert.deepEqual(parseProcStat(line("node (x) y", full)), { pid: 42, state: "S", ppid: 7, pgrp: 42, start: "123456" });
    assert.deepEqual(parseProcStat(line("a) S 1 1 1", full)), { pid: 42, state: "S", ppid: 7, pgrp: 42, start: "123456" });
    for (const bad of [
      "", "42", "42 (x)", line("x", "S 7 42"), line("x", "S 7 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0"),
      line("x", "S x 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1"), line("x", "SS 7 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1"),
      `0 (x) ${full}`, `-4 (x) ${full}`, `x4 (x) ${full}`, `4 x) ${full}`,
    ]) assert.equal(parseProcStat(bad), null, JSON.stringify(bad));
  });

  test("Linux: this process's own /proc stat parses, with its pid", { skip: process.platform !== "linux" }, () => {
    const stat = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
    assert.equal(stat?.pid, process.pid);
    assert.match(stat?.start ?? "", /^[0-9]+$/);
  });

  test("descendants by parent pid from roots checked by start time; zombies left out", () => {
    const p = (pid: number, ppid: number, pgrp: number, start: string, state = "S") => ({ pid, state, ppid, pgrp, start });
    const table = [
      p(10, 1, 10, "100"),       // the runner
      p(11, 10, 11, "110"),      // its worker, its own group
      p(12, 11, 11, "120"),      // the worker's child
      p(13, 10, 13, "130", "Z"), // an exited worker
      p(14, 13, 14, "140"),      // (not possible: a zombie's children are given to init)
      p(20, 1, 20, "200"),       // unrelated
      p(21, 20, 10, "210"),      // unrelated, though in group 10 by number
      p(30, 1, 30, "300"),       // a known process that left the tree
      p(31, 30, 30, "310"),      // … and its child
    ];
    assert.deepEqual(descendants(table, [p(10, 1, 10, "100")]).map(x => x.pid), [11, 12]);
    assert.deepEqual(descendants(table, [p(10, 1, 10, "100"), p(30, 10, 30, "300")]).map(x => x.pid), [11, 31, 12]);
    assert.deepEqual(descendants(table, [p(10, 1, 10, "999")]).map(x => x.pid), [], "a root whose pid now names another process is not a root");
  });
});
