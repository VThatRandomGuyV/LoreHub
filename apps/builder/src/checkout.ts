/**
 * The checkout runs in a child process: the Lore SDK is native code and holds what it downloads
 * in memory, and a child can be stopped at any point. The child gets the Lore access token over
 * its IPC channel, never in its arguments or environment, and ends before any project code runs.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CheckoutErrorCode, CheckoutRequest, CheckoutResult } from "@lorehub/lore-client";
import type { BuildFailure } from "@lorehub/builds";
import { BuildError } from "./adapter.ts";
import { environment, killTree, pathNames, POSIX, StillRuns } from "./processes.ts";

export interface CheckoutJob { request: CheckoutRequest; accessToken: string | null }
export type CheckoutAnswer = ({ ok: true } & CheckoutResult) | { ok: false; code: CheckoutErrorCode; message: string };

const FAILURES: { readonly [C in CheckoutErrorCode]: BuildFailure } = {
  revision_not_found: "revision_not_found", too_large: "checkout_too_large", unsupported_content: "unsupported_content", failed: "checkout_failed",
};
/** What the SDK needs besides the usual: a directory for temporary files, a home, and the operator's CA file. */
const PASSED = ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SSL_CERT_FILE"];

export interface CheckoutOptions {
  signal: AbortSignal;
  /** Called with the child's pid once it runs. */
  onStart(pid: number): void;
  /** What the child or the SDK printed (its end), for the builder's own log. */
  onOutput(text: string): void;
  /** What it had started and may still run, although the child itself has ended. */
  onLeft(text: string): void;
  script?: string;
  /** Tests: a kill that doesn't work. */
  kill?: typeof killTree;
}

/** Runs one checkout to its end. It resolves or rejects only once the child has exited, or with `StillRuns` if it can't be ended. */
export async function runCheckout(job: CheckoutJob, options: CheckoutOptions): Promise<CheckoutResult> {
  options.signal.throwIfAborted();
  const env = environment(Object.fromEntries(PASSED.flatMap(name => (process.env[name] === undefined ? [] : [[name, process.env[name]!]]))));
  const child = fork(options.script ?? fileURLToPath(new URL("./checkout-main.ts", import.meta.url)), [], {
    execArgv: ["--experimental-strip-types", "--no-warnings"], env, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: POSIX, windowsHide: true,
  });
  let survives: (e: StillRuns) => void = () => {};
  const stop = () => void (options.kill ?? killTree)(child).then(({ running, left }) => {
    if (running) survives(new StillRuns(`the checkout could not be ended: ${left}`));
    else if (left !== null) options.onLeft(left);
  });
  let answer: CheckoutAnswer | null = null;
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (c: Buffer) => { output = (output + c.toString("utf8")).slice(-8192); });
  child.on("message", m => { answer = m as CheckoutAnswer; });
  child.once("spawn", () => {
    options.onStart(child.pid!);
    child.send(job, () => {}); // a child that is gone already is reported by its exit
  });
  options.signal.addEventListener("abort", stop, { once: true });
  try {
    const ended = await new Promise<string>((resolve, reject) => {
      survives = reject;
      child.once("error", reject);
      child.once("close", (code, by) => resolve(by ?? `exit code ${code}`));
    });
    options.signal.throwIfAborted();
    const a = answer as CheckoutAnswer | null;
    if (a?.ok) return { files: a.files, bytes: a.bytes };
    if (output.trim()) options.onOutput(output.trim());
    const named = pathNames([[job.request.directory, "<checkout>"], [job.request.serverUrl, "<server>"]]);
    if (a) throw new BuildError(FAILURES[a.code], named(a.message));
    throw new BuildError("checkout_failed", `The checkout process ended without an answer (${ended}).`);
  } finally {
    options.signal.removeEventListener("abort", stop);
  }
}
