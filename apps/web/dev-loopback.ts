/**
 * Loopback enforcement for the Vite development and preview servers. Like the API
 * (docs/browser-api.md, Security), they serve this machine only: there is no
 * authentication. `vite --host` or a config change that binds anything else makes Vite
 * refuse to start, and the /api proxy may only target a loopback API.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/** Throws unless `host` (a Vite `server.host` / `preview.host` value) binds loopback only. */
export function assertLoopbackHost(host: string | boolean | undefined, where: string): void {
  // undefined is Vite's default, "localhost"; true and "0.0.0.0" mean every interface.
  if (host === undefined || (typeof host === "string" && LOOPBACK_HOSTS.has(host.toLowerCase()))) return;
  throw new Error(`${where}.host must be 127.0.0.1, ::1 or localhost, not ${JSON.stringify(host)}: LoreHub has no authentication and serves this machine only`);
}

/** The API origin the dev server proxies /api to: an http URL on a loopback host, nothing else. */
export function loopbackApiOrigin(value: string | undefined): string {
  const raw = value ?? "http://127.0.0.1:4300";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`LOREHUB_API_URL is not a URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error(`LOREHUB_API_URL must be http://127.0.0.1:<port>, http://localhost:<port> or http://[::1]:<port>, not ${JSON.stringify(raw)}`);
  }
  return url.origin;
}
