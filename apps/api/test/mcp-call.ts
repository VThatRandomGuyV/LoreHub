// Read-only MCP test helper: JSON-RPC over the real /api/mcp route (Fastify inject), as an MCP
// client sends it. Answers may come as JSON or as a server-sent event stream; both are parsed.
import type { FastifyInstance } from "fastify";

export interface RpcAnswer { status: number; body: { result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: { name: string; inputSchema: unknown; annotations?: Record<string, unknown> }[]; [k: string]: unknown }; error?: { code: number; message: string } } | null; raw: string }

/** Parses a JSON or SSE answer into its JSON-RPC message. */
export function rpcMessage(contentType: string | undefined, raw: string): RpcAnswer["body"] {
  if (contentType?.startsWith("text/event-stream")) {
    const data = raw.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).filter(Boolean);
    return data.length === 0 ? null : JSON.parse(data[data.length - 1]!);
  }
  return raw === "" ? null : JSON.parse(raw);
}

let ids = 0;

export async function rpc(app: FastifyInstance, method: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<RpcAnswer> {
  const res = await app.inject({
    method: "POST", url: "/api/mcp",
    headers: { host: "127.0.0.1:4300", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    payload: JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params }),
  });
  const ct = res.headers["content-type"];
  return { status: res.statusCode, body: res.statusCode < 300 ? rpcMessage(typeof ct === "string" ? ct : undefined, res.body) : null, raw: res.body };
}

/** A tool call's parsed JSON answer, and whether it was an error. */
export async function callTool(app: FastifyInstance, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ isError: boolean; data: any; bytes: number; status: number }> {
  const answer = await rpc(app, "tools/call", { name, arguments: args }, headers);
  if (answer.status !== 200 || !answer.body) return { isError: true, data: { http: answer.status, body: answer.raw }, bytes: 0, status: answer.status };
  if (answer.body.error) return { isError: true, data: { rpc: answer.body.error }, bytes: 0, status: answer.status };
  const text = answer.body.result?.content?.[0]?.text ?? "";
  let data: unknown;
  try { data = JSON.parse(text); } catch { data = text; }
  return { isError: answer.body.result?.isError === true, data, bytes: Buffer.byteLength(text, "utf8"), status: answer.status };
}
