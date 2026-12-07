/**
 * The Lore access token LoreHub sends to an authenticated Lore server (docs/operations.md).
 * Pure: no SDK, so the runner's parent can check its configuration without loading it.
 * Exported as `@lorehub/lore-client/credentials`.
 *
 * Lore checks the token as a JWT against the issuer configured in its `[server.auth]`. LoreHub
 * only reads it from a file and passes it to the SDK as the `accessToken` global (no exchange
 * with an auth service). A `lore://` URL sends it without TLS (Lore's own documentation), so
 * LoreHub sends a token only over `lores://` (verified TLS) or to a `lore://` server on this
 * machine's loopback address.
 */
import { lstatSync, readFileSync } from "node:fs";
import { canonicalServerUrl } from "./server-url.ts";

const POSIX = process.platform !== "win32";
/** A compact JWS: three base64url parts. */
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const MAX_TOKEN_FILE_BYTES = 16 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

export class LoreCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoreCredentialError";
  }
}

/** True when the Lore server URL's host is this machine's loopback address (any port). */
export function isLoopbackServerUrl(url: string): boolean {
  const host = new URL(canonicalServerUrl(url)).hostname;
  return LOOPBACK_HOSTS.has(host);
}

/** True when a token may be sent to this server: `lores://` (verified TLS), or `lore://` on loopback. */
export function tokenSafeServerUrl(url: string): boolean {
  return canonicalServerUrl(url).startsWith("lores://") || isLoopbackServerUrl(url);
}

/**
 * Refuses to configure a token for a server it would cross the network to without TLS: every
 * server must be `lores://` or a loopback `lore://`. `where` names the setting.
 */
export function checkTokenServers(urls: readonly string[], where: string): void {
  const unsafe = urls.filter(u => !tokenSafeServerUrl(u));
  if (unsafe.length) {
    throw new LoreCredentialError(`${where}: a Lore access token is sent only over lores:// (TLS) or to a loopback lore:// server, not to ${unsafe.join(", ")}`);
  }
}

/**
 * Reads the token from its file: a regular file (not a link), at most 16 KiB, holding one JWT.
 * On POSIX it must belong to this user and give group and other users no access (0600 or 0400).
 * The token is never part of an error message.
 */
export function readLoreAccessTokenFile(path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    throw new LoreCredentialError(`cannot read the Lore access token file (${(e as NodeJS.ErrnoException).code ?? "error"}): ${path}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new LoreCredentialError(`the Lore access token file is not a regular file: ${path}`);
  if (st.size > MAX_TOKEN_FILE_BYTES) throw new LoreCredentialError(`the Lore access token file is too large: ${path}`);
  if (POSIX) {
    if ((st.mode & 0o077) !== 0) throw new LoreCredentialError(`the Lore access token file is readable by other users (mode ${(st.mode & 0o777).toString(8)}); make it 0600: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new LoreCredentialError(`the Lore access token file belongs to another user: ${path}`);
  }
  const token = readFileSync(path, "utf8").trim();
  if (!JWT.test(token)) throw new LoreCredentialError(`the Lore access token file does not hold a JWT: ${path}`);
  return token;
}

/** What a redacted token is replaced with. */
export const REDACTED = "[redacted]";

/**
 * The strings that stand for a token in text: the token and its signature part (with the
 * signature, a token can be rebuilt from its predictable header and claims). Longest first.
 */
function secretParts(secret: string): string[] {
  const signature = secret.slice(secret.lastIndexOf(".") + 1);
  return signature.length >= 16 && signature !== secret ? [secret, signature] : [secret];
}

/** `text` with every occurrence of the token (and of its signature) replaced; `text` itself without a token. */
export function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  let out = text;
  for (const part of secretParts(secret)) out = out.split(part).join(REDACTED);
  return out;
}

/**
 * Redacts a token from a byte stream that arrives in chunks of any size, so a token split
 * between two chunks is still found: it holds back only a chunk's end that could begin the
 * token (or its signature) until the next chunk or `end()`; a line that ends in a newline is
 * never held. A token is ASCII (a JWT), so a byte match is a text match.
 */
export class SecretRedactor {
  readonly #parts: Buffer[];
  readonly #replacement = Buffer.from(REDACTED);
  #carry: Buffer = Buffer.alloc(0);

  constructor(secret: string) {
    this.#parts = secretParts(secret).map(p => Buffer.from(p, "utf8"));
  }

  /** The bytes that can be passed on now (possibly none). */
  push(chunk: Buffer): Buffer {
    const all = this.#redact(Buffer.concat([this.#carry, chunk]));
    const keep = this.#pending(all);
    this.#carry = Buffer.from(all.subarray(all.length - keep));
    return all.subarray(0, all.length - keep);
  }

  /** The longest end of `bytes` that is a proper beginning of a part: it may continue into one. */
  #pending(bytes: Buffer): number {
    let keep = 0;
    for (const part of this.#parts) {
      for (let n = Math.min(part.length - 1, bytes.length); n > keep; n--) {
        if (bytes.subarray(bytes.length - n).equals(part.subarray(0, n))) {
          keep = n;
          break;
        }
      }
    }
    return keep;
  }

  /** The rest, at the end of the stream (no complete token can be in it). */
  end(): Buffer {
    const rest = this.#carry;
    this.#carry = Buffer.alloc(0);
    return rest;
  }

  #redact(bytes: Buffer): Buffer {
    let out = bytes;
    for (const part of this.#parts) {
      let at = out.indexOf(part);
      if (at < 0) continue;
      const pieces: Buffer[] = [];
      let from = 0;
      while (at >= 0) {
        pieces.push(out.subarray(from, at), this.#replacement);
        from = at + part.length;
        at = out.indexOf(part, from);
      }
      pieces.push(out.subarray(from));
      out = Buffer.concat(pieces);
    }
    return out;
  }
}
