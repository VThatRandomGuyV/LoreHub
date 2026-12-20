/**
 * Development-only demonstration of read-only MCP (docs/mcp.md). Not imported by any package and
 * not part of the test suite.
 *
 *   node --experimental-strip-types --no-warnings scripts/mcp/demo-serve.ts [--port 4319]
 *   claude mcp add --transport http lorehub-demo http://127.0.0.1:4319/api/mcp
 *
 * Runs the real LoreHub API (buildServer, development access, loopback only) with MCP on, over a
 * temporary report store that the registered Godot handler built from committed, editor-saved
 * fixtures (apps/api/test/mcp-fixtures.ts): repository "game" on server "local", revisions 1 to 8
 * of a small scene, with the known answer in revision 5 (the Player leaves group "savable"; the
 * collision shape grows from (16, 24) to (20, 24)), a second shape change in revision 8, and no
 * report for revision 6. Lore is faked. Serves until killed; the store is removed on exit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Access } from "../../apps/api/src/access.ts";
import { ReportService } from "../../apps/api/src/reports.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { MCP_SERVERS, mcpWorld } from "../../apps/api/test/mcp-fixtures.ts";

const at = process.argv.indexOf("--port");
const PORT = at > 0 ? Number(process.argv[at + 1]) : 4319;

const dir = mkdtempSync(join(tmpdir(), "lorehub-mcp-demo-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

const world = await mcpWorld(dir);
const access = new Access({ mode: "development" }, { serverKeys: new Map(), store: () => { throw new Error("development access reads no store"); } });
const reports = new ReportService({ repositories: s => world.browser.repositories(s), servers: MCP_SERVERS, reportsDir: world.reportsDir, log: () => {} });
const app = buildServer({ browser: world.browser, servers: MCP_SERVERS, access, port: PORT, reports, mcp: {}, logger: { level: process.env.LOREHUB_LOG_LEVEL ?? "info" } });
await app.listen({ host: "127.0.0.1", port: PORT });
console.log(JSON.stringify({ mcp: `http://127.0.0.1:${PORT}/api/mcp`, repository: "game", server: "local", revisions: "1-8" }));
