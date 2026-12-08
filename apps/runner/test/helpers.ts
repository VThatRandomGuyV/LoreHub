// Stage 4b test helpers: the real runner (in this process) against the real stage 4a API (the
// processing harness, fake Lore browser) or a scripted fake API, with the stage 1 fake worker in
// place of the real one (no Lore server, no SDK).
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness } from "../../api/test/processing/harness.ts";
import { SERVERS } from "../../api/test/report-fixtures.ts";
import { RunnerClient } from "../src/client.ts";
import { loadRunnerConfig, type RunnerConfig } from "../src/config.ts";
import { Runner, type RunnerEvent, type RunnerOptions, type RunnerOutcome } from "../src/runner.ts";
import { WorkRoot } from "../src/work-root.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

export const POSIX = process.platform !== "win32";
export const FAKE_WORKER = fileURLToPath(new URL("../../cli/test/fixtures/fake-worker.ts", import.meta.url));
export const RUNNER_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** A temporary directory removed after the test (after the runner has released it). */
export function tempDir(t: { after(fn: () => unknown): void }, prefix = "lorehub-runner-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** Writes a runner configuration (and its token file, 0600) into `dir`. */
export function writeRunnerFiles(dir: string, api: string | null, token: string | null, extra: Record<string, unknown> = {}): string {
  const config: Record<string, unknown> = {
    workRoot: "work", servers: SERVERS.map(s => ({ url: s.url })), limits: { minFreeMiB: 0 }, ...extra,
  };
  if (api !== null) config.api = api;
  if (token !== null) {
    writeFileSync(join(dir, "runner.token"), `${token}\n`, { mode: 0o600 });
    if (POSIX) chmodSync(join(dir, "runner.token"), 0o600);
    config.tokenFile = "runner.token";
  }
  const path = join(dir, "runner.config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

export interface Started {
  runner: Runner;
  config: RunnerConfig;
  work: WorkRoot;
  events: RunnerEvent[];
  lines: string[];
  /** Resolves when `run()` returns (the work root released). */
  done: Promise<RunnerOutcome>;
  /** The first event (past or future) for which `match` holds. */
  event<K extends RunnerEvent["kind"]>(kind: K, match?: (e: Extract<RunnerEvent, { kind: K }>) => boolean, ms?: number): Promise<Extract<RunnerEvent, { kind: K }>>;
}

/** Starts the real runner in this process; it is stopped after the test. */
export async function startRunner(t: { after(fn: () => unknown): void }, configPath: string, api: string, token: string, options: RunnerOptions = {}): Promise<Started> {
  const config = loadRunnerConfig(configPath, false);
  const work = await WorkRoot.open(config.workRoot);
  const events: RunnerEvent[] = [];
  const lines: string[] = [];
  let waiters: Array<{ test: (e: RunnerEvent) => boolean; resolve: (e: RunnerEvent) => void }> = [];
  const runner = new Runner(config, new RunnerClient(api, token), work, {
    workerScript: FAKE_WORKER, killWaitMs: 10_000, ...options,
    log: line => { lines.push(line); options.log?.(line); },
    onEvent: e => {
      events.push(e);
      waiters = waiters.filter(w => (w.test(e) ? (w.resolve(e), false) : true));
      options.onEvent?.(e);
    },
  });
  const done = runner.run().finally(() => work.release());
  t.after(async () => {
    runner.stop("test ended");
    await done;
  });
  const started: Started = {
    runner, config, work, events, lines, done,
    event: (kind, match = () => true, ms = 20_000) => {
      const test = (e: RunnerEvent) => e.kind === kind && match(e as never);
      const seen = events.find(test);
      if (seen) return Promise.resolve(seen as never);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${kind} event within ${ms} ms; events: ${JSON.stringify(events)}\n${lines.join("\n")}`)), ms);
        waiters.push({ test, resolve: e => { clearTimeout(timer); resolve(e as never); } });
      });
    },
  };
  return started;
}

/** A runner against the harness's API: a runner record, its files, the runner started. */
export async function runnerFor(t: { after(fn: () => unknown): void }, h: Harness, options: RunnerOptions = {}, name = "runner-1"): Promise<Started & { token: string; runnerId: string }> {
  const added = await h.admin.call("POST", "/admin/v1/runners", { name, servers: ["local"] });
  if (added.status !== 201) throw new Error(`runner add: ${added.status} ${added.text}`);
  const dir = tempDir(t);
  const configPath = writeRunnerFiles(dir, h.api.runnerUrl!, added.body.token);
  const started = await startRunner(t, configPath, h.api.runnerUrl!, added.body.token, options);
  return { ...started, token: added.body.token as string, runnerId: added.body.runner.id as string };
}

// ---------------------------------------------------------------- a scripted fake API (A35.14)

export interface FakeCall { path: string; headers: IncomingMessage["headers"]; body: Buffer; at: number }
/** How the fake API answers: status, JSON body, headers. `hold` answers only when the promise settles. */
export interface FakeAnswer { status: number; body?: object; headers?: Record<string, string>; hold?: Promise<unknown>; delayMs?: number; /** Close the connection without an answer. */ drop?: boolean }

export class FakeApi {
  readonly calls: FakeCall[] = [];
  #server: Server;
  url = "";
  /** Answers per path kind, in order; the last one repeats. A function answers from the calls so far (this call included). */
  readonly script: Record<"claim" | "heartbeat" | "result" | "failure", Array<FakeAnswer | ((api: FakeApi) => FakeAnswer)>> = { claim: [], heartbeat: [], result: [], failure: [] };
  readonly #counts: Record<string, number> = {};

  constructor() {
    this.#server = createServer((req, res) => this.#handle(req, res));
  }

  async listen(): Promise<string> {
    await new Promise<void>(r => this.#server.listen(0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.#server.address() as { port: number }).port}`;
    return this.url;
  }

  close(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise(r => this.#server.close(() => r()));
  }

  kind(path: string): "claim" | "heartbeat" | "result" | "failure" | null {
    if (path === "/runner/v1/claim") return "claim";
    const m = /^\/runner\/v1\/jobs\/[0-9]+\/(heartbeat|result|failure)$/.exec(path);
    return m ? m[1] as "heartbeat" | "result" | "failure" : null;
  }

  callsOf(kind: string): FakeCall[] {
    return this.calls.filter(c => this.kind(c.path) === kind);
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const path = req.url ?? "";
      this.calls.push({ path, headers: req.headers, body: Buffer.concat(chunks), at: performance.now() });
      const kind = this.kind(path);
      const list = kind ? this.script[kind] : [];
      const n = this.#counts[kind ?? ""] = (this.#counts[kind ?? ""] ?? 0) + 1;
      const entry = list.length ? list[Math.min(n, list.length) - 1]! : { status: 404, body: { code: "not_found" } };
      const answer: FakeAnswer = typeof entry === "function" ? entry(this) : entry;
      if (answer.hold) await answer.hold.catch(() => {});
      if (answer.delayMs) await new Promise(r => setTimeout(r, answer.delayMs));
      if (res.destroyed) return;
      if (answer.drop) {
        req.socket.destroy();
        return;
      }
      res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
    });
  }
}

/** A claim answer for the fake API: job 7, a valid key on the harness's first server. */
export function fakeClaim(serverKey: string, over: Record<string, unknown> = {}): object {
  return {
    job: {
      id: "7", key: { server: serverKey, repositoryId: "01a22fa2fca773059f7dec58cbf7d177", revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION },
      repositoryName: "game", baseline: `first-parent:${"c".repeat(64)}`, limits: { wallClockMs: 600_000, maxReportBytes: 16 * 1024 * 1024 },
    },
    cycle: 1, attempt: "a".repeat(32), generation: "1".repeat(32), leaseToken: "T".repeat(43), leaseExpiresAt: Date.now() + 60_000, ...over,
  };
}

export const until = async (check: () => boolean | Promise<boolean>, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
};

/** A pid's liveness (signal 0; EPERM counts as alive). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Kills a process tree synchronously (tests). Not the producer's killTree: its taskkill is unref'd,
 * so awaiting it can leave the test's event loop empty.
 */
export function killNow(pid: number): void {
  if (POSIX) {
    for (const target of [-pid, pid]) {
      try { process.kill(target, "SIGKILL"); } catch { /* gone */ }
    }
    return;
  }
  spawnSync(join(process.env.SystemRoot ?? "C:\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
}
