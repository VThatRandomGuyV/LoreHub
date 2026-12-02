/**
 * The built web app (apps/web/dist), served by the API in production (decision B-5;
 * docs/web-app.md).
 *
 * The whole build is read into memory at startup, and requests are answered by exact
 * lookup of the URL path in that map. No request path is ever joined to a filesystem
 * path, so there is nothing to traverse. Any other non-API GET gets index.html, so the
 * app's own routes work on reload; a miss under /assets/ gets 404, never HTML.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export interface WebFile { body: Buffer; type: string }

export interface WebApp {
  /** URL path (e.g. "/assets/index-abc.js") to content. */
  files: ReadonlyMap<string, WebFile>;
  index: WebFile;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Bounds on the build: it is a few hundred kilobytes today. */
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

/**
 * Content-Security-Policy for the app's HTML: its own scripts, styles and API only. The
 * build has no inline script or style, and the app makes no request outside its origin.
 * blob: images are allowed for future previews; downloads use blob: URLs through links.
 */
export const WEB_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export class WebAppError extends Error {}

/** Reads the build in `dir`. Throws WebAppError if it has no index.html, holds a link, or exceeds the bounds. */
export function loadWebApp(dir: string): WebApp {
  const files = new Map<string, WebFile>();
  let total = 0;
  const walk = (absolute: string, urlPath: string) => {
    for (const name of readdirSync(absolute)) {
      const full = join(absolute, name);
      const url = `${urlPath}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new WebAppError(`the web app build contains a link (${url}); refusing to serve it`);
      if (stat.isDirectory()) { walk(full, url); continue; }
      if (!stat.isFile()) continue;
      const type = TYPES[extname(name).toLowerCase()];
      if (!type) continue; // e.g. source maps: not served
      if (files.size >= MAX_FILES) throw new WebAppError(`the web app build has more than ${MAX_FILES} files`);
      total += stat.size;
      if (total > MAX_TOTAL_BYTES) throw new WebAppError(`the web app build is larger than ${MAX_TOTAL_BYTES} bytes`);
      files.set(url, { body: readFileSync(full), type });
    }
  };
  try {
    walk(dir, "");
  } catch (e) {
    if (e instanceof WebAppError) throw e;
    throw new WebAppError(`cannot read the web app build: ${(e as Error).message}`);
  }
  const index = files.get("/index.html");
  if (!index) throw new WebAppError("the web app build has no index.html");
  return { files, index };
}

/** What to send for a non-API GET: a file of the build, index.html for an app route, or nothing (404). */
export function resolveWebRequest(web: WebApp, urlPath: string): WebFile | null {
  const file = web.files.get(urlPath);
  if (file) return file;
  if (urlPath.startsWith("/assets/")) return null; // a missing script or style must not get HTML
  return web.index;
}
