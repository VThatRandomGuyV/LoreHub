// Runs fixtures/api-child.ts in its own process and follows its stdout (crash tests, measurements).
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ApiConfig } from "../../src/config.ts";

const CHILD = fileURLToPath(new URL("./fixtures/api-child.ts", import.meta.url));

export interface Ready { url: string; runnerUrl: string; adminUrl: string; adminTokenPath: string; pid: number; startup: any }

export class ApiChild {
  readonly process: ChildProcess;
  /** Every stdout and stderr line so far. */
  readonly output: string[] = [];
  #waiters: Array<{ match: (line: string) => boolean; resolve: (line: string) => void }> = [];
  readonly exited: Promise<number | null>;

  constructor(configPath: string, env: Record<string, string | undefined> = {}) {
    this.process = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, configPath], {
      env: { ...process.env, LOREHUB_TEST_FAULT: undefined, ...env }, stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise(resolve => this.process.once("exit", code => resolve(code)));
    for (const stream of [this.process.stdout!, this.process.stderr!]) {
      createInterface({ input: stream }).on("line", line => {
        this.output.push(line);
        this.#waiters = this.#waiters.filter(w => {
          if (!w.match(line)) return true;
          w.resolve(line);
          return false;
        });
      });
    }
  }

  /** The first line (past or future) for which `match` holds. */
  line(match: (line: string) => boolean, ms = 30_000): Promise<string> {
    const seen = this.output.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching line within ${ms} ms; output:\n${this.output.join("\n")}`)), ms);
      this.#waiters.push({ match, resolve: l => { clearTimeout(timer); resolve(l); } });
    });
  }

  async ready(): Promise<Ready> {
    const line = await this.line(l => l.startsWith("READY ") || l.startsWith("FAILED "));
    if (line.startsWith("FAILED ")) throw new Error(JSON.parse(line.slice(7)).message);
    return JSON.parse(line.slice(6)) as Ready;
  }

  async stats(): Promise<any> {
    const before = this.output.length;
    this.process.stdin!.write("stats\n");
    const line = await this.line(l => l.startsWith("STATS ") && this.output.indexOf(l) >= before);
    return JSON.parse(line.slice(6));
  }

  /** Graceful stop (stdin `stop`). */
  async stop(): Promise<void> {
    if (this.process.exitCode !== null) return;
    this.process.stdin!.write("stop\n");
    await this.exited;
  }

  /** Kills the process outright (SIGKILL; TerminateProcess on Windows) and waits for its exit. */
  async kill(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) this.process.kill("SIGKILL");
    await this.exited;
  }
}

/** Writes `config` as a configuration file the child loads. */
export function writeConfig(dir: string, config: ApiConfig): string {
  const path = join(dir, "lorehub.config.json");
  writeFileSync(path, JSON.stringify({
    listen: config.listen, dataDir: config.dataDir, reportsDir: config.reportsDir, auth: config.auth,
    servers: config.servers,
    // A configuration file leaves out what it doesn't set (an explicit null is refused).
    processing: config.processing && {
      admin: config.processing.admin,
      runner: { host: config.processing.runner.host, port: config.processing.runner.port, ...(config.processing.runner.supervise && { supervise: config.processing.runner.supervise }) },
    },
  }));
  return path;
}
