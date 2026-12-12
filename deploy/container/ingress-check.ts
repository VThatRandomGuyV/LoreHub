/**
 * `ingress-check`: the one-shot start check before `cloudflared` (Compose profile `cloudflare`;
 * docs/operations-compose.md, design §7.2, F135). `cloudflared` starts only after it exits 0.
 * Docker doesn't re-run it when anything restarts: `ingress-gate.ts` checks every tunnel
 * connection after that (F140).
 *
 *   ingress-check.ts <API configuration file>
 *
 * Exits 0 only if both hold:
 * 1. the configuration file is valid for the API (its own loader) with `auth.mode`
 *    `cloudflare-access` and an `auth.publicOrigin`;
 * 2. the running API agrees: `GET /api/me` on its browser listener without credentials answers
 *    401. A development-mode API answers 200, so a configuration edited after the API started
 *    can't open the tunnel in front of it.
 *
 * Exits 1 otherwise, with the reason. Never a tunnel to development mode (operations.md).
 */
import { pathToFileURL } from "node:url";
import { ConfigError, loadConfig, type ApiConfig } from "../../apps/api/src/config.ts";

/** Why the configuration may not have a tunnel in front of it, or null if it may. */
export function configRefusal(config: ApiConfig): string | null {
  if (config.auth.mode !== "cloudflare-access") return `auth.mode is ${config.auth.mode}: never route a tunnel to an API without sign-in`;
  if (!config.auth.publicOrigin) return "auth.publicOrigin is not set: the tunnel needs the https origin people open LoreHub at";
  return null;
}

/** Why the running API's answer refuses the tunnel, or null if it was a 401 (sign-in required). */
export function liveRefusal(status: number): string | null {
  if (status === 401) return null;
  return `the running API answered ${status} to an unauthenticated /api/me (expected 401): it does not require sign-in`;
}

async function main(argv: string[]): Promise<number> {
  const [path] = argv;
  if (!path || argv.length !== 1) {
    console.error("usage: ingress-check.ts <API configuration file>");
    return 2;
  }
  let config: ApiConfig;
  try {
    config = loadConfig(path);
  } catch (e) {
    console.error(`ingress-check: refused: ${e instanceof ConfigError ? e.message : String(e)}`);
    return 1;
  }
  const refusal = configRefusal(config);
  if (refusal) {
    console.error(`ingress-check: refused: ${refusal}`);
    return 1;
  }
  const host = config.listen.host === "::1" ? "[::1]" : config.listen.host;
  const url = `http://${host}:${config.listen.port}/api/me`;
  let status: number;
  try {
    status = (await fetch(url, { signal: AbortSignal.timeout(10_000) })).status;
  } catch (e) {
    console.error(`ingress-check: refused: the API is not reachable at ${url}: ${(e as Error).message}`);
    return 1;
  }
  const live = liveRefusal(status);
  if (live) {
    console.error(`ingress-check: refused: ${live}`);
    return 1;
  }
  const origin = config.auth.mode === "cloudflare-access" ? config.auth.publicOrigin : undefined;
  console.error(`ingress-check: ok: cloudflare-access with publicOrigin ${origin}; the running API requires sign-in`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
