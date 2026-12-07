/**
 * Serves the public half of lore-token.ts's issuer to the local Lore server (docs/operations.md):
 * exactly two files, read-only, on a loopback address. No dependencies.
 *
 *   node --experimental-strip-types scripts/ops/lore-issuer.ts <public dir> [port, default 41340]
 *
 * GET /jwks.json and GET /.well-known/openid-configuration return the files lore-token.ts keygen
 * wrote; everything else is 404. The files hold public keys only. Binding loopback keeps the
 * issuer off the network: only the Lore server on this machine needs it, at its start.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [dir, portArg = "41340"] = process.argv.slice(2);
const port = Number(portArg);
if (!dir || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("usage: lore-issuer.ts <public dir> [port]");
  process.exit(2);
}
const FILES: Readonly<Record<string, string>> = {
  "/jwks.json": join(dir, "jwks.json"),
  "/.well-known/openid-configuration": join(dir, ".well-known", "openid-configuration"),
};
// Read at start: a bad directory fails the service now, not at Lore's start.
for (const file of Object.values(FILES)) JSON.parse(readFileSync(file, "utf8"));

createServer((req, res) => {
  const file = req.method === "GET" ? FILES[(req.url ?? "").split("?", 1)[0]!] : undefined;
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  try {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(readFileSync(file));
  } catch {
    res.writeHead(500).end();
  }
}).listen(port, "127.0.0.1", () => console.error(`lore-issuer: serving ${dir} on http://127.0.0.1:${port}`));
