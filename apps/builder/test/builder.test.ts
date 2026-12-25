/**
 * The builder (docs/builds.md, "Builder") against the real API with a fake Lore side. The engine
 * process is a script of the test on a real socket, and the checkout a fixture: no Lore server
 * and no engine is needed.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FakeClock } from "@lorehub/jobs";
import { RunnerClient } from "@lorehub/runner/client";
import { RunnerConfigError } from "@lorehub/runner/config";
import { WorkRoot } from "@lorehub/runner/work-root";
import { harness, ID, POSIX, REV, SERVERS, sha256, type Harness } from "../../api/test/processing/harness.ts";
import { Builder, BUILDER_EXIT, duration, type BuilderOptions } from "../src/builder.ts";
import { exchangeOf, isExchange, parseBuilderConfig } from "../src/config.ts";
import { encode, FrameReader, type BuildFrame, type EngineFrame } from "../src/frames.ts";
import { BuildLog } from "../src/log.ts";

const CHECKOUT = fileURLToPath(new URL("./fixtures/fake-checkout.ts", import.meta.url));
const REAL_ENGINE_PROCESS = fileURLToPath(new URL("./fixtures/real-engine-process.ts", import.meta.url));
const GODOT = { server: "local", repository: "game", engine: "godot", engineVersion: "4.8" };

interface EngineSide { exchange: string; send(frame: EngineFrame | string): void; socket: Socket; request: BuildFrame }
/** What the engine process does with a build. */
type Behaviour = (side: EngineSide) => void;

const DONE = { type: "done", ok: true, engineBuild: "4.8.stable.official", warnings: 0 } as const;
const works = (bytes: Buffer): Behaviour => ({ exchange, send }) => {
  writeFileSync(join(exchange, "package.zip"), bytes);
  send(DONE);
};
const hangs: Behaviour = ({ send }) => send({ type: "phase", phase: "export" });

/** With `engine: false` no engine process runs yet, and the builder looks for one where it does in production: in the exchange directory. */
async function setup(t: { after(fn: () => unknown): void }, options: { clock?: FakeClock; token?: string; engine?: false } = {}) {
  const h = await harness(t, { builds: {}, ...(options.clock && { processing: { clock: options.clock } }) });
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "builder", kind: "builds", servers: ["local"] });
  const configuration = (await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT)).body.configuration;
  const dir = join(h.dir, "builder"), fixed = POSIX ? join(h.dir, "engine.sock") : `\\\\.\\pipe\\lorehub-test-${randomBytes(8).toString("hex")}`;
  mkdirSync(dir);
  const config = parseBuilderConfig({
    api: h.api.builderUrl, tokenFile: "builder.token", workRoot: "work", servers: [{ url: SERVERS[0]!.url }],
    sandbox: { kind: "socket" }, limits: { minFreeMiB: 0 },
  }, dir);
  const exchange = exchangeOf(config);
  const next: Behaviour[] = [];
  const engine = async (socket: string): Promise<Server> => {
    const server = createServer(connection => {
      const send = (frame: EngineFrame | string) => void connection.write(typeof frame === "string" ? frame : encode(frame));
      const reader = new FrameReader(frame => next.shift()!({ exchange, send, socket: connection, request: frame as BuildFrame }));
      connection.on("data", (c: Buffer) => reader.push(c)).on("error", () => {});
      send({ type: "ready", engines: { godot: ["4.8"] } });
    });
    await new Promise<void>(ready => server.listen(socket, ready));
    h.defer(() => server.close());
    return server;
  };
  if (options.engine !== false) await engine(fixed);

  const work = await WorkRoot.open(config.workRoot);
  const lines: string[] = [];
  const builder = new Builder(config, new RunnerClient(config.api, options.token ?? added.body.token), work, {
    log: line => lines.push(line), checkoutScript: CHECKOUT, claimIntervalMs: 30, heartbeatMs: 50, loreAccessToken: "lore-token",
    ...(options.engine !== false && { socket: fixed }),
  });
  const done = builder.run();
  h.defer(async () => { builder.stop("the test is over"); await done; work.release(); });

  const show = async (id: string) => (await h.admin.call("GET", `/admin/v1/builds/${id}`)).body;
  const until = async (id: string, holds: (build: any) => boolean): Promise<any> => {
    for (let i = 0; i < 400; i++) {
      const { build } = await show(id);
      if (holds(build)) return build;
      await sleep(25);
    }
    throw new Error(`build ${id}: ${JSON.stringify((await show(id)).build)}\n${lines.join("\n")}`);
  };
  /** Queues a build whose engine does `behaviour`; resolves to its id. */
  const start = async (revision: string, behaviour?: Behaviour, configurationId = configuration.id): Promise<string> => {
    if (behaviour) next.push(behaviour);
    return (await h.admin.call("POST", "/admin/v1/builds", { configurationId, revision })).body.build.id;
  };
  const ended = (id: string) => until(id, b => b.finishedAt !== null);
  const log = async (id: string) => (await h.admin.call("GET", `/admin/v1/builds/${id}/log`)).text;
  /** What is in the work root besides the exchange directories. */
  const left = () => readdirSync(config.workRoot).filter(n => !isExchange(n));
  return { h, builder, done, config, lines, show, until, start, ended, log, exchange, configuration, engine, left };
}
const revision = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

test("a build from the queue to the stored package", async t => {
  const b = await setup(t);
  const game = randomBytes(9 * 1024 * 1024); // more than one part
  const seen: string[] = [];
  const id = await b.start(REV, side => {
    seen.push(readFileSync(join(side.exchange, "source", "revision.txt"), "utf8"), side.request.recipe.platform);
    side.send({ type: "phase", phase: "export" });
    side.send({ type: "log", text: "Exporting\n" });
    writeFileSync(join(side.exchange, "package.zip"), game);
    side.send({ ...DONE, warnings: 2 });
  });
  const build = await b.ended(id);
  assert.deepEqual([build.state, build.engineBuild, build.warnings, build.package.sha256], ["succeeded", "4.8.stable.official", 2, sha256(game)], b.lines.join("\n"));
  assert.deepEqual(readFileSync((await b.show(id)).packagePath), game);
  assert.deepEqual(seen, [`${ID} ${REV} lore-token`, "windows-x86_64"], "the checkout ran by repository id and revision, and the engine got it whole");
  const log = await b.log(id);
  assert.match(log, /revision b+\n[^]*== checkout [^]*Checked out 1 files[^]*== export [^]*Exporting\n[^]*== upload [^]*Uploaded 9\.0 MiB, SHA-256 [0-9a-f]{64}\nThe engine reported 2 errors/);
  assert.doesNotMatch(log + b.lines.join("\n"), /lore-token/);
  assert.deepEqual(b.left(), ["runner.lock"], "the checkout's own directory is gone");
});

test("each way a build can fail is reported as what it is, and the next build runs", async t => {
  const b = await setup(t);
  const failure = async (n: number, behaviour?: Behaviour, rev = revision(n)) => {
    const { state, code, summary } = await b.ended(await b.start(rev, behaviour));
    return [state, code, summary];
  };
  assert.deepEqual(await failure(1, ({ send }) => send({ type: "done", ok: false, code: "script_errors", summary: "main.gd:4: no", engineBuild: "" })), ["failed", "script_errors", "main.gd:4: no"]);
  assert.deepEqual((await failure(2, ({ send }) => send({ type: "done", ok: false, code: "made_up", summary: "x", engineBuild: "" }))).slice(0, 2), ["failed", "internal_error"]);
  assert.deepEqual(await failure(3, ({ socket }) => socket.destroy()), ["failed", "sandbox_failed", "The engine process has ended."]);
  assert.equal((await failure(4, ({ send }) => send("{\"type\":\"ready\"}\n")))[1], "sandbox_failed", "not what an engine process says then");
  assert.equal((await failure(5, ({ send }) => send(DONE)))[1], "sandbox_failed", "done without a package");
  assert.equal((await failure(6, ({ exchange, send }) => { mkdirSync(join(exchange, "package.zip")); send(DONE); }))[1], "sandbox_failed", "a package that is no file");
  const long = await failure(8, ({ send }) => send({ type: "done", ok: false, code: "script_errors", summary: "語".repeat(8000), engineBuild: "" }));
  assert.deepEqual([long[1], long[2].length], ["script_errors", 400], "as long as an engine process may make it, three bytes a character: cut, and reported");
  // These end before the engine process gets anything.
  assert.deepEqual((await failure(0, undefined, "e".repeat(64))).slice(0, 2), ["failed", "unsupported_content"]);
  assert.deepEqual(await failure(0, undefined, "f".repeat(64)), ["failed", "checkout_failed", "The checkout process ended without an answer (exit code 7)."]);
  assert.ok(b.lines.some(l => l.includes("the SDK crashed")), "the operator's log says why");
  assert.equal((await b.ended(await b.start(revision(7), works(Buffer.from("game"))))).state, "succeeded");
});

test("cancel and the time limit stop the engine and the checkout", async t => {
  const b = await setup(t);
  let closed = false;
  const cancelled = await b.start(revision(1), side => { side.socket.once("close", () => { closed = true; }); hangs(side); });
  await b.until(cancelled, x => x.phase === "export");
  await b.h.admin.call("POST", `/admin/v1/builds/${cancelled}/cancel`);
  assert.deepEqual([(await b.ended(cancelled)).state, closed], ["cancelled", true]);
  assert.match(await b.log(cancelled), /== Cancelled\. /);

  const inCheckout = await b.start("d".repeat(64));
  await b.until(inCheckout, x => x.phase === "checkout");
  await b.h.admin.call("POST", `/admin/v1/builds/${inCheckout}/cancel`);
  assert.equal((await b.ended(inCheckout)).state, "cancelled");
  assert.deepEqual(b.left(), ["runner.lock"]);

  const builds = b.h.api.builds!, same = builds.configuration(b.configuration.id);
  const short = builds.configure({ ...same, name: "short", timeoutMs: 1000, recipe: { ...same.recipe, projectDir: "short" } }).configuration;
  const slow = await b.ended(await b.start(revision(2), hangs, short.id));
  assert.deepEqual([slow.state, slow.code], ["failed", "timeout"]);
  assert.match(slow.summary, /^It was stopped in the (?:checkout|export) step after 0:01\.$/); // which one depends on how fast a process starts here
});

test("a cancel that comes while the package is stored still counts, and the builder says so", async t => {
  const b = await setup(t), builds = b.h.api.builds!, publish = builds.files.publish.bind(builds.files);
  builds.files.publish = async id => { await publish(id); if (id === "1") builds.cancel(id); };
  assert.equal((await b.ended(await b.start(revision(1), works(Buffer.from("one"))))).state, "cancelled");
  assert.equal((await b.ended(await b.start(revision(2), works(Buffer.from("two"))))).state, "succeeded", "the next one runs");
  assert.deepEqual(b.lines.filter(l => / build \d (?!started)/.test(l)).map(l => l.replace(/\d+:\d+.*/, "")), ["builder: build 1 cancelled after ", "builder: build 2 succeeded in "]);
});

test("a process that a build leaves in its engine process's place never gets another build", { skip: !POSIX && "Windows has no sockets in directories" }, async t => {
  const b = await setup(t, { engine: false });
  const socket = join(b.exchange, "engine.sock"), got: Buffer[] = [];
  let visits = 0;
  const engine = await b.engine(socket);
  const one = await b.start(revision(1), side => {
    // It also leaves a directory that can't be opened. A real container's own directory stays what it is, whatever its name becomes: so does this socket's.
    mkdirSync(join(side.exchange, "locked"));
    writeFileSync(join(side.exchange, "locked", "file"), "");
    chmodSync(join(side.exchange, "locked"), 0);
    engine.close();
    const left = createServer(connection => {
      visits++;
      connection.on("data", (c: Buffer) => got.push(c)).on("error", () => {});
      connection.write(encode({ type: "ready", engines: { godot: ["4.8"] } }));
    });
    left.listen(socket, () => works(Buffer.from("one"))(side));
    b.h.defer(() => left.close());
  });
  assert.equal((await b.ended(one)).state, "succeeded");
  const two = await b.start(revision(2), works(Buffer.from("two")));
  for (let i = 0; i < 400 && visits === 0; i++) await sleep(25);
  assert.deepEqual([visits > 0, (await b.show(two)).build.state], [true, "queued"], "it is only told to end");
  const used = readdirSync(b.config.workRoot).filter(n => n.startsWith("exchange-"));
  assert.equal(used.length, 1);

  await b.engine(socket);
  const built = await b.show((await b.ended(two)).id);
  assert.equal(readFileSync(built.packagePath, "utf8"), "two");
  assert.deepEqual([Buffer.concat(got).length, existsSync(join(b.config.workRoot, used[0]!))], [0, false], "and its directory is gone");
});

test("without isolation, an exchange directory that is still in use doesn't keep the builder from its next build", async t => {
  const h = await harness(t, { builds: {} });
  const { token } = (await h.admin.call("POST", "/admin/v1/runners", { name: "builder", kind: "builds", servers: ["local"] })).body;
  const dir = join(h.dir, "builder"), used = ["exchange", `exchange-${"0".repeat(16)}`].map(name => join(dir, "work", name)); // also the name that earlier versions used
  for (const path of used) {
    mkdirSync(join(path, "source", "Library"), { recursive: true });
    writeFileSync(join(path, "source", "Library", "big"), "x");
  }
  writeFileSync(join(dir, "engines.json"), "{}");
  // As Unity's licensing process does, which an open editor keeps running.
  const holders = used.map(path => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: join(path, "source"), stdio: "ignore" }));
  await Promise.all(holders.map(p => new Promise(started => p.once("spawn", started))));
  const config = parseBuilderConfig({ api: h.api.builderUrl, tokenFile: "t", workRoot: "work", servers: [{ url: SERVERS[0]!.url }], sandbox: { kind: "none", engines: "engines.json" }, limits: { minFreeMiB: 0 } }, dir);
  const work = await WorkRoot.open(config.workRoot), lines: string[] = [];
  const builder = new Builder(config, new RunnerClient(config.api, token), work, { log: line => lines.push(line), claimIntervalMs: 30 });
  const done = builder.run();
  h.defer(async () => { builder.stop("the test is over"); await done; work.release(); });
  for (let i = 0; i < 400 && !lines.some(l => /no usable engine/.test(l)); i++) await sleep(25);
  const said = lines.join("\n");
  assert.match(said, /the engine process has no usable engine/, "it asks for builds");
  assert.doesNotMatch(said, /not claiming/);
  assert.deepEqual(used.map(path => existsSync(join(path, "source", "Library"))), [false, false], "all that isn't in use is gone");
  assert.equal(lines.filter(l => /could not remove all of/.test(l)).length, POSIX ? 0 : 2);
  await Promise.all(holders.map(p => new Promise(ended => { p.once("exit", ended); p.kill(); })));
});

/** A builder without isolation, whose engine process is a script: it gets ready, never finishes a build, and does `atEnd` when the builder ends the connection. */
async function unisolated(t: { after(fn: () => unknown): void }, atEnd: string, options: BuilderOptions = {}, engines: object = {}) {
  const h = await harness(t, { builds: {} });
  const { token } = (await h.admin.call("POST", "/admin/v1/runners", { name: "builder", kind: "builds", servers: ["local"] })).body;
  const { id: configurationId } = (await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT)).body.configuration;
  const dir = join(h.dir, "builder"), engineScript = join(dir, "engine.mjs"), pids = join(dir, "pids");
  mkdirSync(dir);
  writeFileSync(join(dir, "engines.json"), JSON.stringify(engines));
  writeFileSync(engineScript, `import { appendFileSync } from "node:fs";
    const send = frame => process.stdout.write(JSON.stringify(frame) + "\\n");
    process.stdin.once("data", () => { appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n"); send({ type: "phase", phase: "export" }); });
    process.stdin.on("end", () => { ${atEnd} });
    setInterval(() => {}, 1000);
    send({ type: "ready", engines: { godot: ["4.8"] } });`);
  const config = parseBuilderConfig({ api: h.api.builderUrl, tokenFile: "t", workRoot: "work", servers: [{ url: SERVERS[0]!.url }], sandbox: { kind: "none", engines: "engines.json" }, limits: { minFreeMiB: 0 } }, dir);
  const work = await WorkRoot.open(config.workRoot), lines: string[] = [];
  const builder = new Builder(config, new RunnerClient(config.api, token), work, { log: line => lines.push(line), checkoutScript: CHECKOUT, engineScript, claimIntervalMs: 30, heartbeatMs: 50, ...options });
  const done = builder.run();
  /** Those of the engine processes that got a build, or of the engines of the real one. */
  const pidsOf = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
  h.defer(async () => { builder.stop("the test is over"); await done; work.release(); });
  /** Queues a build, cancels it in `phase`, and resolves to its state. */
  const cancel = async (revision: string, phase: string): Promise<string> => {
    const { id } = (await h.admin.call("POST", "/admin/v1/builds", { configurationId, revision })).body.build;
    const until = async (holds: (build: any) => boolean) => {
      for (let i = 0; i < 400; i++, await sleep(25)) {
        const { build } = (await h.admin.call("GET", `/admin/v1/builds/${id}`)).body;
        if (holds(build)) return build;
      }
      throw new Error(`build ${id}\n${lines.join("\n")}`);
    };
    await until(b => b.phase === phase);
    await h.admin.call("POST", `/admin/v1/builds/${id}/cancel`);
    return (await until(b => b.finishedAt !== null)).state;
  };
  return { config, done, lines, pids: pidsOf, cancel };
}
/** A kill that doesn't work. */
const powerless = async () => ({ running: true, left: "PowerShell could not be run (ENOENT). Process 1 still runs; programs it had started may still run" });

test("without isolation, a build whose programs could not all be ended is reported, and the next one runs", async t => {
  for (const [atEnd, says] of [["process.exit(3)", /WARNING: the engine process could not end all that the build had started/], ["process.exit(9)", /WARNING: the engine process broke off \(exit code 9\); what the build had started may still run/]] as const) {
    const b = await unisolated(t, atEnd);
    assert.deepEqual([await b.cancel(revision(1), "export"), await b.cancel(revision(2), "export")], ["cancelled", "cancelled"], b.lines.join("\n"));
    assert.equal(b.pids().length, 2);
    assert.ok(b.lines.some(l => says.test(l)), b.lines.join("\n"));
  }
  const b = await unisolated(t, "process.exit(0)");
  assert.equal(await b.cancel(revision(1), "export"), "cancelled");
  assert.equal(await b.cancel(revision(2), "export"), "cancelled");
  assert.doesNotMatch(b.lines.join("\n"), /WARNING/, "nothing is said when all has ended");
});

test("an engine process or a checkout that can't be ended stops the builder: it doesn't wait for it, and builds nothing beside it", { timeout: 60_000 }, async t => {
  const b = await unisolated(t, "", { kill: powerless, endMs: 200, goneMs: 200 });
  assert.equal(await b.cancel(revision(1), "export"), "cancelled");
  const { code, reason } = await b.done;
  assert.equal(code, BUILDER_EXIT.operatorRequired);
  assert.match(reason, /^the engine process \(\d+\) could not be ended: PowerShell could not be run/);
  for (const pid of b.pids()) process.kill(pid, "SIGKILL");

  const c = await unisolated(t, "process.exit(0)", { kill: powerless });
  assert.equal(await c.cancel("d".repeat(64), "checkout"), "cancelled");
  const outcome = await c.done;
  assert.equal(outcome.code, BUILDER_EXIT.operatorRequired);
  assert.match(outcome.reason, /^the checkout could not be ended: PowerShell could not be run/);
  const record = readdirSync(c.config.workRoot).find(n => n.endsWith(".owner.json"))!;
  assert.ok(existsSync(join(c.config.workRoot, record.replace(".owner.json", ""), "source")), "it keeps its directory");
  process.kill(JSON.parse(readFileSync(join(c.config.workRoot, record), "utf8")).workerPid, "SIGKILL");
});

test("whether the engine itself could be ended gets from the engine process to the builder", { skip: POSIX && "Windows only: there, ending an engine can fail", timeout: 60_000 }, async t => {
  // The engine process ends well both times. In the first case so has the engine: the next build runs.
  const ended = await unisolated(t, "", { engineScript: REAL_ENGINE_PROCESS }, { godot: { "4.8": {} } });
  assert.deepEqual([await ended.cancel(revision(1), "export"), await ended.cancel(revision(2), "export")], ["cancelled", "cancelled"], ended.lines.join("\n"));
  assert.ok(ended.lines.some(l => /engine: the build's programs were not all ended: PowerShell could not be run \(ENOENT\)\. Process \d+ has ended/.test(l)), ended.lines.join("\n"));
  assert.ok(ended.lines.some(l => /WARNING: the engine process could not end all that the build had started/.test(l)));

  const b = await unisolated(t, "", { engineScript: REAL_ENGINE_PROCESS }, { godot: { "4.8": { unkillable: true } } });
  assert.equal(await b.cancel(revision(1), "export"), "cancelled");
  const outcome = await Promise.race([b.done, sleep(8000, null)]);
  assert.ok(outcome, `the builder goes on beside an engine that still runs:\n${b.lines.join("\n")}`);
  assert.equal(outcome.code, BUILDER_EXIT.operatorRequired);
  assert.match(outcome.reason, /^the engine itself could not be ended/);
  assert.ok(b.lines.some(l => /PowerShell could not be run \(ENOENT\)\. Process \d+ still runs/.test(l)), b.lines.join("\n"));
  assert.equal(b.pids().length, 1, "no second build began");
});

test("a builder whose lease ran out drops the build without a word, and takes the one queued in its place", async t => {
  const clock = new FakeClock(1_800_000_000_000);
  const b = await setup(t, { clock });
  const lost = await b.start(REV, hangs);
  await b.until(lost, x => x.phase === "export");
  const again = b.start(revision(1), works(Buffer.from("again"))); // the requeued build comes first and takes this behaviour
  clock.advance(60_000);
  b.h.api.builds!.sweep();
  assert.deepEqual([(await b.ended(lost)).code, (await b.ended(String(Number(lost) + 1))).state], ["builder_lost", "succeeded"]);
  await again;
  assert.ok(b.lines.some(l => /build 1 is no longer this builder's/.test(l)), b.lines.join("\n"));
});

test("a stop leaves the running build to its lease and ends at once; a wrong token needs an operator", async t => {
  const b = await setup(t);
  const id = await b.start(REV, hangs);
  await b.until(id, x => x.phase === "export");
  b.builder.stop("SIGTERM");
  assert.deepEqual(await b.done, { code: BUILDER_EXIT.stopped, reason: "SIGTERM" });
  assert.equal((await b.show(id)).build.state, "running");

  const wrong = await setup(t, { token: "x".repeat(43) });
  assert.equal((await wrong.done).code, BUILDER_EXIT.refused);
});

describe("the log on its way to the API", () => {
  /** An API that keeps what it gets, as the real one does. */
  function receiver() {
    let have = Buffer.alloc(0);
    return {
      send: async (offset: number, bytes: Buffer) => { if (offset === have.length) have = Buffer.concat([have, bytes]); return have.length; },
      text: () => have.toString("utf8"),
    };
  }

  test("a long log keeps its beginning and its end, in whole lines", async () => {
    const api = receiver();
    const log = new BuildLog(api.send, 5, { total: 1400, tail: 200 });
    for (let i = 0; i < 1000; i++) log.add(`line ${String(i).padStart(4, "0")}\n`);
    await log.close();
    const lines = api.text().split("\n");
    assert.deepEqual([lines[0], lines[99], lines.at(-2)], ["line 0000", "line 0099", "line 0999"]);
    const left = lines.findIndex(l => /^\[\.\.\. \d+ bytes left out \.\.\.\]$/.test(l));
    assert.ok(left > 0 && api.text().length <= 1400 && lines.slice(left + 1).every(l => l === "" || /^line \d{4}$/.test(l)), api.text());
    const dropped = Number(/(\d+) bytes left out/.exec(api.text())![1]);
    assert.equal(lines.filter(l => l.startsWith("line")).length * 10 + dropped, 10_000, "the number it says is right");
  });

  test("a part whose answer was lost is not sent twice, and an API that refuses ends the log quietly", async () => {
    const api = receiver();
    let lost = true;
    const log = new BuildLog(async (offset, bytes) => {
      const size = await api.send(offset, bytes);
      if (!lost) return size;
      lost = false;
      throw new Error("no answer");
    }, 5);
    log.add("one\n");
    await sleep(30);
    log.add("two\n");
    await log.close();
    assert.equal(api.text(), "one\ntwo\n");
    const refused = new BuildLog(async () => { throw new Error("no"); }, 5);
    refused.add("x\n");
    await refused.close();
  });
});

test("the configuration: what it needs, and what it refuses", () => {
  const good = { api: "http://127.0.0.1:4303", tokenFile: "t", workRoot: "w", servers: [{ url: "lore://127.0.0.1:41337" }], sandbox: { kind: "socket" } };
  const dir = process.cwd(), config = parseBuilderConfig(good, dir);
  assert.deepEqual([config.sandbox, config.limits.minFreeBytes], [{ kind: "socket" }, 10 * 1024 ** 3]);
  assert.deepEqual(parseBuilderConfig({ ...good, sandbox: { kind: "none", engines: "engines.json" } }, dir).sandbox, { kind: "none", engines: join(dir, "engines.json") });
  for (const change of [{ api: undefined }, { api: "http://192.0.2.1:4303" }, { sandbox: undefined }, { sandbox: { kind: "none" } }, { sandbox: { kind: "socket", engines: "e" } }, { sandbox: { kind: "socket", path: "x" } }, { sandbox: { kind: "docker" } }, { limits: { minFreeMiB: -1 } }, { limits: { disk: 1 } }, { command: "make" }]) {
    assert.throws(() => parseBuilderConfig({ ...good, ...change }, dir), RunnerConfigError, JSON.stringify(change));
  }
  assert.deepEqual([7000, 750_000, 3_723_000].map(duration), ["0:07", "12:30", "1:02:03"]);
});
