/**
 * Lore server URLs and the server key. Pure: no SDK, so a process that must not load the
 * SDK (the report generator's parent) can compute the same key as the browser and the API.
 * Exported as `@lorehub/lore-client/server-url`.
 */
import { createHash } from "node:crypto";

/**
 * The canonical form of a Lore server URL: `lore://host[:port]` or `lores://host[:port]`, host
 * lower-cased. `lores://` validates the server's TLS certificate on every connection; `lore://`
 * does not, and sends gRPC requests (access tokens included) without TLS (Lore's documentation).
 * The scheme is part of the canonical URL, so it is part of the server key. Credentials, paths,
 * queries and fragments are refused: a server URL names a server only.
 */
export function canonicalServerUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a valid Lore server URL: ${url}`);
  }
  if (u.protocol !== "lore:" && u.protocol !== "lores:") throw new Error(`a Lore server URL must start with lore:// or lores:// (got ${u.protocol}//)`);
  if (!u.host) throw new Error("a Lore server URL needs a host");
  if (u.username || u.password) throw new Error("a Lore server URL must not contain credentials");
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) throw new Error("a Lore server URL must name only the server (lore://host:port), not a repository or path");
  return `${u.protocol}//${u.host.toLowerCase()}`;
}

/** First 16 hex characters of the SHA-256 of the canonical server URL. */
export function serverKey(url: string): string {
  return createHash("sha256").update(canonicalServerUrl(url)).digest("hex").slice(0, 16);
}

/**
 * A repository URL, `lore://host[:port]/<name>`, split into its canonical server URL and the
 * repository name. The name is one non-empty path segment; credentials, queries and
 * fragments are refused.
 */
export function parseRepositoryUrl(url: string): { serverUrl: string; name: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("not a valid Lore repository URL");
  }
  if ((u.protocol !== "lore:" && u.protocol !== "lores:") || !u.host) throw new Error("a Lore repository URL must be lore://host:port/<repository> or lores://host:port/<repository>");
  if (u.username || u.password) throw new Error("a Lore repository URL must not contain credentials");
  if (u.search || u.hash) throw new Error("a Lore repository URL must not have a query or fragment");
  const name = u.pathname.replace(/^\//, "");
  if (!name || name.includes("/")) throw new Error("a Lore repository URL must name exactly one repository: lore://host:port/<repository>");
  return { serverUrl: canonicalServerUrl(`${u.protocol}//${u.host}`), name: decodeURIComponent(name) };
}
