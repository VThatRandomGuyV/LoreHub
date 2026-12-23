/**
 * The runner's side of protocol version 1 (docs/design/report-processing-pipeline.md, section 12;
 * docs/processing.md, "Runner protocol"). One request per connection, no retries here: the runner
 * loop decides what an answer means through the pure receipt rules of `@lorehub/jobs`.
 *
 * The token travels only in the Authorization header. Nothing here logs, and no error message
 * built here contains a header, a token or a body.
 */
import { createHash } from "node:crypto";
import { request } from "node:http";
import type { CallAnswer } from "@lorehub/jobs";

export const PROTOCOL_VERSION = "1";

/** An answer with what the runner reads from it, or no answer (a connection error or timeout). */
export type Called =
  | (Extract<CallAnswer, { kind: "answer" }> & { body: unknown })
  | { kind: "no_answer"; error: string };

/** Answers bigger than this are not read further (the API's JSON answers are a few hundred bytes). */
const MAX_ANSWER_BYTES = 64 * 1024;

export interface CallOptions {
  /** The whole call, from connecting to the last answer byte. */
  timeoutMs: number;
  /** Aborting it ends the call as "no answer" (the runner is stopping or the attempt ended). */
  signal?: AbortSignal;
}

export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export class RunnerClient {
  readonly #base: URL;
  readonly #token: string;

  constructor(api: string, token: string) {
    this.#base = new URL(api);
    this.#token = token;
  }

  claim(body: { processorVersion: string; handlers: string[]; servers: string[] }, options: CallOptions): Promise<Called> {
    return this.#json("/runner/v1/claim", { protocol: Number(PROTOCOL_VERSION), ...body }, options);
  }

  /** `progress` (stage 5): the worker's latest progress, already checked; left out when there is none. */
  heartbeat(jobId: string, leaseToken: string, options: CallOptions, progress: object | null = null): Promise<Called> {
    return this.#json(`/runner/v1/jobs/${jobId}/heartbeat`, progress ? { leaseToken, progress } : { leaseToken }, options);
  }

  failure(jobId: string, leaseToken: string, code: string, options: CallOptions): Promise<Called> {
    return this.#json(`/runner/v1/jobs/${jobId}/failure`, { leaseToken, code }, options);
  }

  /** Sends the envelope's bytes with their length and digest (section 10.4). */
  result(jobId: string, leaseToken: string, bytes: Buffer, digest: string, options: CallOptions): Promise<Called> {
    return this.send(`/runner/v1/jobs/${jobId}/result`, bytes, {
      "content-type": "application/octet-stream", "x-lorehub-lease-token": leaseToken, "x-lorehub-digest": digest,
    }, options);
  }

  #json(path: string, body: object, options: CallOptions): Promise<Called> {
    return this.send(path, Buffer.from(JSON.stringify(body), "utf8"), { "content-type": "application/json" }, options);
  }

  /** One POST with the token. The game builder's calls go through it too (apps/builder); `headers` win over the runner's own. */
  send(path: string, body: Buffer, headers: Record<string, string>, options: CallOptions): Promise<Called> {
    return new Promise<Called>(resolve => {
      let settled = false;
      /** Set once the answer's status line has arrived: from then on, a connection error still ends with the answer. */
      let answered: (() => void) | null = null;
      const settle = (c: Called) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(c);
      };
      const req = request({
        host: this.#base.hostname.replace(/^\[|\]$/g, ""), port: this.#base.port, path, method: "POST", agent: false,
        headers: {
          host: this.#base.host, authorization: `Bearer ${this.#token}`, "x-lorehub-protocol": PROTOCOL_VERSION,
          "content-length": String(body.length), ...headers,
        },
      }, res => {
        answered = finish;
        const chunks: Buffer[] = [];
        let size = 0;
        function finish() {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
          const field = (name: string) => {
            const v = (json as Record<string, unknown> | null)?.[name];
            return typeof v === "string" ? v : null;
          };
          const retry = res.headers["retry-after"];
          const retryAfterSeconds = typeof retry === "string" && /^[0-9]{1,6}$/.test(retry) ? Number(retry) : null;
          settle({ kind: "answer", status: res.statusCode ?? 0, code: field("code"), state: field("state"), retryAfterSeconds, body: json });
        }
        res.on("data", (c: Buffer) => {
          if (size >= MAX_ANSWER_BYTES) return;
          size += c.length;
          chunks.push(c);
        });
        res.on("end", finish);
        // An answer whose body was cut off still has its status: use what arrived.
        res.on("error", finish);
        res.on("aborted", finish);
      });
      const fail = (error: string) => {
        settle({ kind: "no_answer", error });
        req.destroy();
      };
      // A refusal before the body closes the connection while the body is still being written: the
      // answer may come first (it is then used) or the write may fail first (no answer, I10 resend).
      req.on("error", e => {
        if (answered) answered();
        else fail((e as NodeJS.ErrnoException).code ?? "connection error");
      });
      const timer = setTimeout(() => fail(`no answer within ${options.timeoutMs} ms`), options.timeoutMs);
      const onAbort = () => fail("aborted");
      if (options.signal?.aborted) return fail("aborted");
      options.signal?.addEventListener("abort", onAbort, { once: true });
      req.end(body);
    });
  }
}
