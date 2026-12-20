/**
 * Read-only MCP pagination cursors (docs/mcp.md). A cursor is opaque to the agent: JSON, base64url,
 * signed with HMAC-SHA-256 under a key made when the API starts. It binds the tool, the server, the
 * repository id, the pinned history and a digest of the call's other arguments, so a cursor can't be
 * edited, moved to another repository or reused with other filters. It grants nothing: every
 * continued call is authorized again. A restart invalidates outstanding cursors.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The longest cursor accepted (characters). */
export const MAX_CURSOR_CHARS = 1024;

export class CursorError extends Error {}

export class Cursors {
  readonly #key: Buffer;

  constructor(key: Buffer = randomBytes(32)) {
    this.#key = key;
  }

  #mac(payload: string): string {
    return createHmac("sha256", this.#key).update(payload).digest("base64url").slice(0, 32);
  }

  /** `state` must carry `t` (the tool) and whatever binds it. */
  encode(state: Record<string, unknown>): string {
    const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
    return `${payload}.${this.#mac(payload)}`;
  }

  /** The state of a cursor this process made for `tool`, or a CursorError. */
  decode(cursor: string, tool: string): Record<string, unknown> {
    const dot = cursor.lastIndexOf(".");
    if (cursor.length > MAX_CURSOR_CHARS || dot <= 0) throw new CursorError("the cursor is not one LoreHub gave");
    const payload = cursor.slice(0, dot);
    const mac = Buffer.from(cursor.slice(dot + 1));
    const expected = Buffer.from(this.#mac(payload));
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) {
      throw new CursorError("the cursor is not one this LoreHub server gave (or it was restarted since): start the call again without a cursor");
    }
    const state = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    if (state.t !== tool) throw new CursorError(`the cursor belongs to ${String(state.t)}, not ${tool}`);
    return state;
  }
}

/** A short, stable digest of a call's arguments other than the cursor (keys sorted). */
export function argumentDigest(args: Record<string, unknown>): string {
  const sorted = Object.keys(args).filter(k => k !== "cursor" && args[k] !== undefined).sort().map(k => [k, args[k]]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("base64url").slice(0, 22);
}
