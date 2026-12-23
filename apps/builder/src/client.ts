/** The builder's calls to the API (docs/builds.md, "Builder protocol"). */
import { setTimeout as sleep } from "node:timers/promises";
import {
  BUILDER_PROTOCOL, LEASE_TOKEN_HEADER, OFFSET_HEADER, parseRecipe, PROTOCOL_HEADER,
  type ClaimAnswer, type ClaimedBuild, type ClaimRequest, type ResultRequest,
} from "@lorehub/builds";
import type { Called, RunnerClient } from "@lorehub/runner/client";
import { BuildError } from "./adapter.ts";

type Answer = Extract<Called, { kind: "answer" }>;

const CALL_MS = 15_000;
/** One part of a package: 8 MiB, also over a slow link. */
const PART_MS = 5 * 60_000;
/** The API reads the whole package once more before it answers a result. */
const RESULT_MS = 10 * 60_000;
const PROTOCOL = { [PROTOCOL_HEADER]: String(BUILDER_PROTOCOL) };
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000] as const;
export const backoff = (attempt: number): number => BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;

const json = (body: object) => Buffer.from(JSON.stringify(body), "utf8");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hex = (v: unknown, length: number): v is string => typeof v === "string" && v.length === length && /^[0-9a-f]+$/.test(v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

export const claim = (client: RunnerClient, request: ClaimRequest, signal: AbortSignal): Promise<Called> =>
  client.send("/builder/v1/claim", json(request), { "content-type": "application/json", ...PROTOCOL }, { timeoutMs: CALL_MS, signal });

/** A claim's answer, checked whole before any work starts; null when it is not one. */
export function claimAnswer(body: unknown): ClaimAnswer | null {
  if (!isObject(body) || !isObject(body.build) || typeof body.leaseToken !== "string") return null;
  const b = body.build;
  if (typeof b.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(b.id) || !hex(b.server, 16) || !hex(b.repositoryId, 32) || !hex(b.revision, 64)) return null;
  if (typeof b.repositoryName !== "string" || !positive(b.timeoutMs) || !positive(b.maxPackageBytes)) return null;
  try {
    return { leaseToken: body.leaseToken, build: { ...(b as unknown as ClaimedBuild), recipe: parseRecipe(b.recipe) } };
  } catch {
    return null;
  }
}

/** The build is no longer this builder's: nothing more may be reported about it. */
export class StaleBuild extends Error {}

/**
 * The calls about one claimed build. Each is tried again until the API answers it, or until
 * `signal` ends them all: an API that restarts gives its running builds a new lease.
 */
export class BuildCalls {
  readonly #client: RunnerClient;
  readonly #path: string;
  readonly #leaseToken: string;
  readonly #signal: AbortSignal;

  constructor(client: RunnerClient, id: string, leaseToken: string, signal: AbortSignal) {
    this.#client = client;
    this.#path = `/builder/v1/builds/${id}`;
    this.#leaseToken = leaseToken;
    this.#signal = signal;
  }

  /** Whether the build was asked to stop. */
  async heartbeat(phase: string): Promise<boolean> {
    const a = await this.#post("heartbeat", json({ leaseToken: this.#leaseToken, phase }), { "content-type": "application/json" }, CALL_MS);
    return isObject(a.body) && a.body.cancel === true;
  }

  /** Sends bytes at an offset and returns how many the API has: also when it had them already. */
  async part(kind: "log" | "package", offset: number, bytes: Buffer): Promise<number> {
    const a = await this.#post(kind, bytes, { "content-type": "application/octet-stream", [LEASE_TOKEN_HEADER]: this.#leaseToken, [OFFSET_HEADER]: String(offset) }, PART_MS);
    if ((a.status === 200 || a.code === "offset") && isObject(a.body) && Number.isSafeInteger(a.body.size)) return a.body.size as number;
    throw refused(a);
  }

  /** Returns the state the build ended in: `cancelled` if somebody asked for that before the API had stored the package. */
  async result(result: Omit<ResultRequest, "leaseToken">): Promise<string> {
    const a = await this.#post("result", json({ leaseToken: this.#leaseToken, ...result }), { "content-type": "application/json" }, RESULT_MS);
    if (a.status !== 200) throw refused(a);
    return a.state ?? "ended";
  }

  /** Returns the state the build ended in. */
  async failure(failure: { code: string; summary: string; engineBuild: string }): Promise<string> {
    const a = await this.#post("failure", json({ leaseToken: this.#leaseToken, ...failure }), { "content-type": "application/json" }, CALL_MS);
    if (a.status !== 200) throw refused(a);
    return a.state ?? "ended";
  }

  async #post(path: string, body: Buffer, headers: Record<string, string>, timeoutMs: number): Promise<Answer> {
    for (let attempt = 0; ; attempt++) {
      this.#signal.throwIfAborted();
      const a = await this.#client.send(`${this.#path}/${path}`, body, { ...headers, ...PROTOCOL }, { timeoutMs, signal: this.#signal });
      if (a.kind === "answer" && a.status !== 429 && (a.status < 500 || a.status === 507)) {
        if (a.status === 401 || a.code === "stale") throw new StaleBuild();
        return a;
      }
      await sleep(backoff(attempt), undefined, { signal: this.#signal });
    }
  }
}

function refused(a: Answer): BuildError {
  if (a.code === "storage_full") return new BuildError("storage_full");
  if (a.code === "too_large") return new BuildError("output_too_large");
  return new BuildError("internal_error", `The API refused the builder's request (${a.status} ${a.code ?? ""}).`);
}
