/** The Lore access token file and the loopback-only rule (docs/operations.md). Pure: no SDK, no server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTokenServers, isLoopbackServerUrl, LoreCredentialError, readLoreAccessTokenFile, redactSecret, SecretRedactor } from "../src/credentials.ts";
import { canonicalServerUrl, parseRepositoryUrl, serverKey } from "../src/server-url.ts";

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsb3JlaHViIn0.c2lnbmF0dXJl";

test("a token is sent only over lores:// (TLS) or to a loopback lore:// server: lore:// carries it without TLS", () => {
  assert.equal(isLoopbackServerUrl("lore://127.0.0.1:41337"), true);
  assert.equal(isLoopbackServerUrl("lore://LOCALHOST:41337"), true);
  assert.equal(isLoopbackServerUrl("lore://[::1]:41337"), true);
  assert.equal(isLoopbackServerUrl("lore://192.0.2.10:41337"), false);
  checkTokenServers(["lore://127.0.0.1:41337", "lore://localhost:1", "lores://lore.example:41337"], "x");
  assert.throws(() => checkTokenServers(["lore://127.0.0.1:41337", "lore://lore.example:41337"], "x"), (e: Error) => e instanceof LoreCredentialError && /lore\.example/.test(e.message));
});

test("F073: a token (and its signature alone) is redacted from text and from a byte stream split at every position", () => {
  const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsb3JlaHViIn0.c2lnbmF0dXJlLXRoYXQtaXMtbG9uZw";
  const signature = token.slice(token.lastIndexOf(".") + 1);
  const text = `a ${token} b ${signature} c ${token}${token}`;
  const expected = "a [redacted] b [redacted] c [redacted][redacted]";
  assert.equal(redactSecret(text, token), expected);
  assert.equal(redactSecret(text, null), text);
  const bytes = Buffer.from(text);
  for (let size = 1; size <= bytes.length; size++) {
    const r = new SecretRedactor(token);
    const out: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += size) out.push(r.push(bytes.subarray(at, at + size)));
    out.push(r.end());
    assert.equal(Buffer.concat(out).toString(), expected, `chunks of ${size}`);
  }
});

test("lores:// server URLs: canonical with their scheme, which is part of the server key", () => {
  assert.equal(canonicalServerUrl("LORES://Lore.Example:41337/"), "lores://lore.example:41337");
  assert.notEqual(serverKey("lores://h:1"), serverKey("lore://h:1"));
  assert.deepEqual(parseRepositoryUrl("lores://h:1/repo"), { serverUrl: "lores://h:1", name: "repo" });
  assert.throws(() => canonicalServerUrl("https://h:1"), /lore:\/\/ or lores:\/\//);
});

test("the token file holds one JWT, is a regular file and, on POSIX, is private; errors never contain the token", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-cred-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "lore.token");
  writeFileSync(file, `${JWT}\n`, { mode: 0o600 });
  assert.equal(readLoreAccessTokenFile(file), JWT);

  writeFileSync(file, "not a token at all\n", { mode: 0o600 });
  assert.throws(() => readLoreAccessTokenFile(file), /does not hold a JWT/);
  assert.throws(() => readLoreAccessTokenFile(join(dir, "missing")), /ENOENT/);

  if (process.platform !== "win32") {
    writeFileSync(file, JWT, { mode: 0o600 });
    chmodSync(file, 0o640);
    assert.throws(() => readLoreAccessTokenFile(file), (e: Error) => /readable by other users/.test(e.message) && !e.message.includes(JWT));
    chmodSync(file, 0o600);
    symlinkSync(file, join(dir, "link"));
    assert.throws(() => readLoreAccessTokenFile(join(dir, "link")), /not a regular file/);
  }
});
