/**
 * The `local-access` forwarder (Compose profile `local`; docs/operations-compose.md, design §7.2).
 * No dependencies.
 *
 *   local-access.ts [listen port, default 14300] [target port, default 4300]
 *
 * Forwards TCP from the shared namespace's own address (its interface on the project network
 * `lorehub-ns`, never 0.0.0.0) to the API's loopback browser listener. Compose publishes it on
 * the host's 127.0.0.1:4300 only. The browser's Host header passes through unchanged, so the API's
 * own Host check still applies.
 *
 * Only connections whose peer is that network's gateway are accepted: Docker's proxy for the
 * published port, and the host's own processes, connect from it. A container on another network
 * is refused. So is anything else, with one log line per refused peer address.
 *
 * Who can reach it: any process on the host (on 127.0.0.1:4300 and on the namespace address), as
 * with today's 127.0.0.1:4300 under systemd. It is for development mode over SSH forwarding or a
 * host-local check, on synthetic sandboxes only.
 */
import { readFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";

/** The default route's gateway from /proc/net/route (little-endian hex), or null. */
export function defaultGateway(routeTable: string): string | null {
  for (const line of routeTable.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination === "00000000" && gateway && /^[0-9A-Fa-f]{8}$/.test(gateway)) {
      const n = Number.parseInt(gateway, 16);
      return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join(".");
    }
  }
  return null;
}

/** The single non-internal IPv4 address of this namespace, or an error if there is none or more than one. */
export function namespaceAddress(interfaces: ReturnType<typeof networkInterfaces>): string {
  const found = Object.values(interfaces).flatMap(list => list ?? []).filter(a => a.family === "IPv4" && !a.internal).map(a => a.address);
  if (found.length !== 1) throw new Error(`expected exactly one network address in the namespace (net on lorehub-ns only), found ${found.length ? found.join(", ") : "none"}`);
  return found[0]!;
}

/** IPv4-mapped IPv6 peers (::ffff:a.b.c.d) compare as IPv4. */
export function normalizePeer(address: string | undefined): string {
  return (address ?? "").replace(/^::ffff:/i, "");
}

function main(): void {
  const [listenArg = "14300", targetArg = "4300"] = process.argv.slice(2);
  const listenPort = Number(listenArg), targetPort = Number(targetArg);
  if (![listenPort, targetPort].every(p => Number.isInteger(p) && p > 0 && p < 65536)) {
    console.error("usage: local-access.ts [listen port] [target port]");
    process.exit(2);
  }
  let address: string, gateway: string | null;
  try {
    address = namespaceAddress(networkInterfaces());
    gateway = defaultGateway(readFileSync("/proc/net/route", "utf8"));
  } catch (e) {
    console.error(`local-access: ${(e as Error).message}`);
    process.exit(2);
  }
  if (!gateway) {
    console.error("local-access: the namespace has no default gateway, so no peer can be accepted");
    process.exit(2);
  }
  const refused = new Set<string>();
  let acceptedOnce = false;
  createServer((c: Socket) => {
    const peer = normalizePeer(c.remoteAddress);
    if (peer !== gateway) {
      if (!refused.has(peer)) {
        refused.add(peer);
        console.error(`local-access: refused a connection from ${peer} (only ${gateway}, the lorehub-ns gateway, is accepted)`);
      }
      c.destroy();
      return;
    }
    if (!acceptedOnce) {
      acceptedOnce = true;
      console.error(`local-access: accepted a connection from ${peer}`);
    }
    const u = createConnection({ host: "127.0.0.1", port: targetPort });
    c.pipe(u).pipe(c);
    const end = () => { c.destroy(); u.destroy(); };
    c.on("error", end);
    u.on("error", end);
    c.on("close", end);
    u.on("close", end);
  }).listen(listenPort, address, () => console.error(`local-access: ${address}:${listenPort} -> 127.0.0.1:${targetPort}, accepting only ${gateway}`));
  process.on("SIGTERM", () => process.exit(0));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
