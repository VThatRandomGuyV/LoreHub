/**
 * The builder's side of the engine process (docs/builds.md, "Engine process"): a connection to
 * the one that listens on a socket, usually in its own container, or, for development, a child
 * of this process. What comes back is untrusted: anything that is not a well-formed frame ends
 * the connection.
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { InstalledEngines } from "@lorehub/builds";
import { encode, engineFrame, FrameReader, type BuildFrame, type EngineFrame } from "./frames.ts";
import { environment, killTree, POSIX } from "./processes.ts";

export type DoneFrame = Extract<EngineFrame, { type: "done" }>;
export type ProgressFrame = Extract<EngineFrame, { type: "phase" | "log" }>;

/** How long a started engine process may take to look at its installations. */
const READY_MS = 60_000;
/** How long a child may take to end by itself. Windows takes seconds to say what the engine has started. */
const END_MS = POSIX ? 5000 : 40_000;

export class EngineProcess {
  /** Aborted, with the reason, once the connection has ended. */
  readonly ended: AbortSignal;
  readonly #ended = new AbortController();
  readonly #output: Writable;
  readonly #close: () => Promise<void>;
  #engines: InstalledEngines | null = null;
  #onReady: (() => void) | null = null;
  #onProgress: ((frame: ProgressFrame) => void) | null = null;
  #onDone: ((frame: DoneFrame) => void) | null = null;

  private constructor(input: Readable, output: Writable, close: () => Promise<void>) {
    this.ended = this.#ended.signal;
    this.#output = output;
    this.#close = close;
    const reader = new FrameReader(value => this.#frame(value));
    input.on("data", (chunk: Buffer) => {
      if (this.ended.aborted) return;
      try {
        reader.push(chunk);
      } catch (e) {
        this.#end(`the engine process sent something unexpected (${(e as Error).message})`);
        void this.close();
      }
    });
    const ended = (e?: unknown) => this.#end(e instanceof Error ? `the connection to the engine process failed (${(e as NodeJS.ErrnoException).code ?? e.message})` : "the engine process has ended");
    for (const event of ["end", "close", "error"]) input.on(event, ended);
    output.on("error", ended);
  }

  /** Connects to the engine process that listens on `path`. */
  static connect(path: string): Promise<EngineProcess> {
    const socket = connect(path);
    return this.#ready(new EngineProcess(socket, socket, async () => { socket.destroy(); }));
  }

  /** Has an engine process that waits on `path`, if there is one, end: for it, a builder came and went. */
  static dismiss(path: string): Promise<void> {
    return new Promise(done => {
      const socket = connect(path, () => socket.destroy());
      socket.on("error", () => {});
      socket.once("close", () => done());
    });
  }

  /** Starts the engine process as a child: `sandbox: none`. */
  static start(engines: string, exchange: string, log: (line: string) => void): Promise<EngineProcess> {
    const script = fileURLToPath(new URL("./engine-main.ts", import.meta.url));
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, "--stdio", "--engines", engines, "--exchange", exchange], {
      env: environment({}), stdio: ["pipe", "pipe", "pipe"], detached: POSIX, windowsHide: true,
    });
    child.on("error", () => {}); // its streams end too
    const exited = new Promise<void>(done => child.once("close", () => done()));
    // On Windows, what outlives the engine (killTree) can hold this process's output open: don't wait for it.
    child.once("exit", () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 500));
    let line = "";
    child.stderr.on("data", (chunk: Buffer) => {
      const lines = (line + chunk.toString("utf8")).split("\n");
      line = lines.pop()!.slice(-4096);
      lines.forEach(log);
    });
    return this.#ready(new EngineProcess(child.stdout, child.stdin, async () => {
      if (child.pid === undefined) return;
      const running = () => child.exitCode === null && child.signalCode === null;
      // Only the engine process knows all that the engine has started. It ends that, and then itself, once its stdin has ended.
      child.stdin.destroy();
      if (running()) await Promise.race([exited, sleep(END_MS, undefined, { ref: false })]);
      if (running()) await killTree(child.pid);
      await exited;
    }));
  }

  static async #ready(engine: EngineProcess): Promise<EngineProcess> {
    const timer = setTimeout(() => engine.#end("the engine process did not get ready in time"), READY_MS);
    try {
      await new Promise<void>((ready, failed) => {
        engine.#onReady = ready;
        engine.ended.addEventListener("abort", () => failed(engine.ended.reason as Error), { once: true });
      });
      return engine;
    } catch (e) {
      await engine.close();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  get engines(): InstalledEngines {
    return this.#engines ?? {};
  }

  /** Has the engine process build. Rejects when the connection ends before the last frame. */
  build(request: BuildFrame, onProgress: (frame: ProgressFrame) => void): Promise<DoneFrame> {
    this.#onProgress = onProgress;
    return new Promise<DoneFrame>((done, failed) => {
      this.#onDone = done;
      if (this.ended.aborted) return failed(this.ended.reason as Error);
      this.ended.addEventListener("abort", () => failed(this.ended.reason as Error), { once: true });
      this.#output.write(encode(request));
    });
  }

  /** Ends the connection, and with it the engine; for a child of this process it waits for its exit. */
  async close(): Promise<void> {
    this.#end("the connection was closed");
    await this.#close();
  }

  #end(reason: string): void {
    if (!this.ended.aborted) this.#ended.abort(new Error(reason));
  }

  #frame(value: unknown): void {
    if (this.ended.aborted) return;
    const frame = engineFrame(value);
    if (!frame) throw new Error("not a frame");
    if ((frame.type === "ready") !== (this.#engines === null) || (frame.type !== "ready" && !this.#onDone)) throw new Error(`${frame.type} out of turn`);
    if (frame.type === "ready") {
      this.#engines = frame.engines;
      this.#onReady?.();
    } else if (frame.type === "done") {
      const done = this.#onDone!;
      this.#onDone = null; // nothing may follow
      done(frame);
    } else this.#onProgress!(frame);
  }
}
