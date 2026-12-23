/**
 * The LoreHub runner process (stage 4b; docs/runner.md).
 *
 *   Standalone (profile B, its own OS user):
 *     LOREHUB_RUNNER_CONFIG=runner.config.json npm run runner
 *     node --experimental-strip-types apps/runner/src/main.ts --config runner.config.json
 *
 *   Supervised (profile A): started by the API with `--supervised`. The API writes one line to
 *   stdin, `{"api": "<runner listener URL>", "token": "<runner token>"}`, and keeps stdin open;
 *   when stdin ends (the API stops, or dies), the runner stops.
 *
 * The runner token is never taken from argv or the environment (A36.2): a file (0600 on POSIX,
 * owned by the runner's user) or the supervising API's stdin. It is never logged.
 *
 * Exit codes: RUNNER_EXIT (runner.ts). Stopping: SIGINT, SIGTERM, SIGHUP (its terminal closed) or
 * the end of stdin when supervised. A running attempt is ended at once and its worker killed; the
 * work root's lock is released on every exit this process lives to make (killed outright, it stays:
 * delete it by hand).
 */
import { lstatSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readLoreAccessTokenFile, redactSecret } from "@lorehub/lore-client/credentials";
import { RunnerClient } from "./client.ts";
import { checkApiUrl, loadRunnerConfig, RunnerConfigError, type RunnerConfig } from "./config.ts";
import { Runner, RUNNER_EXIT, type RunnerOptions } from "./runner.ts";
import { WorkRoot, WorkRootRefusedError } from "./work-root.ts";

const POSIX = process.platform !== "win32";
export const RUNNER_TOKEN = /^[0-9a-f]{64}$/;
/** The supervising API's handshake must arrive this soon, and be at most this long. */
const HANDSHAKE_MS = 10_000;
const HANDSHAKE_BYTES = 256 * 1024;
/** The supervising API's forbidden strings in the handshake: at most this many, each at most MAX_FORBIDDEN_CHARS. */
const MAX_FORBIDDEN = 4096;
const MAX_FORBIDDEN_CHARS = 8192;

export class TokenError extends Error {}

/** Reads the runner token from its file: not a link; on POSIX 0600 (no group or other bits) and the runner user's own. */
export function readTokenFile(path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    throw new TokenError(`cannot read the runner token file (${(e as NodeJS.ErrnoException).code ?? "error"}): ${path}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new TokenError(`the runner token file is not a regular file: ${path}`);
  if (st.size > 1024) throw new TokenError(`the runner token file is too large: ${path}`);
  if (POSIX) {
    if ((st.mode & 0o077) !== 0) throw new TokenError(`the runner token file is readable by other users (mode ${(st.mode & 0o777).toString(8)}); make it 0600: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new TokenError(`the runner token file belongs to another user: ${path}`);
  }
  const token = readFileSync(path, "utf8").trim();
  if (!RUNNER_TOKEN.test(token)) throw new TokenError(`the runner token file does not hold a runner token: ${path}`);
  return token;
}

/** Reads the supervising API's one-line handshake from stdin, then calls `onEnd` when stdin ends. */
export function readHandshake(input: NodeJS.ReadableStream, onEnd: () => void): Promise<{ api: string; token: string; forbidden: string[] }> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    let done = false;
    const timer = setTimeout(() => finish(new TokenError("the supervising API sent no handshake on stdin")), HANDSHAKE_MS);
    const finish = (result: { api: string; token: string; forbidden: string[] } | Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string) => {
      if (done) return; // after the handshake, stdin carries nothing; only its end matters
      buffered += chunk;
      const nl = buffered.indexOf("\n");
      if (nl < 0) {
        if (buffered.length > HANDSHAKE_BYTES) finish(new TokenError("the handshake on stdin is too long"));
        return;
      }
      try {
        const v = JSON.parse(buffered.slice(0, nl)) as { api?: unknown; token?: unknown; forbidden?: unknown };
        if (typeof v.token !== "string" || !RUNNER_TOKEN.test(v.token)) throw new TokenError("the handshake on stdin holds no runner token");
        // The API's own forbidden strings (its directories and server URLs), so the producer withholds
        // a graph view the API's publisher would refuse. Optional: an older API sends none.
        const forbidden = v.forbidden ?? [];
        if (!Array.isArray(forbidden) || forbidden.length > MAX_FORBIDDEN
          || !forbidden.every(s => typeof s === "string" && s.length > 0 && s.length <= MAX_FORBIDDEN_CHARS)) throw new TokenError("the handshake's forbidden list is not a list of strings");
        finish({ api: checkApiUrl(v.api, "the handshake's api"), token: v.token, forbidden: forbidden as string[] });
      } catch (e) {
        finish(e instanceof Error ? e : new TokenError(String(e)));
      }
    });
    input.once("end", () => {
      finish(new TokenError("stdin ended before the handshake"));
      onEnd();
    });
    input.once("error", () => onEnd());
  });
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): { config: string; supervised: boolean } | { error: string } {
  let config = env.LOREHUB_RUNNER_CONFIG ?? null;
  let supervised = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && i + 1 < argv.length) config = argv[++i]!;
    else if (argv[i] === "--supervised") supervised = true;
    else return { error: `unknown argument: ${argv[i]}` };
  }
  if (!config) return { error: "set LOREHUB_RUNNER_CONFIG or pass --config <file> (see apps/runner/runner.config.example.json)" };
  return { config, supervised };
}

const ignore = () => {};

/** Runs the runner; returns its exit code. `options` are test seams (production passes none). */
export async function main(argv = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env, options: RunnerOptions = {}): Promise<number> {
  // Every write to a closed terminal fails; unhandled, that ends the process before its work directory is removed.
  for (const stream of [process.stdout, process.stderr]) stream.off("error", ignore).on("error", ignore);
  const out = options.log ?? ((line: string) => console.error(line));
  // Every runner line is without the Lore access token once it is known (F073); worker output
  // and producer messages are redacted by the producer as well.
  let secret: string | undefined;
  const log = (line: string) => out(redactSecret(line, secret));
  const args = parseArgs(argv, env);
  if ("error" in args) {
    log(args.error);
    return RUNNER_EXIT.usage;
  }
  let config: RunnerConfig;
  try {
    config = loadRunnerConfig(args.config, args.supervised);
  } catch (e) {
    log(e instanceof RunnerConfigError ? e.message : String(e));
    return RUNNER_EXIT.usage;
  }

  let runner: Runner | null = null;
  let stopReason: string | null = null;
  const stop = (reason: string) => {
    if (stopReason !== null) {
      if (runner) log(`runner: still stopping (${stopReason})`);
      return;
    }
    stopReason = reason;
    runner?.stop(reason);
  };

  let api: string, token: string, loreAccessToken: string | undefined;
  let forbiddenStrings: string[] | undefined;
  try {
    if (args.supervised) {
      ({ api, token, forbidden: forbiddenStrings } = await readHandshake(process.stdin, () => stop("the supervising API closed stdin")));
    } else {
      api = config.api!;
      token = readTokenFile(config.tokenFile!);
    }
    if (config.loreAccessTokenFile !== null) secret = loreAccessToken = readLoreAccessTokenFile(config.loreAccessTokenFile);
  } catch (e) {
    log(`runner: ${(e as Error).message}`);
    return RUNNER_EXIT.usage;
  }

  let work: WorkRoot;
  try {
    work = await WorkRoot.open(config.workRoot);
  } catch (e) {
    log(`runner: refused: ${(e as Error).message}`);
    return e instanceof WorkRootRefusedError ? RUNNER_EXIT.refused : RUNNER_EXIT.failed;
  }
  // Released on every exit this process lives to make; a kill outright leaves it (fail closed).
  const release = () => work.release();
  process.once("exit", release);
  for (const path of work.removed) log(`runner: removed a work directory left by an earlier run (its worker had exited): ${path}`);
  if (work.unknown.length) log(`runner: the work root holds entries that are not a runner's; they are left alone: ${work.unknown.join(", ")}`);

  const onSignal = (signal: string) => stop(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    runner = new Runner(config, new RunnerClient(api, token), work, {
      ...options, log, ...(loreAccessToken !== undefined && { loreAccessToken }), ...(forbiddenStrings?.length && { forbiddenStrings }),
    });
    if (stopReason !== null) runner.stop(stopReason);
    log(`runner: started (work root ${config.workRoot}; ${config.servers.length} Lore server${config.servers.length === 1 ? "" : "s"}; API ${api}${args.supervised ? ", supervised" : ""})`);
    const outcome = await runner.run();
    log(`runner: ${outcome.code === RUNNER_EXIT.stopped ? "stopped" : "exits"}: ${outcome.reason}`);
    return outcome.code;
  } catch (e) {
    log(`runner: failed: ${(e as Error).stack ?? String(e)}`);
    return RUNNER_EXIT.failed;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    release();
    process.off("exit", release);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(code => {
    process.exitCode = code;
    // stdin (supervised) would keep the process alive; nothing else should be left.
    process.stdin.destroy();
  });
}
