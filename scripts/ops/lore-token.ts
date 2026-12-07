/**
 * A minimal token issuer for a private Lore server (docs/operations.md, "Lore authentication").
 * No dependencies: node:crypto only. Not a general identity provider.
 *
 *   node --experimental-strip-types scripts/ops/lore-token.ts keygen <dir> --issuer <url>
 *       Writes <dir>/issuer-key.pem (RSA 3072 private key, 0600) and the public directory the
 *       Lore server reads at start (lore-issuer.ts serves it on loopback):
 *         <dir>/public/jwks.json                          the public key as a JWK set
 *         <dir>/public/.well-known/openid-configuration   the discovery document Lore requires
 *       <url> is the issuer origin, e.g. http://127.0.0.1:41340: the tokens' `iss` and the
 *       server's `jwt_issuer`. Refuses to overwrite anything.
 *
 *   node --experimental-strip-types scripts/ops/lore-token.ts mint <issuer-key.pem>
 *       --issuer <url> --audience <aud> --subject <name> --actions read[,write,...] --days <n>
 *       --out <file> [--owner <uid>:<gid>] [--claim <name>]  (default "lore_actions"; the server's `permission_claim`)
 *       Writes one RS256 JWT to <file> (F074): a new file beside it, created exclusively with
 *       mode 0600 (and, with --owner, given to that numeric user and group before the token is
 *       written), fsynced, then renamed over <file>. So the token is never readable by anyone
 *       else, not even for a moment, and re-minting (rotation) replaces the file atomically.
 *       Refuses a directory that other users can write to, or a link. Never prints the token.
 *
 * The Lore server checks iss, aud, expiry and the signature (by `kid`) and reads the allowed
 * actions from the claim its `[server.auth] permission_claim` names. Action names (Lore server
 * configuration reference): read, write, owner, admin, migrate, push-protected, set-protected,
 * obliterate, presign.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fchownSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const POSIX = process.platform !== "win32";

const ACTIONS = new Set(["read", "write", "owner", "admin", "migrate", "push-protected", "set-protected", "obliterate", "presign"]);
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function fail(message: string): never {
  console.error(`lore-token: ${message}`);
  process.exit(2);
}

/** RFC 7638 thumbprint of an RSA public JWK: the key id. */
function thumbprint(jwk: { e: string; n: string }): string {
  return b64url(createHash("sha256").update(JSON.stringify({ e: jwk.e, kty: "RSA", n: jwk.n })).digest());
}

function keygen(dir: string, issuer: string): void {
  if (!/^https?:\/\/[^/?#]+$/.test(issuer)) fail("--issuer must be an http(s) origin such as http://127.0.0.1:41340");
  const keyFile = join(dir, "issuer-key.pem"), publicDir = join(dir, "public");
  for (const f of [keyFile, publicDir]) if (existsSync(f)) fail(`${f} exists; not overwriting it`);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string };
  const kid = thumbprint(jwk);
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  mkdirSync(join(publicDir, ".well-known"), { recursive: true, mode: 0o755 });
  writeFileSync(join(publicDir, "jwks.json"), json({ keys: [{ kty: "RSA", n: jwk.n, e: jwk.e, kid, alg: "RS256", use: "sig" }] }), { mode: 0o644, flag: "wx" });
  // Lore 0.15 requires [server.auth.oidc], which makes it read this document at start. Nobody is
  // sent to its endpoints here (tokens are handed over directly), so they are placeholders.
  writeFileSync(join(publicDir, ".well-known", "openid-configuration"), json({
    issuer, jwks_uri: `${issuer}/jwks.json`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
    response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
  }), { mode: 0o644, flag: "wx" });
  console.error(`lore-token: wrote ${keyFile} (keep private) and ${publicDir} (public), key id ${kid}`);
}

function mint(keyFile: string, args: Map<string, string>): void {
  const need = (k: string) => args.get(k) ?? fail(`--${k} is required`);
  const actions = need("actions").split(",").map(a => a.trim()).filter(Boolean);
  for (const a of actions) if (!ACTIONS.has(a)) fail(`unknown action ${a}`);
  if (!actions.length) fail("--actions must name at least one action");
  const days = Number(need("days"));
  if (!Number.isInteger(days) || days < 1 || days > 3650) fail("--days must be an integer from 1 to 3650");
  const key = createPrivateKey(readFileSync(keyFile));
  const kid = thumbprint(createPublicKey(key).export({ format: "jwk" }) as { e: string; n: string });
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid };
  const payload = {
    iss: need("issuer"), aud: need("audience"), sub: need("subject"),
    iat: now, nbf: now - 60, exp: now + days * 86400,
    [args.get("claim") ?? "lore_actions"]: actions,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  writeTokenFile(need("out"), `${input}.${b64url(sign("sha256", Buffer.from(input), key))}\n`, args.get("owner"));
}

/** Private from the first byte: exclusive 0600 temporary file, owner set before writing, then an atomic rename. */
function writeTokenFile(out: string, token: string, owner: string | undefined): void {
  const path = resolve(out), dir = dirname(path);
  let ids: [number, number] | null = null;
  if (owner !== undefined) {
    const m = /^(\d+):(\d+)$/.exec(owner);
    if (!m) fail('--owner must be numeric <uid>:<gid>, e.g. "$(id -u lorehub):$(id -g lorehub)"');
    if (!POSIX) fail("--owner is for POSIX systems");
    ids = [Number(m[1]), Number(m[2])];
  }
  if (POSIX) {
    const d = lstatSync(dir);
    if (!d.isDirectory()) fail(`${dir} is not a directory (or is a link)`);
    if ((d.mode & 0o022) !== 0) fail(`${dir} can be written by other users; use a private directory (mode 0700 or 0711)`);
    if (existsSync(path) && !lstatSync(path).isFile()) fail(`${path} exists and is not a regular file`);
  }
  const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    if (POSIX) {
      fchmodSync(fd, 0o600); // whatever the umask
      if (ids) fchownSync(fd, ids[0], ids[1]);
    }
    writeSync(fd, token);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(temp, { force: true });
    fail(`could not write ${path}: ${(e as Error).message}`);
  }
  closeSync(fd);
  renameSync(temp, path);
  console.error(`lore-token: wrote ${path} (0600${ids ? `, owner ${ids[0]}:${ids[1]}` : ""})`);
}

const [command, target, ...rest] = process.argv.slice(2);
const args = new Map<string, string>();
for (let i = 0; i < rest.length; i += 2) {
  if (!rest[i]!.startsWith("--") || rest[i + 1] === undefined) fail(`bad argument ${rest[i]}`);
  args.set(rest[i]!.slice(2), rest[i + 1]!);
}
if (command === "keygen" && target) keygen(target, args.get("issuer") ?? fail("--issuer is required"));
else if (command === "mint" && target) mint(target, args);
else fail("usage: lore-token.ts keygen <dir> --issuer URL | mint <issuer-key.pem> --issuer URL --audience A --subject S --actions read --days N --out FILE [--owner UID:GID] [--claim C]");
