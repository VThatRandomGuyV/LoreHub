/**
 * The builder's loop (docs/builds.md, "Builder"): one build at a time. It holds the builder token
 * and the Lore access token, and never runs a project's code: it checks the revision out, hands
 * it to the engine process, and takes the package back.
 *
 * It claims a build only once an engine process is ready for it. The checkout is made in a
 * private directory and then moved into the exchange directory whole: the builder never writes
 * through a directory that the engine process could have changed.
 *
 * Every build gets a new exchange directory. A container is bound to the directory that is there
 * when it starts, so an engine process that answers in the new one was started after the last
 * build. A project can leave a process behind and even keep its container from ending, but that
 * process sees only the old directory: it never gets another build or another project's files.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BUILD_FAILURES, BUILDER_PROTOCOL, CLAIM_INTERVAL_MS, HEARTBEAT_MS, isBuildFailure, MAX_PACKAGE_PART_BYTES, summaryText,
  type ClaimAnswer, type ClaimedBuild,
} from "@lorehub/builds";
import type { RunnerClient } from "@lorehub/runner/client";
import type { WorkRoot } from "@lorehub/runner/work-root";
import { BuildError } from "./adapter.ts";
import { runCheckout } from "./checkout.ts";
import { backoff, BuildCalls, claim, claimAnswer, StaleBuild } from "./client.ts";
import { exchangeOf, isExchange, RETIRED_EXCHANGE, type BuilderConfig } from "./config.ts";
import { PACKAGE, SOCKET, SOURCE } from "./frames.ts";
import { BuildLog } from "./log.ts";
import { removeTree, StillRuns } from "./processes.ts";
import { EngineProcess, type ChildOptions } from "./sandbox.ts";

/** Exit codes, as the report runner's (docs/runner.md): 2, 3 and 4 need an operator. */
export const BUILDER_EXIT = { stopped: 0, failed: 1, usage: 2, refused: 3, operatorRequired: 4 } as const;
export interface BuilderOutcome { code: typeof BUILDER_EXIT[keyof typeof BUILDER_EXIT]; reason: string }

export interface BuilderOptions extends ChildOptions {
  loreAccessToken?: string | null;
  /** Operator messages, one line each. Default: stderr. */
  log?: (line: string) => void;
  /** Tests: another checkout child, a fixed place where the engine process listens, shorter intervals. */
  checkoutScript?: string;
  socket?: string;
  claimIntervalMs?: number;
  heartbeatMs?: number;
}

/** Why the work on a build stops early. */
type End = "cancelled" | "timeout" | "disk_full" | "stale" | "stopping";
class Ended extends Error {
  readonly end: End;
  constructor(end: End) {
    super(end);
    this.end = end;
  }
}

/** A running build is stopped when less than this is left on the disk, so that nothing else on it fails. */
const DISK_FLOOR_BYTES = 1024 * 1024 * 1024;
/** How long the builder tries to report an ended build to an API that does not answer. */
const REPORT_MS = 10 * 60_000;

const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
/** `0:07`, `12:30`, `1:02:03`. */
export function duration(ms: number): string {
  const s = Math.floor(ms / 1000), parts = [Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, "0"));
  return s >= 3600 ? `${Math.floor(s / 3600)}:${parts.join(":")}` : parts.join(":").replace(/^0/, "");
}

export class Builder {
  readonly #config: BuilderConfig;
  readonly #client: RunnerClient;
  readonly #work: WorkRoot;
  readonly #options: BuilderOptions;
  #exchange: string;
  /** Used exchange directories that could not be removed yet; each is logged once. */
  readonly #stuck = new Set<string>();
  readonly #log: (line: string) => void;
  readonly #stop = new AbortController();
  #stopReason = "";
  /** The last trouble reported, so that a lasting one is logged once. */
  #trouble = "";
  /** Whether a build may have used the exchange directory. An earlier builder may have left one. */
  #used = true;
  /** An engine, or one of the builder's own processes, that can't be ended, and why. */
  #survivor: string | null = null;

  constructor(config: BuilderConfig, client: RunnerClient, work: WorkRoot, options: BuilderOptions = {}) {
    this.#config = config;
    this.#client = client;
    this.#work = work;
    this.#options = options;
    this.#exchange = exchangeOf(config);
    const log = options.log ?? ((line: string) => console.error(line));
    this.#log = line => log(`builder: ${line}`);
  }

  /** Stops the builder. A running build is left to its lease: the API queues it once more. */
  stop(reason: string): void {
    this.#stopReason ||= reason;
    this.#stop.abort(new Ended("stopping"));
  }

  async run(): Promise<BuilderOutcome> {
    if (this.#work.kept.length) {
      return { code: BUILDER_EXIT.operatorRequired, reason: `the work root holds directories whose checkout may still run; once nothing uses them, delete them:\n${this.#work.kept.map(k => `  ${k.path}: ${k.reason}`).join("\n")}` };
    }
    for (let failures = 0; !this.#stop.signal.aborted;) {
      let engine: EngineProcess;
      try {
        this.#renewExchange();
        engine = await this.#engine();
      } catch (e) {
        if (e instanceof StillRuns) return this.#needsPerson(e.message);
        // Between two builds the engine's container restarts, which takes a moment and is no trouble.
        if (failures >= 3) this.#report(`not claiming builds: ${(e as Error).message}`);
        await this.#pause(backoff(failures++));
        continue;
      }
      try {
        const installed = Object.entries(engine.engines).flatMap(([name, versions]) => versions.map(v => `${name} ${v}`));
        this.#report(installed.length ? `ready to build with ${installed.join(", ")}` : "the engine process has no usable engine; see its log");
        const claimed = await this.#claim(engine);
        if (claimed && "code" in claimed) return claimed;
        failures = claimed ? 0 : failures + 1;
        this.#used = claimed !== null;
        if (claimed) await this.#build(claimed, engine);
        else await this.#pause(backoff(failures - 1));
      } finally {
        // Its container starts again once the connection ends, and should find the new directory then.
        if (this.#config.sandbox.kind === "socket") try { this.#renewExchange(); } catch { /* tried again, and reported, before the next build */ }
        const { running, left } = await engine.close();
        if (running) this.#survivor ??= left;
        // The next build can still run: it gets a directory of its own.
        else if (left !== null) this.#log(`WARNING: ${left}. See docs/builds.md, "When a build can't be ended"`);
      }
      if (this.#survivor !== null) return this.#needsPerson(this.#survivor);
    }
    return { code: BUILDER_EXIT.stopped, reason: this.#stopReason };
  }

  /** The end for a process that can't even be killed: with another build beside it, there would be two at a time. */
  #needsPerson(why: string): BuilderOutcome {
    return { code: BUILDER_EXIT.operatorRequired, reason: `${why}. End it, or restart the computer, and then start the builder again` };
  }

  /** Puts a new, empty exchange directory in the place of a used one, which keeps another name until its container is gone. */
  #renewExchange(): void {
    if (!this.#used) return;
    const retired = () => `${exchangeOf(this.#config)}-${randomBytes(8).toString("hex")}`;
    if (this.#config.sandbox.kind === "none") {
      // Windows doesn't rename a directory that something still uses. Nothing needs the old name here, so that can't keep the next build waiting.
      this.#exchange = retired();
      mkdirSync(this.#exchange, { mode: 0o700 });
      this.#used = false;
      return;
    }
    const next = `${this.#exchange}.new`;
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { mode: 0o700 });
    if (existsSync(this.#exchange)) renameSync(this.#exchange, retired());
    renameSync(next, this.#exchange);
    this.#used = false;
  }

  /** An engine process for the exchange directory as it is now. */
  async #engine(): Promise<EngineProcess> {
    const { sandbox, workRoot } = this.#config;
    const socket = (directory: string) => this.#options.socket ?? join(directory, SOCKET);
    const retired = readdirSync(workRoot).filter(name => (sandbox.kind === "none" ? isExchange(name) : RETIRED_EXCHANGE.test(name))).map(name => join(workRoot, name)).filter(path => path !== this.#exchange);
    let engine: EngineProcess;
    try {
      engine = sandbox.kind === "socket" ? await EngineProcess.connect(socket(this.#exchange)) : await EngineProcess.start(sandbox.engines, this.#exchange, line => this.#log(line), this.#options);
    } catch (e) {
      // One that was started before the directory was replaced waits in the old one: it ends, and starts again in the new one.
      if (sandbox.kind === "socket") for (const directory of retired) await EngineProcess.dismiss(socket(directory));
      throw e;
    }
    // No engine process uses the old directories any more. Programs that outlive theirs may: what they use stays, and is tried again.
    for (const directory of retired) {
      try {
        await removeTree(directory);
        this.#stuck.delete(directory);
      } catch (e) {
        if (!this.#stuck.has(directory)) this.#log(`could not remove all of ${directory} (${(e as Error).message}); trying again after each build`);
        this.#stuck.add(directory);
      }
    }
    return engine;
  }

  /** Logs a state that lasts, once. */
  #report(trouble: string): void {
    if (trouble !== this.#trouble) this.#log(trouble);
    this.#trouble = trouble;
  }

  #pause(ms: number, signal = this.#stop.signal): Promise<void> {
    return sleep(ms, undefined, { signal }).catch(() => {});
  }

  #freeBytes(): number {
    const disk = statfsSync(this.#work.root);
    return disk.bavail * disk.bsize;
  }

  /** Asks for a build until there is one; null when the engine process has gone or the builder stops. */
  async #claim(engine: EngineProcess): Promise<ClaimAnswer | BuilderOutcome | null> {
    const signal = AbortSignal.any([this.#stop.signal, engine.ended]);
    const servers = this.#config.servers.map(s => s.key);
    for (let errors = 0; !signal.aborted;) {
      const free = this.#freeBytes(), needed = this.#config.limits.minFreeBytes;
      if (free < needed) {
        this.#report(`${mib(free)} MiB are free on the work root's disk, less than the required ${mib(needed)} MiB; not claiming builds until there is more`);
        await this.#pause(60_000, signal);
        continue;
      }
      const answer = await claim(this.#client, { protocol: BUILDER_PROTOCOL, servers, engines: engine.engines }, signal);
      if (signal.aborted) return null;
      const status = answer.kind === "answer" ? answer.status : 0;
      if (status === 401) return { code: BUILDER_EXIT.refused, reason: "the API does not accept this builder's token (revoked, wrong, or a report runner's)" };
      if (status === 426) return { code: BUILDER_EXIT.refused, reason: "the API speaks another builder protocol version: upgrade both together" };
      if (status === 200 || status === 204) {
        errors = 0;
        const claimed = status === 200 ? claimAnswer((answer as { body: unknown }).body) : null;
        if (claimed && servers.includes(claimed.build.server)) return claimed;
        if (status === 200) this.#log("the API's claim answer makes no sense; its lease will run out");
        await this.#pause(this.#options.claimIntervalMs ?? CLAIM_INTERVAL_MS, signal);
        continue;
      }
      this.#report(answer.kind === "answer" ? `the API refused a claim (${answer.status} ${answer.code ?? ""}); trying again` : `the API does not answer (${answer.error}); trying again`);
      await this.#pause(backoff(errors++), signal);
    }
    return null;
  }

  // ---------------------------------------------------------------- one build

  async #build({ build, leaseToken }: ClaimAnswer, engine: EngineProcess): Promise<void> {
    const started = performance.now();
    const elapsed = () => duration(performance.now() - started);
    /** Ends the work; ends every call about the build. */
    const work = new AbortController(), calls = new AbortController(), beating = new AbortController();
    let phase = "checkout", reporting = false;
    const end = (why: End) => {
      work.abort(new Ended(why));
      if (why === "stale" || why === "stopping") calls.abort(new Ended(why));
    };
    const onStop = () => end("stopping");
    this.#stop.signal.addEventListener("abort", onStop, { once: true });
    if (this.#stop.signal.aborted) onStop();
    const timer = setTimeout(() => end("timeout"), build.timeoutMs);

    const api = new BuildCalls(this.#client, build.id, leaseToken, calls.signal);
    const beats = (async () => {
      while (!beating.signal.aborted) {
        try {
          if (await api.heartbeat(phase)) end("cancelled");
        } catch (e) {
          // While the end is reported, the answer to that report says what became of the build.
          if (e instanceof StaleBuild && !reporting) end("stale");
          if (calls.signal.aborted) return;
        }
        if (this.#freeBytes() < Math.min(DISK_FLOOR_BYTES, this.#config.limits.minFreeBytes)) end("disk_full");
        await this.#pause(this.#options.heartbeatMs ?? HEARTBEAT_MS, beating.signal);
      }
    })();
    const log = new BuildLog((offset, bytes) => api.part("log", offset, bytes));
    const enter = (name: string) => {
      phase = name;
      log.add(`\n== ${name} (${elapsed()}) ==\n`);
    };

    const { recipe } = build;
    this.#log(`build ${build.id} started: ${build.repositoryName} at ${build.revision.slice(0, 12)}, ${recipe.engine} ${recipe.engineVersion} for ${recipe.platform}`);
    log.add(`Repository ${build.repositoryName}, revision ${build.revision}\nTarget: ${recipe.platform}, ${recipe.engine} ${recipe.engineVersion}, project directory: ${recipe.projectDir || "(root)"}\n`);
    let engineBuild = "";
    try {
      enter("checkout");
      await this.#checkout(build, work.signal, line => log.add(`${line}\n`));
      const done = await this.#runEngine(build, engine, work.signal, enter, text => log.add(text));
      engineBuild = done.engineBuild;
      if (!done.ok) throw new BuildError(isBuildFailure(done.code) ? done.code : "internal_error", done.summary);
      enter("upload");
      const sent = await this.#upload(build, api, work.signal);
      log.add(`Uploaded ${mib(sent.bytes)} MiB, SHA-256 ${sent.sha256}\n${done.warnings ? `The engine reported ${done.warnings} error${done.warnings === 1 ? "" : "s"} that did not stop the build.\n` : ""}`);
      reporting = true;
      clearTimeout(timer);
      await log.close();
      const state = await api.result({ ...sent, engineBuild, warnings: done.warnings });
      this.#log(`build ${build.id} ${state === "succeeded" ? `succeeded in ${elapsed()} (${mib(sent.bytes)} MiB)` : `${state} after ${elapsed()}`}`);
    } catch (e) {
      const failure = this.#failure(build, work.signal.aborted ? work.signal.reason : e, phase);
      if (failure === null) {
        this.#log(`build ${build.id} is no longer this builder's (${this.#stop.signal.aborted ? "stopping" : "cancelled, or its lease ran out"})`);
        return;
      }
      reporting = true;
      const giveUp = setTimeout(() => calls.abort(new Ended("stale")), REPORT_MS);
      try {
        const what = failure.code === "cancelled" ? "Cancelled." : `Failed: ${BUILD_FAILURES[failure.code]}`;
        log.add(`\n== ${what} (${elapsed()}) ==\n${failure.summary ? `${failure.summary}\n` : ""}`);
        await log.close();
        const state = await api.failure({ code: failure.code, summary: summaryText(failure.summary), engineBuild });
        this.#log(`build ${build.id} ${state} after ${elapsed()} (${failure.code})`);
      } catch (e2) {
        this.#log(`build ${build.id} ended (${failure.code}), but this could not be reported: ${(e2 as Error).message}`);
      } finally {
        clearTimeout(giveUp);
      }
    } finally {
      clearTimeout(timer);
      this.#stop.signal.removeEventListener("abort", onStop);
      beating.abort();
      calls.abort(new Ended("stale")); // a heartbeat or log part still under way has nothing left to say
      await Promise.all([beats, log.close()]);
    }
  }

  /** What to report for an error, or null when nothing may be reported. */
  #failure(build: ClaimedBuild, e: unknown, phase: string): { code: "cancelled" | keyof typeof BUILD_FAILURES; summary: string } | null {
    if (e instanceof StaleBuild) return null;
    if (e instanceof Ended) {
      if (e.end === "stale" || e.end === "stopping") return null;
      return { code: e.end, summary: e.end === "timeout" ? `It was stopped in the ${phase} step after ${duration(build.timeoutMs)}.` : "" };
    }
    if (e instanceof BuildError) return { code: e.code, summary: e.detail };
    this.#log(`build ${build.id}: unexpected error: ${(e as Error).stack ?? String(e)}`);
    return { code: "internal_error", summary: "The builder's own log says more." };
  }

  /** Checks the revision out in a private directory and moves it into the exchange directory. */
  async #checkout(build: ClaimedBuild, signal: AbortSignal, log: (line: string) => void): Promise<void> {
    const { limits, servers } = this.#config;
    const work = this.#work.prepare(randomBytes(16).toString("hex"), build.id);
    try {
      const directory = join(work.dir, SOURCE);
      mkdirSync(directory);
      const { files, bytes } = await runCheckout({
        request: {
          serverUrl: servers.find(s => s.key === build.server)!.url, repositoryId: build.repositoryId, revision: build.revision, directory,
          limits: { maxFiles: limits.maxFiles, maxBytes: limits.maxCheckoutBytes },
        },
        accessToken: this.#options.loreAccessToken ?? null,
      }, {
        signal, script: this.#options.checkoutScript, kill: this.#options.kill,
        onStart: pid => this.#work.recordWorker(work, pid),
        onOutput: text => this.#log(`build ${build.id}: the checkout printed:\n${text}`),
        onLeft: left => this.#log(`WARNING: build ${build.id}'s checkout: ${left}`),
      });
      log(`Checked out ${files} files, ${mib(bytes)} MiB.`);
      // Windows refuses to move a directory while a scanner still has one of its files open.
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(directory, join(this.#exchange, SOURCE));
          break;
        } catch (e) {
          if (!["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "") || attempt >= 20) throw new BuildError("sandbox_failed", `The checkout could not be handed to the engine process (${(e as NodeJS.ErrnoException).code}).`);
          await sleep(250, undefined, { signal });
        }
      }
    } catch (e) {
      if (e instanceof StillRuns) this.#survivor = e.message;
      throw e;
    } finally {
      // A checkout that still runs keeps its directory and the record of its pid: the next start looks at both.
      const removed = this.#survivor === null ? await this.#work.remove(work) : { ok: true as const };
      if (!removed.ok) this.#log(`could not remove ${work.dir} (${removed.error}); it is removed at the next start`);
    }
  }

  async #runEngine(build: ClaimedBuild, engine: EngineProcess, signal: AbortSignal, enter: (phase: string) => void, log: (text: string) => void) {
    const stop = () => void engine.close();
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      return await engine.build({ type: "build", recipe: build.recipe, maxPackageBytes: build.maxPackageBytes }, frame => (frame.type === "phase" ? enter(frame.phase) : log(frame.text)))
        .catch((e: unknown) => { throw new BuildError("sandbox_failed", `${(e as Error).message[0]!.toUpperCase()}${(e as Error).message.slice(1)}.`); });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Sends the package in parts. The digest is over the bytes that were sent. */
  async #upload(build: ClaimedBuild, api: BuildCalls, signal: AbortSignal): Promise<{ bytes: number; sha256: string }> {
    // The engine process made this name, so it may be anything: only a regular file is read, without following a link or waiting on a pipe.
    const file = await open(join(this.#exchange, PACKAGE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch((e: NodeJS.ErrnoException) => { throw new BuildError("sandbox_failed", `The engine process left no package (${e.code}).`); });
    try {
      const { size } = await file.stat().then(s => { if (!s.isFile() || s.size === 0) throw new BuildError("sandbox_failed", "The engine process left no package."); return s; });
      if (size > build.maxPackageBytes) throw new BuildError("output_too_large", `The package has ${mib(size)} MiB; the limit is ${mib(build.maxPackageBytes)} MiB.`);
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(Math.min(size, MAX_PACKAGE_PART_BYTES));
      for (let offset = 0; offset < size;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead === 0) throw new BuildError("sandbox_failed", "The package changed while it was sent.");
        const part = buffer.subarray(0, bytesRead);
        const has = await api.part("package", offset, part);
        if (has !== offset + bytesRead) throw new BuildError("internal_error", `The API has ${has} bytes of the package where ${offset + bytesRead} were expected.`);
        hash.update(part);
        offset = has;
      }
      return { bytes: size, sha256: hash.digest("hex") };
    } finally {
      await file.close();
    }
  }
}
