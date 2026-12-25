/**
 * The builder's configuration (docs/builds.md, "Builder configuration"). Relative paths are
 * relative to the file's directory.
 *
 *   {
 *     "api": "http://127.0.0.1:4303",               the API's builder listener (loopback)
 *     "tokenFile": "builder.token",                 a runner token of kind builds, 0600
 *     "workRoot": "builder-work",                   work directories, owned by this builder alone
 *     "servers": [{ "url": "lore://127.0.0.1:41337" }],
 *     "loreAccessTokenFile": "lore.token",          optional: a Lore access token that may read the repositories to build
 *     "sandbox": { "kind": "socket" },              the engine process runs elsewhere and listens in <workRoot>/exchange
 *     "limits": { "maxCheckoutMiB": 20480, "maxFiles": 200000, "minFreeMiB": 10240 }
 *   }
 *
 * `"sandbox": { "kind": "none", "engines": "engines.json" }` starts the engine process as this
 * same user, with its network and files: for development with your own projects only.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseRunnerConfig, RunnerConfigError, type RunnerServer } from "@lorehub/runner/config";

export type SandboxConfig = { kind: "socket" } | { kind: "none"; engines: string };

export interface BuilderLimits {
  maxCheckoutBytes: number;
  maxFiles: number;
  /** A build is claimed only with at least this much free space on the work root's disk. */
  minFreeBytes: number;
}

export interface BuilderConfig {
  api: string;
  tokenFile: string;
  workRoot: string;
  servers: RunnerServer[];
  loreAccessTokenFile: string | null;
  sandbox: SandboxConfig;
  limits: BuilderLimits;
}

const MIB = 1024 * 1024;
/** Default, minimum and maximum of each limit. */
const LIMITS = { maxCheckoutMiB: [20_480, 1, 1_048_576], maxFiles: [200_000, 1, 10_000_000], minFreeMiB: [10_240, 0, 1_048_576] } as const;
const SHARED = ["api", "tokenFile", "workRoot", "servers", "loreAccessTokenFile"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function only(v: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isObject(v)) throw new RunnerConfigError(`${where || "the builder configuration"} must be a JSON object`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new RunnerConfigError(`unknown setting ${where ? `${where}.` : ""}${k}`);
  return v;
}

export function parseBuilderConfig(json: unknown, dir: string): BuilderConfig {
  const { sandbox, limits, ...shared } = only(json, [...SHARED, "sandbox", "limits"], "");
  if (shared.api === undefined) throw new RunnerConfigError("api must be the API's builder listener URL, such as http://127.0.0.1:4303");
  // What a builder shares with a report runner has the same rules.
  const { api, tokenFile, workRoot, servers, loreAccessTokenFile } = parseRunnerConfig(shared, dir, false);

  const { kind, engines } = only(sandbox, ["kind", "engines"], "sandbox");
  if (kind !== "socket" && kind !== "none") throw new RunnerConfigError(`sandbox.kind must be "socket", or "none" for development`);
  if (kind === "socket" ? engines !== undefined : typeof engines !== "string" || engines === "") throw new RunnerConfigError(`sandbox.engines names the engines file for the kind "none", and only for that`);

  const l = only(limits ?? {}, Object.keys(LIMITS), "limits");
  const limit = (name: keyof typeof LIMITS): number => {
    const [standard, min, max] = LIMITS[name];
    const v = l[name] ?? standard;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new RunnerConfigError(`limits.${name} must be an integer from ${min} to ${max}`);
    return v as number;
  };
  return {
    api: api!, tokenFile: tokenFile!, workRoot, servers, loreAccessTokenFile,
    sandbox: kind === "socket" ? { kind } : { kind, engines: resolve(dir, engines as string) },
    limits: { maxCheckoutBytes: limit("maxCheckoutMiB") * MIB, maxFiles: limit("maxFiles"), minFreeBytes: limit("minFreeMiB") * MIB },
  };
}

export function loadBuilderConfig(file: string): BuilderConfig {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new RunnerConfigError(`the builder configuration ${file} can't be read: ${(e as Error).message}`);
  }
  return parseBuilderConfig(json, dirname(resolve(file)));
}

/**
 * The directory the builder and the engine process share: the only one of the builder's that the engine
 * sees. Every build gets a new one. A container needs it under this name; the engine process that the
 * builder starts itself (`sandbox: none`) is told another one each time.
 */
export const exchangeOf = (config: BuilderConfig): string => join(config.workRoot, "exchange");
/** An earlier build's exchange directory, renamed, or any build's with `sandbox: none`. */
export const RETIRED_EXCHANGE = /^exchange-[0-9a-f]{16}$/;
/** Whether a name in the work root is one of these directories, or a new one on its way. */
export const isExchange = (name: string): boolean => name === "exchange" || name === "exchange.new" || RETIRED_EXCHANGE.test(name);
